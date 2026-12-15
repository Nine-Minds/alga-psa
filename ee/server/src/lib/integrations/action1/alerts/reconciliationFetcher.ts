/**
 * Action1 adapter for the shared, durable observation-derived condition
 * lifecycle.
 *
 * Action1 has no alerts API and no webhooks: its own Jira and HaloPSA
 * connectors derive signals by polling the endpoint listing, and so does this.
 * Each run lists the endpoints of the mapped organizations once and turns each
 * endpoint into one `ConditionObservation` per enabled signal;
 * `reconcileConditionObservations` owns the trigger and recovery transitions
 * durably. No outbound reset adapter is registered — these conditions clear
 * themselves when the next listing reports the endpoint healthy.
 *
 * A listing that failed, or an organization that could not be read, yields no
 * observation at all for that scope, so nothing opens and nothing resolves on
 * uncertain evidence.
 */
import type {
  NormalizedRmmAlertEvent,
  NormalizedRmmAlertSeverity,
  RmmActiveAlertFetchArgs,
  RmmActiveAlertFetcher,
  RmmActiveAlertSnapshot,
} from '@alga-psa/shared/rmm/alerts';
import { reconcileConditionObservations, type ConditionObservation } from '@alga-psa/shared/rmm/alerts';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import {
  ACTION1_ALERT_SIGNALS, parseAction1Settings, type Action1AlertSignalId, type Action1Endpoint,
  type Action1Settings,
} from '../contracts';
import { buildAction1Client } from '../service';
import { parseAction1Timestamp } from '../mappers';

export const ACTION1_PROVIDER = 'action1';

/** How far apart two observations may be before grace restarts. */
const MIN_EVIDENCE_GAP_MS = 5 * 60_000;

export interface Action1AlertFetcherDeps {
  getKnex: () => Promise<any>;
  buildClient: typeof buildAction1Client;
  now: () => Date;
}

interface Action1AlertScope {
  scopeKey: string;
  organizationName: string;
}

interface SignalEvaluation {
  failing: boolean;
  /** A trustworthy provider-side start time, when Action1 reports one. */
  failingSince: string | null;
  severity: NormalizedRmmAlertSeverity;
  message: string;
  detail: Record<string, unknown>;
}

function counts(value: { critical?: number; other?: number } | undefined) {
  return { critical: value?.critical ?? 0, other: value?.other ?? 0 };
}

/**
 * The four signals Action1's own ticketing connectors derive, evaluated from
 * one endpoint row. `failingSince` is only supplied where Action1 reports a
 * trustworthy provider-side start: `last_seen` for an offline endpoint. The
 * other three have no timestamp, so their grace period is measured from the
 * first Alga observation.
 */
export function evaluateAction1Signal(
  signal: Action1AlertSignalId,
  endpoint: Action1Endpoint,
  deviceName: string,
): SignalEvaluation {
  if (signal === 'ENDPOINT_OFFLINE') {
    const status = endpoint.status?.trim().toLowerCase();
    const failing = status === 'disconnected' || status === 'pending uninstall';
    return {
      failing,
      failingSince: failing ? parseAction1Timestamp(endpoint.last_seen) ?? null : null,
      severity: 'major',
      message: failing
        ? `${deviceName} has been disconnected from Action1 since ${endpoint.last_seen ?? 'an unknown time'}`
        : `${deviceName} is connected to Action1`,
      detail: { status: endpoint.status ?? null, lastSeen: endpoint.last_seen ?? null },
    };
  }
  if (signal === 'REBOOT_REQUIRED') {
    const failing = endpoint.reboot_required === true;
    return {
      failing,
      failingSince: null,
      severity: 'minor',
      message: failing ? `${deviceName} is waiting for a reboot` : `${deviceName} does not need a reboot`,
      detail: { rebootRequired: endpoint.reboot_required ?? false },
    };
  }
  if (signal === 'MISSING_CRITICAL_UPDATES') {
    const missing = counts(endpoint.missing_updates);
    return {
      failing: missing.critical > 0,
      failingSince: null,
      severity: 'major',
      message: missing.critical > 0
        ? `${deviceName} is missing ${missing.critical} critical update(s)`
        : `${deviceName} has no missing critical updates`,
      detail: { missingUpdates: missing },
    };
  }
  const vulnerabilities = counts(endpoint.vulnerabilities);
  return {
    failing: vulnerabilities.critical > 0,
    failingSince: null,
    severity: 'critical',
    message: vulnerabilities.critical > 0
      ? `${deviceName} has ${vulnerabilities.critical} critical vulnerability(ies)`
      : `${deviceName} has no critical vulnerabilities`,
    detail: { vulnerabilities },
  };
}

