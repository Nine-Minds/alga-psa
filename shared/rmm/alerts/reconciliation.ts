import type { NormalizedRmmAlertEvent, RmmAlertProcessingContext } from './contracts';
import { tenantDb } from '@alga-psa/db';
import { processRmmAlertEvent } from './processRmmAlertEvent';
import { acknowledgeConditionTransition } from './conditionLifecycle';

/**
 * Marker stamped into the raw payload of poller-ingested alerts. Stale-alert
 * detection only trusts ids from its own ingest source: provider webhooks may
 * use a different alert id space than the provider's list-alerts API (NinjaOne
 * webhooks carry activity ids; its alerts API returns uids), and a false
 * "stale" verdict would close a ticket whose alert is still firing.
 */
export const RECONCILIATION_INGEST_MARKER = '__alga_ingest_source';

export interface RmmActiveAlertSnapshot {
  /** Alerts to ingest as triggered events. */
  events: NormalizedRmmAlertEvent[];
  /**
   * Ids of alerts still open in the RMM that the fetcher deliberately left out
   * of `events` (muted, or from a site the tenant does not manage). They are
   * not ingested, but they have not cleared either, so the stale pass must not
   * synthesize a reset for them.
   */
  heldExternalAlertIds: string[];
}

export interface RmmActiveAlertFetchArgs {
  tenantId: string;
  integrationId: string;
  /**
   * Set for a check a person asked for. A fetcher that derives its alerts from
   * observed conditions re-offers the outages it already recorded without a
   * ticket, so an alert rule added afterwards can still ticket them.
   */
  retryUnticketed?: boolean;
}

export interface RmmActiveAlertFetcher {
  /** Returns every currently-active alert in the RMM as a triggered event. */
  fetchActiveAlerts(args: RmmActiveAlertFetchArgs): Promise<NormalizedRmmAlertEvent[]>;
  /**
   * Optional richer form for fetchers that filter what they ingest. When
   * present, reconciliation uses it instead of fetchActiveAlerts so filtered
   * alerts still count as active for stale detection.
   */
  fetchActiveAlertSnapshot?(args: RmmActiveAlertFetchArgs): Promise<RmmActiveAlertSnapshot>;
}

const fetchers = new Map<string, RmmActiveAlertFetcher>();

export function registerRmmAlertFetcher(provider: string, fetcher: RmmActiveAlertFetcher): void {
  fetchers.set(provider, fetcher);
}

export function getRmmAlertFetcher(provider: string): RmmActiveAlertFetcher | undefined {
  return fetchers.get(provider);
}

export interface ReconciliationResult {
  skipped: boolean;
  remoteActive: number;
  ingested: number;
  /** Ingested alerts a rule turned into a ticket, new or appended to an open one. */
  ticketed: number;
  /** Ingested alerts no ticket-creating rule matched. */
  recordedWithoutTicket: number;
  /**
   * Every alert the cycle resolved, whichever pass closed it: a reset the
   * fetcher reported as recovery evidence, or a synthesized stale reset.
   * Condition-derived providers only ever use the first pass, so
   * `resetsSynthesized` alone would always read zero for them.
   */
  resolved: number;
  /** The subset of `resolved` the stale pass closed because the RMM no longer lists the alert. */
  resetsSynthesized: number;
  warnings: string[];
}

/**
 * One reconciliation cycle for an integration, all through the normal
 * pipeline so rules, dedup, windows, and ticketing apply identically:
 *
 * 1. Active alerts in the RMM that webhooks missed become triggered events
 *    (dedup absorbs near-duplicates; still-suppressed alerts whose window
 *    ended re-enter processing via reprocessSuppressed).
 * 2. Poller-ingested local alerts no longer active in the RMM get synthesized
 *    resets — catching missed reset webhooks, the main source of stale
 *    tickets. Alerts the fetcher held back from ingestion still count as
 *    active here: filtered out is not the same as cleared.
 *
 * `retryUnticketed` additionally re-offers alerts the pipeline recorded
 * without a ticket, so a rule added after the fact still opens one. Callers
 * pass it for a check a person asked for, not for every poll.
 */
