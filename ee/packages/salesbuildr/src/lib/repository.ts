/**
 * `salesbuildr_integrations` access: connection state, settings, the run claim
 * and the resume cursor. This is the only module that names the table, which
 * exists in Enterprise databases only.
 *
 * Timestamps are bound `Date` values, not `now()`: Citus refuses a
 * non-IMMUTABLE function in `ON CONFLICT DO UPDATE`.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  parseSalesbuildrSettings,
  safeJson,
  type SalesbuildrCursors,
  type SalesbuildrErrorCode,
  type SalesbuildrLastResults,
  type SalesbuildrResumeCursor,
  type SalesbuildrSettings,
} from './contracts';

const TABLE = 'salesbuildr_integrations';
const RECONCILE_TENANT = '__salesbuildr_schedule_reconcile__';

/** A run whose heartbeat is older than this is dead and may be taken over. */
export const STALE_RUN_MS = 10 * 60 * 1000;

export type SalesbuildrSyncStatus = 'idle' | 'running' | 'completed' | 'partial' | 'failed';

export interface SalesbuildrIntegration {
  tenant: string;
  integration_id: string;
  host: string;
  is_active: boolean;
  connected_at: Date | null;
  setup_completed_at: Date | null;
  settings: SalesbuildrSettings;
  cursors: SalesbuildrCursors;
  resume: SalesbuildrResumeCursor | null;
  webhook_last_received_at: Date | null;
  webhook_last_event: string | null;
  webhook_last_refused_at: Date | null;
  last_results: SalesbuildrLastResults;
  last_sync_at: Date | null;
  sync_status: SalesbuildrSyncStatus;
  sync_error: SalesbuildrErrorCode | null;
  run_id: string | null;
  run_heartbeat_at: Date | null;
  updated_at: Date;
}

type Conn = Knex | Knex.Transaction;

const object = (value: unknown): Record<string, unknown> =>
  (typeof value === 'string' ? safeJson(value) : value ?? {}) as Record<string, unknown>;

function toIntegration(row: Record<string, any>): SalesbuildrIntegration {
  const cursors = object(row.cursors) as SalesbuildrCursors;
  return {
    ...(row as SalesbuildrIntegration),
    settings: parseSalesbuildrSettings(row.settings),
    last_results: object(row.last_results) as SalesbuildrLastResults,
    cursors,
    resume: cursors.resume ?? null,
  };
}

/** Replace the resume cursor and keep every other cursor in the column. */
const withResume = (conn: Conn, resume: SalesbuildrResumeCursor | null): Knex.Raw =>
  conn.raw("(cursors - 'resume') || ?::jsonb", [JSON.stringify(resume ? { resume } : {})]);

export async function getSalesbuildrIntegration(conn: Conn, tenant: string): Promise<SalesbuildrIntegration | null> {
  const row = await tenantDb(conn, tenant).table(TABLE).first();
  return row ? toIntegration(row) : null;
}

/** True while a run holds the claim and its heartbeat is fresh. */
export function isRunLive(integration: Pick<SalesbuildrIntegration, 'run_id' | 'run_heartbeat_at'>, now = Date.now()): boolean {
  return Boolean(integration.run_id && integration.run_heartbeat_at
    && now - new Date(integration.run_heartbeat_at).getTime() < STALE_RUN_MS);
}

/**
 * Save the host. The row stays inactive until a connection test passes. Moving
 * to another Salesbuildr account restarts setup, drops the settings that name
 * records of the old account (categories, locations and stages) and turns off
 * what writes to AlgaPSA: it was turned on for the other account's orders and
 * opportunities, and its start date would let in this account's old ones.
 */