/**
 * Each signal carries its own grace period, so each is reconciled in its own
 * round — and each round needs its own instant. The shared lifecycle stamps
 * every condition row of a successful scope that the round did not observe as
 * "missing" at the round's instant; with one shared instant, round 1 would
 * stamp rounds 2–4's rows at exactly the time those rounds then observe them
 * at, and an equal-instant observation is treated as unorderable and dropped.
 * One millisecond apart is enough to keep the rounds strictly ordered.
 */
export function action1ObservationTimes(now: Date): Record<Action1AlertSignalId, string> {
  const base = now.getTime();
  return Object.fromEntries(
    ACTION1_ALERT_SIGNALS.map((signal, index) => [signal.id, new Date(base + index).toISOString()]),
  ) as Record<Action1AlertSignalId, string>;
}

/**
 * Builds the observations one listing produces. Exported so the signal matrix
 * can be tested without a database: the caller supplies the endpoints it
 * managed to read, grouped by the organization they belong to.
 */
export function buildAction1Observations(input: {
  tenantId: string;
  integrationId: string;
  settings: Action1Settings;
  endpointsByOrganization: Map<string, Action1Endpoint[]>;
  observedAtBySignal: Record<Action1AlertSignalId, string>;
}): ConditionObservation[] {
  const observations: ConditionObservation[] = [];
  for (const [organizationId, endpoints] of input.endpointsByOrganization) {
    for (const endpoint of endpoints) {
      const deviceName = endpoint.name ?? endpoint.device_name ?? endpoint.id;
      for (const signal of ACTION1_ALERT_SIGNALS) {
        const configured = input.settings.alerts[signal.id];
        if (!configured.enabled) continue;
        // Update and vulnerability counts only exist when the walk asked for
        // them; without them the signal has no evidence either way.
        if (signal.requiresPatchCounts && !input.settings.includePatchCounts) continue;
        const evaluation = evaluateAction1Signal(signal.id, endpoint, deviceName);
        observations.push({
          scopeKey: organizationId,
          subjectKey: endpoint.id,
          conditionKey: signal.conditionKey,
          evidence: evaluation.failing ? 'failing' : 'healthy',
          observedAt: input.observedAtBySignal[signal.id],
          failingSince: evaluation.failingSince,
          event: {
            tenantId: input.tenantId,
            integrationId: input.integrationId,
            provider: ACTION1_PROVIDER,
            externalDeviceId: endpoint.id,
            conditionIdentity: signal.id,
            activityType: signal.id,
            alertClass: signal.id,
            sourceType: 'action1_endpoint_state',
            severity: evaluation.failing ? evaluation.severity : ('none' as NormalizedRmmAlertSeverity),
            message: evaluation.message,
            deviceName,
            externalOrganizationId: organizationId,
            raw: {
              endpointId: endpoint.id,
              organizationId,
              signal: signal.id,
              ...evaluation.detail,
            },
          },
        });
      }
    }
  }
  return observations;
}