export async function runRmmAlertReconciliation(
  ctx: RmmAlertProcessingContext,
  args: { tenantId: string; integrationId: string; provider: string; retryUnticketed?: boolean }
): Promise<ReconciliationResult> {
  const warnings: string[] = [];
  const fetcher = getRmmAlertFetcher(args.provider);
  if (!fetcher) {
    return { skipped: true, remoteActive: 0, ingested: 0, ticketed: 0, recordedWithoutTicket: 0, resolved: 0, resetsSynthesized: 0, warnings };
  }

  const fetchArgs = {
    tenantId: args.tenantId,
    integrationId: args.integrationId,
    retryUnticketed: args.retryUnticketed === true,
  };
  const snapshot: RmmActiveAlertSnapshot = fetcher.fetchActiveAlertSnapshot
    ? await fetcher.fetchActiveAlertSnapshot(fetchArgs)
    : { events: await fetcher.fetchActiveAlerts(fetchArgs), heldExternalAlertIds: [] };
  const remote = snapshot.events;

  let ingested = 0;
  let ticketed = 0;
  let recordedWithoutTicket = 0;
  let resolved = 0;
  for (const event of remote) {
    const stamped: NormalizedRmmAlertEvent = {
      ...event,
      raw: { ...event.raw, [RECONCILIATION_INGEST_MARKER]: 'reconciliation' },
    };
    // One bad alert must not abort the cycle for every alert behind it.
    try {
      const result = await processRmmAlertEvent(ctx, stamped, {
        reprocessSuppressed: true,
        retryUnticketed: args.retryUnticketed === true,
      });
      if (stamped.raw.__alga_condition_lifecycle === true && stamped.raw.transitionId && result.outcome !== 'deferred') {
        await acknowledgeConditionTransition(ctx, {
          tenantId: args.tenantId, integrationId: args.integrationId, transitionId: String(stamped.raw.transitionId),
        });
      }
      warnings.push(...result.warnings);
      if (result.outcome !== 'skipped' && result.outcome !== 'deferred') ingested += 1;
      if (result.outcome === 'ticket_created' || result.outcome === 'occurrence_appended') ticketed += 1;
      if (result.outcome === 'recorded_only') recordedWithoutTicket += 1;
      // Recovery arrives as a reset event from fetchers that derive alerts
      // from observed conditions; it never reaches the stale pass below.
      if (result.outcome === 'resolved') resolved += 1;
    } catch (error) {
      warnings.push(`Failed to ingest alert ${event.externalAlertId}: ${errorMessage(error)}`);
    }
  }

  const remoteIds = new Set([
    ...remote.map((event) => event.externalAlertId),
    ...snapshot.heldExternalAlertIds,
  ]);
  const db = tenantDb(ctx.knex, args.tenantId);
  const locals = await db.table('rmm_alerts')
    .where({ integration_id: args.integrationId })
    .whereIn('status', ['active', 'acknowledged', 'suppressed'])
    .select('external_alert_id', 'metadata');
  const candidates = locals.filter((row: { external_alert_id: string }) => !remoteIds.has(row.external_alert_id));
  const candidateIds = candidates.map((row: { external_alert_id: string }) => row.external_alert_id);
  const lifecycleOwned = new Set<string>();
  if (candidateIds.length > 0) {
    const lifecycleCurrent = await db.table('rmm_condition_states')
      .where({ integration_id: args.integrationId })
      .whereIn('current_external_alert_id', candidateIds)
      .select('current_external_alert_id');
    const lifecycleHistory = await db.table('rmm_condition_transitions')
      .where({ integration_id: args.integrationId, status: 'pending' })
      .whereIn('external_alert_id', candidateIds)
      .select('external_alert_id');
    for (const row of lifecycleCurrent) lifecycleOwned.add(row.current_external_alert_id);
    for (const row of lifecycleHistory) lifecycleOwned.add(row.external_alert_id);
  }

  let resetsSynthesized = 0;
  const now = new Date().toISOString();
  for (const row of candidates) {
    // Condition outages are closed only by the durable, explicit healthy
    // transition. An omission from a delayed or partial snapshot is not
    // recovery evidence for a lifecycle-owned alert.
    if (lifecycleOwned.has(row.external_alert_id)) continue;
    const metadata = typeof row.metadata === 'string' ? safeParse(row.metadata) : row.metadata;
    const pollerIngested =
      metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[RECONCILIATION_INGEST_MARKER];
    if (!pollerIngested) continue;

    try {
      const result = await processRmmAlertEvent(ctx, {
        tenantId: args.tenantId,
        integrationId: args.integrationId,
        provider: args.provider as NormalizedRmmAlertEvent['provider'],
        kind: 'reset',
        externalAlertId: row.external_alert_id,
        severity: 'none',
        occurredAt: now,
        raw: { [RECONCILIATION_INGEST_MARKER]: 'reconciliation', reason: 'no_longer_active_in_rmm' },
      });
      warnings.push(...result.warnings);
      if (result.outcome === 'resolved') {
        resetsSynthesized += 1;
        resolved += 1;
      }
    } catch (error) {
      warnings.push(`Failed to reset alert ${row.external_alert_id}: ${errorMessage(error)}`);
    }
  }

  return {
    skipped: false,
    remoteActive: remote.length,
    ingested,
    ticketed,
    recordedWithoutTicket,
    resolved,
    resetsSynthesized,
    warnings,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