export async function saveSalesbuildrConnection(trx: Knex.Transaction, tenant: string, host: string): Promise<SalesbuildrIntegration> {
  const db = tenantDb(trx, tenant);
  const now = new Date();
  const existing = await getSalesbuildrIntegration(trx, tenant);
  const moved = existing !== null && existing.host !== host;
  const off = { enabled: false, userId: null, since: null };
  const settings = existing && moved
    ? {
      ...existing.settings, defaultCategoryId: null, categoryMap: {}, stock: { ...existing.settings.stock, locationMap: {} },
      intake: { ...existing.settings.intake, ...off },
      opportunities: { ...existing.settings.opportunities, ...off, stageMap: {} },
    }
    : existing?.settings ?? parseSalesbuildrSettings({});
  const patch = {
    host,
    is_active: false,
    settings: JSON.stringify(settings),
    run_id: null,
    run_heartbeat_at: null,
    updated_at: now,
    ...(moved ? {
      setup_completed_at: null, cursors: JSON.stringify({}), last_results: JSON.stringify({}),
      last_sync_at: null, sync_status: 'idle', sync_error: null,
      webhook_last_received_at: null, webhook_last_event: null, webhook_last_refused_at: null,
    } : {}),
  };
  // Orders and opportunities of the old account mean nothing in the new one.
  if (moved) await db.table('salesbuildr_inbound_records').delete();
  await db.table(TABLE).insert({ tenant, ...patch, created_at: now }).onConflict(['tenant']).merge(patch);
  return (await getSalesbuildrIntegration(trx, tenant))!;
}

/** Activate only the exact configuration that was tested. */
export async function activateSalesbuildr(conn: Conn, tested: SalesbuildrIntegration): Promise<boolean> {
  const now = new Date();
  const updated = await tenantDb(conn, tested.tenant).table(TABLE)
    .where({ integration_id: tested.integration_id, host: tested.host, updated_at: tested.updated_at })
    .update({ is_active: true, connected_at: now, sync_error: null, updated_at: now });
  return updated > 0;
}

export async function saveSalesbuildrSettings(conn: Conn, tenant: string, settings: SalesbuildrSettings): Promise<void> {
  await tenantDb(conn, tenant).table(TABLE).update({ settings: JSON.stringify(settings), updated_at: new Date() });
}

export async function completeSalesbuildrSetup(conn: Conn, tenant: string): Promise<boolean> {
  const now = new Date();
  const updated = await tenantDb(conn, tenant).table(TABLE)
    .where({ is_active: true }).whereNull('setup_completed_at')
    .update({ setup_completed_at: now, cursors: withResume(conn, null), updated_at: now });
  return updated > 0;
}

/** Deactivate and revoke any claim: a run in progress sees it at its next heartbeat and stops. */
export async function deactivateSalesbuildr(conn: Conn, tenant: string): Promise<void> {
  await tenantDb(conn, tenant).table(TABLE).update({
    is_active: false, connected_at: null, run_id: null, run_heartbeat_at: null, sync_status: 'idle', sync_error: null, updated_at: new Date(),
  });
}

/**
 * Claim the tenant's single run in one UPDATE. Free when nobody holds it, when
 * the holder's heartbeat is stale, or when the holder is an earlier attempt of
 * the same job execution (a retry after its worker was lost).
 */
export async function claimSalesbuildrRun(
  conn: Conn, tenant: string, integrationId: string, executionId: string, runId: string,
): Promise<boolean> {
  const now = new Date();
  const updated = await tenantDb(conn, tenant).table(TABLE)
    .where({ integration_id: integrationId, is_active: true })
    .where((query: Knex.QueryBuilder) => {
      query.whereNull('run_id')
        .orWhereNull('run_heartbeat_at')
        .orWhere('run_heartbeat_at', '<', new Date(now.getTime() - STALE_RUN_MS))
        .orWhere('run_id', 'like', `${executionId}:%`);
    })
    .update({ run_id: runId, run_heartbeat_at: now, sync_status: 'running' });
  return updated > 0;
}

/** Returns false when the claim was lost (disconnected, or taken over). */
export async function heartbeatSalesbuildrRun(
  conn: Conn, tenant: string, runId: string, resume: SalesbuildrResumeCursor | null,
): Promise<boolean> {
  const updated = await tenantDb(conn, tenant).table(TABLE)
    .where({ run_id: runId, is_active: true })
    .update({ run_heartbeat_at: new Date(), cursors: withResume(conn, resume) });
  return updated > 0;
}