export function createAction1AlertFetcher(overrides: Partial<Action1AlertFetcherDeps> = {}): RmmActiveAlertFetcher {
  const deps: Action1AlertFetcherDeps = {
    getKnex: getAdminConnection,
    buildClient: buildAction1Client,
    now: () => new Date(),
    ...overrides,
  };

  const fetchSnapshot = async ({
    tenantId,
    integrationId,
    retryUnticketed,
  }: RmmActiveAlertFetchArgs): Promise<RmmActiveAlertSnapshot> => {
    const knex = await deps.getKnex();
    const db = tenantDb(knex, tenantId);
    const rows: Array<{ external_organization_id: string; external_organization_name: string | null }> = await db
      .table('rmm_organization_mappings')
      .where({ integration_id: integrationId })
      .whereNotNull('client_id')
      .select('external_organization_id', 'external_organization_name');
    // Only mapped organizations produce observations; an unmapped one is not a
    // scope at all, so nothing about it is ever opened or resolved.
    const scopes: Action1AlertScope[] = rows.map(row => ({
      scopeKey: String(row.external_organization_id),
      organizationName: row.external_organization_name ?? String(row.external_organization_id),
    }));
    const integration = await db.table('rmm_integrations').where({ integration_id: integrationId }).first('settings');
    const settings = parseAction1Settings(integration?.settings);
    const enabled = ACTION1_ALERT_SIGNALS.some(signal => settings.alerts[signal.id].enabled);
    if (!scopes.length || !enabled) return { events: [], heldExternalAlertIds: [] };

    const successfulScopes: string[] = [];
    const failedScopes: string[] = [];
    const endpointsByOrganization = new Map<string, Action1Endpoint[]>();
    const observedAtBySignal = action1ObservationTimes(deps.now());

    let client: Awaited<ReturnType<typeof buildAction1Client>>['client'] | null = null;
    try {
      ({ client } = await deps.buildClient(tenantId));
    } catch {
      // No usable credential is uncertainty for every mapped organization.
      for (const scope of scopes) failedScopes.push(scope.scopeKey);
    }

    if (client) {
      const mapped = new Set(scopes.map(scope => scope.scopeKey));
      let walked = false;
      try {
        // One `all` walk covers the whole enterprise, as the device sync does.
        const all = await client.listEndpoints('all', { includePatchCounts: settings.includePatchCounts });
        if (all.length === 0 || all.some(endpoint => endpoint.organization_id)) {
          for (const endpoint of all) {
            const organizationId = endpoint.organization_id;
            if (!organizationId || !mapped.has(organizationId)) continue;
            const bucket = endpointsByOrganization.get(organizationId);
            if (bucket) bucket.push(endpoint);
            else endpointsByOrganization.set(organizationId, [endpoint]);
          }
          successfulScopes.push(...scopes.map(scope => scope.scopeKey));
          walked = true;
        }
      } catch {
        walked = false;
      }
      if (!walked) {
        // Per-organization fallback: a scope that fails contributes nothing,
        // the others still produce evidence.
        for (const scope of scopes) {
          try {
            const endpoints = await client.listEndpoints(scope.scopeKey, { includePatchCounts: settings.includePatchCounts });
            endpointsByOrganization.set(scope.scopeKey, endpoints);
            successfulScopes.push(scope.scopeKey);
          } catch {
            failedScopes.push(scope.scopeKey);
          }
        }
      }
    }

    const observations = buildAction1Observations({
      tenantId,
      integrationId,
      settings,
      endpointsByOrganization,
      observedAtBySignal,
    });
    // Each signal carries its own grace period, so reconcile one signal at a
    // time rather than averaging four very different thresholds.
    const events: NormalizedRmmAlertEvent[] = [];
    const heldExternalAlertIds: string[] = [];
    for (const signal of ACTION1_ALERT_SIGNALS) {
      const forSignal = observations.filter(observation => observation.conditionKey === signal.conditionKey);
      const configured = settings.alerts[signal.id];
      if (!configured.enabled) continue;
      const signalGraceMs = configured.graceMinutes * 60_000;
      const observedAt = observedAtBySignal[signal.id];
      const scopeObservationTimes = Object.fromEntries(
        [...successfulScopes, ...failedScopes].map(scopeKey => [scopeKey, observedAt]),
      );
      const lifecycle = await reconcileConditionObservations({
        knex,
        tenantId,
        integrationId,
        observations: forSignal,
        successfulScopes,
        failedScopes,
        scopeObservationTimes,
        graceMs: signalGraceMs,
        // An outage already recorded without a ticket is re-offered only for a
        // check a person asked for; the schedule would do it every 15 minutes.
        reofferUnticketed: retryUnticketed === true,
        maxEvidenceGapMs: Math.max(MIN_EVIDENCE_GAP_MS, signalGraceMs * 2, settings.alertPollingIntervalMinutes * 120_000),
        now: new Date(observedAt),
      });
      events.push(...lifecycle.events);
      heldExternalAlertIds.push(...lifecycle.heldExternalAlertIds);
    }
    // The lifecycle drains the whole integration's pending transition outbox on
    // every call, so reconciling four signals in turn re-offers the earlier
    // signals' transitions. Collapse them: the pipeline would skip the repeats
    // anyway, and a duplicated event only makes the run report look wrong.
    const seen = new Set<string>();
    const unique = events.filter(event => {
      const key = `${event.kind}:${event.externalAlertId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { events: unique, heldExternalAlertIds: [...new Set(heldExternalAlertIds)] };
  };

  return {
    async fetchActiveAlerts(args) {
      return (await fetchSnapshot(args)).events;
    },
    fetchActiveAlertSnapshot: fetchSnapshot,
  };
}

export const action1AlertFetcher: RmmActiveAlertFetcher = createAction1AlertFetcher();