export async function finishSalesbuildrRun(
  conn: Conn,
  tenant: string,
  runId: string,
  outcome: {
    status: Exclude<SalesbuildrSyncStatus, 'running' | 'idle'>;
    errorCode: SalesbuildrErrorCode | null;
    resume: SalesbuildrResumeCursor | null;
    results: SalesbuildrLastResults;
  },
): Promise<boolean> {
  const updated = await tenantDb(conn, tenant).table(TABLE).where({ run_id: runId }).update({
    run_id: null,
    run_heartbeat_at: null,
    last_sync_at: new Date(),
    sync_status: outcome.status,
    sync_error: outcome.errorCode,
    cursors: withResume(conn, outcome.resume),
    last_results: JSON.stringify(outcome.results),
  });
  return updated > 0;
}

/** Give the claim back without recording a result (an interrupted run). */
export async function releaseSalesbuildrRun(conn: Conn, tenant: string, runId: string, resume: SalesbuildrResumeCursor | null): Promise<void> {
  await tenantDb(conn, tenant).table(TABLE).where({ run_id: runId }).update({
    run_id: null, run_heartbeat_at: null, sync_status: 'partial', cursors: withResume(conn, resume),
  });
}

/** Change some cursors and leave the others, the resume cursor included, as they are. */
export async function saveSalesbuildrCursors(
  conn: Conn, tenant: string, integrationId: string, patch: Partial<Omit<SalesbuildrCursors, 'resume'>>,
): Promise<void> {
  await tenantDb(conn, tenant).table(TABLE).where({ integration_id: integrationId })
    .update({ cursors: conn.raw('cursors || ?::jsonb', [JSON.stringify(patch)]) });
}

/** An accepted delivery: the screen shows that the webhook works. */
export async function recordSalesbuildrWebhook(conn: Conn, tenant: string, event: string): Promise<void> {
  await tenantDb(conn, tenant).table(TABLE)
    .update({ webhook_last_received_at: new Date(), webhook_last_event: event.slice(0, 100) });
}

/** A delivery with a wrong secret. At most one write a minute: the sender is not authenticated. */
export async function recordSalesbuildrWebhookRefused(conn: Conn, tenant: string): Promise<void> {
  const now = new Date();
  await tenantDb(conn, tenant).table(TABLE)
    .where((query: Knex.QueryBuilder) => {
      query.whereNull('webhook_last_refused_at').orWhere('webhook_last_refused_at', '<', new Date(now.getTime() - 60_000));
    })
    .update({ webhook_last_refused_at: now });
}

export async function clearSalesbuildrWebhookState(conn: Conn, tenant: string): Promise<void> {
  await tenantDb(conn, tenant).table(TABLE)
    .update({ webhook_last_received_at: null, webhook_last_event: null, webhook_last_refused_at: null });
}

/** Every tenant's desired schedule state, for the reconciler. */
export async function listSalesbuildrScheduleStates(conn: Conn): Promise<Array<{
  tenant: string; integration_id: string; is_active: boolean; intervalMinutes: number; suspended: boolean;
}>> {
  const rows = await tenantDb(conn, RECONCILE_TENANT)
    .unscoped(TABLE, 'Salesbuildr schedule reconciler reads every integration')
    .join('tenants as t', `${TABLE}.tenant`, 't.tenant')
    .select(`${TABLE}.tenant`, `${TABLE}.integration_id`, `${TABLE}.is_active`, `${TABLE}.settings`, 't.suspended_at');
  return rows.map((row: Record<string, any>) => ({
    tenant: String(row.tenant),
    integration_id: String(row.integration_id),
    is_active: Boolean(row.is_active),
    intervalMinutes: parseSalesbuildrSettings(row.settings).intervalMinutes,
    suspended: Boolean(row.suspended_at),
  }));
}
