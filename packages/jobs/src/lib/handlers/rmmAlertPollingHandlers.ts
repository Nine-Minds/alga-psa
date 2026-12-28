/**
 * RMM polling on the IJobRunner abstraction — a worked example of how
 * recurring scheduling works in Alga:
 *
 * - Handlers are registered once in the central JobHandlerRegistry
 *   (registerAllHandlers.ts). The same handler code runs on whichever backend
 *   JobRunnerFactory selects: PgBossJobRunner in CE, TemporalJobRunner in EE
 *   (override with JOB_RUNNER_TYPE). The Temporal worker additionally loads
 *   handlers it should execute in initializeJobHandlersForWorker()
 *   (ee/temporal-workflows/src/activities/job-activities.ts).
 * - Recurring work = one IJobRunner recurring job per RMM integration, keyed
 *   by singletonKey `<job>:<tenant>:<integration>` with a cron interval. On
 *   pg-boss that is a real cron schedule; on Temporal a Temporal Schedule
 *   driving genericJobWorkflow.
 * - Desired state lives in rmm_integrations (is_active + settings).
 *   reconcileRmmPollingSchedules() diffs it against the jobs table and
 *   creates/recreates/cancels jobs to match. It runs every few minutes from
 *   initializeApp plus immediately from connect/disconnect flows, so settings
 *   changes converge without operator intervention. Handlers also re-check
 *   eligibility per run, so a schedule that outlives its integration between
 *   reconciliations is a harmless no-op.
 *
 * EE-only pieces (the NinjaOne and Datto fetchers, the Huntress poller) are
 * reached via dynamic @enterprise imports, which resolve to CE stubs in
 * community builds.
 */

import logger from '@alga-psa/core/logger';
import { getAdminConnection } from '@alga-psa/db/admin';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  getRmmAlertFetcher,
  registerRmmAlertFetcher,
  runRmmAlertReconciliation,
} from '@alga-psa/shared/rmm/alerts';
// Device syncs are far heavier than alert polls, so the floor is higher.
import {
  DEVICE_SYNC_DEFAULT_MINUTES,
  DEVICE_SYNC_MAX_MINUTES,
  DEVICE_SYNC_MIN_MINUTES,
} from '@alga-psa/integrations/lib/rmm/deviceSyncBounds';
import { buildRmmAlertPipelineDeps } from '@alga-psa/integrations/lib/rmm/alerts/pipelineDeps';
import { tacticalRmmAlertFetcher } from '@alga-psa/integrations/lib/rmm/tacticalrmm/alertFetcher';
import type { Knex } from 'knex';
import type { AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import type { IJobRunner } from '../jobs/interfaces';

export const RMM_ALERT_RECONCILIATION_JOB = 'rmm-alert-reconciliation';
export const HUNTRESS_INCIDENT_POLL_JOB = 'huntress-incident-poll';
export const RMM_DEVICE_SYNC_JOB = 'rmm-device-sync';

// LEVERAGE: pattern rmm-provider-registration — provider lists are hand-maintained per capability
const RMM_ALERT_POLLING_PROVIDERS = ['ninjaone', 'tacticalrmm', 'unifi', 'datto', 'xcitium', 'action1'];

/**
 * Which providers get a recurring device sync. Deliberately NOT the alert
 * polling list: the two capabilities do not coincide. Level.io syncs devices
 * but polls no alerts; Huntress polls incidents but has no device listing at
 * all. A provider only belongs here once a manual sync is known to work for
 * it — scheduling a broken path just manufactures recurring failures.
 *
 * Tanium's entry carries one extra obligation: ADVANCED_ASSETS is a tenant
 * entitlement, so its engine asserts the tier itself rather than relying on the
 * action wrapper a scheduled run never passes through.
 */
// LEVERAGE: pattern rmm-provider-registration — provider lists are hand-maintained per capability
const RMM_DEVICE_SYNC_PROVIDERS = ['ninjaone', 'levelio', 'tacticalrmm', 'datto', 'tanium', 'unifi', 'xcitium', 'action1'];

const RMM_POLLING_RECONCILE_TENANT = '__rmm_polling_reconcile__';
const RMM_POLLING_RECONCILE_REASON = 'RMM polling reconciler scans integration schedules across tenants';

export interface RmmAlertReconciliationJobData extends Record<string, unknown> {
  tenantId: string;
  integrationId: string;
  provider: string;
}

export interface HuntressIncidentPollJobData extends Record<string, unknown> {
  tenantId: string;
  integrationId: string;
}

export interface RmmDeviceSyncJobData extends Record<string, unknown> {
  tenantId: string;
  integrationId: string;
  provider: string;
}

function tenantScopedTable(knex: Knex, table: string, tenant: string) {
  return tenantDb(knex, tenant).table(table);
}

let fetchersEnsured = false;
async function ensureFetchersRegistered(): Promise<void> {
  if (fetchersEnsured) return;
  registerRmmAlertFetcher('tacticalrmm', tacticalRmmAlertFetcher);
  try {
    // Real fetcher in EE builds; the CE stub exports undefined.
    const mod = await import('@enterprise/lib/integrations/ninjaone/alerts/reconciliationFetcher');
    if (mod.ninjaOneAlertFetcher) {
      registerRmmAlertFetcher('ninjaone', mod.ninjaOneAlertFetcher);
    }
  } catch {
    // CE build without the alias target — NinjaOne polling simply unavailable.
  }
  // LEVERAGE: pattern rmm-provider-registration — hand-written dynamic-import registration block per provider
  try {
    const mod = await import('@enterprise/lib/integrations/unifi/alerts/reconciliationFetcher');
    if (mod.unifiAlertFetcher) {
      registerRmmAlertFetcher('unifi', mod.unifiAlertFetcher);
    }
  } catch {
    // CE build without the alias target — UniFi offline alerts unavailable.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/datto/alertFetcher');
    if (mod.dattoRmmAlertFetcher) {
      registerRmmAlertFetcher('datto', mod.dattoRmmAlertFetcher);
    }
  } catch {
    // CE build without the alias target — Datto polling simply unavailable.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/xcitium/alerts/reconciliationFetcher');
    if (mod.xcitiumAlertFetcher) {
      registerRmmAlertFetcher('xcitium', mod.xcitiumAlertFetcher);
    }
  } catch {
    // CE build without the alias target — Xcitium monitor alerts unavailable.
  }
  // LEVERAGE: pattern rmm-provider-registration — hand-written dynamic-import registration block per provider
  try {
    const mod = await import('@enterprise/lib/integrations/action1/alerts/reconciliationFetcher');
    if (mod.action1AlertFetcher) {
      registerRmmAlertFetcher('action1', mod.action1AlertFetcher);
    }
  } catch {
    // CE build without the alias target — Action1 condition alerts unavailable.
  }
  fetchersEnsured = true;
}

interface IntegrationPollState {
  active: boolean;
  pollingEnabled: boolean;
  intervalMinutes: number;
  /** Credentials are known-dead; every provider call would throw until the user reconnects. */
  reconnectRequired: boolean;
}

function parseIntegrationSettings(settings: unknown): Record<string, unknown> {
  return typeof settings === 'string' ? safeParse(settings) : ((settings ?? {}) as Record<string, unknown>);
}

/**
 * Deliberately the same condition as NinjaOneClient.isReconnectRequired, so the
 * gate fires exactly when the client would throw and never skips a run the
 * client would have allowed. Provider-agnostic: any provider that adopts the
 * same tokenLifecycle shape is honoured; others simply never match.
 */
export function isIntegrationReconnectRequired(settings: Record<string, unknown>): boolean {
  const lifecycle = settings.tokenLifecycle as { status?: unknown } | null | undefined;
  return lifecycle?.status === 'reconnect_required';
}

export function parseRmmPollState(row: { is_active: boolean; settings: unknown }): IntegrationPollState {
  const settings = parseIntegrationSettings(row.settings);
  const polling = (settings.alertPolling ?? {}) as Record<string, unknown>;
  const rawInterval = Number(polling.intervalMinutes);
  return {
    active: Boolean(row.is_active),
    pollingEnabled: polling.enabled !== false,
    intervalMinutes: Number.isFinite(rawInterval) ? Math.min(60, Math.max(5, Math.round(rawInterval))) : 15,
    reconnectRequired: isIntegrationReconnectRequired(settings),
  };
}

/**
 * Device-sync desired state. Defaults to DISABLED: enabling a recurring provider
 * API load is an opt-in, so an integration that has never been configured must
 * not acquire a schedule on upgrade.
 */
export function parseRmmDeviceSyncState(row: { is_active: boolean; settings: unknown }): IntegrationPollState {
  const settings = parseIntegrationSettings(row.settings);
  const deviceSync = (settings.deviceSync ?? {}) as Record<string, unknown>;
  const rawInterval = Number(deviceSync.intervalMinutes);
  return {
    active: Boolean(row.is_active),
    pollingEnabled: deviceSync.enabled === true,
    intervalMinutes: Number.isFinite(rawInterval)
      ? Math.min(DEVICE_SYNC_MAX_MINUTES, Math.max(DEVICE_SYNC_MIN_MINUTES, Math.round(rawInterval)))
      : DEVICE_SYNC_DEFAULT_MINUTES,
    reconnectRequired: isIntegrationReconnectRequired(settings),
  };
}

function parseHuntressPollState(row: { is_active: boolean; settings: unknown }): IntegrationPollState {
  const settings = parseIntegrationSettings(row.settings);
  const rawInterval = Number(settings.pollIntervalMinutes);
  return {
    active: Boolean(row.is_active),
    pollingEnabled: true,
    intervalMinutes: Number.isFinite(rawInterval) ? Math.min(1440, Math.max(5, Math.round(rawInterval))) : 5,
    // Huntress has no tokenLifecycle, so this is always false; it still goes
    // through the predicate so the three parsers stay uniform.
    reconnectRequired: isIntegrationReconnectRequired(settings),
  };
}

/** Both backends take cron for recurring jobs; minutes-based cadences map cleanly. */
export function intervalMinutesToCron(minutes: number): string {
  if (minutes >= 60) {
    const hours = Math.max(1, Math.round(minutes / 60));
    return hours === 1 ? '0 * * * *' : `0 */${hours} * * *`;
  }
  return `*/${minutes} * * * *`;
}

/**
 * Did this run fail because the integration needs a reconnect? Covers the race
 * where the gate read `healthy` and the lifecycle flipped mid-run.
 *
 * (a) is the cheap path: the alert route propagates the client's error object.
 * (b) is authoritative and type-agnostic: the client only throws when the DB
 * says reconnect_required, and device sync loses the error type through the
 * Temporal workflow result. Matching on name avoids importing EE types here.
 */
async function isReconnectRequiredFailure(
  error: unknown,
  recheck: () => Promise<{ settings: unknown } | null | undefined>
): Promise<boolean> {
  if (error instanceof Error && error.name === 'NinjaOneReconnectRequiredError') return true;
  try {
    const row = await recheck();
    return Boolean(row) && isIntegrationReconnectRequired(parseIntegrationSettings(row!.settings));
  } catch {
    // Can't tell; treat as a real failure so it is surfaced, not swallowed.
    return false;
  }
}

export async function rmmAlertReconciliationHandler(
  _jobId: string,
  data: RmmAlertReconciliationJobData
): Promise<void> {
  await ensureFetchersRegistered();

  const adminKnex = await getAdminConnection();
  const row = await tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
    .where({ integration_id: data.integrationId })
    .first('is_active', 'settings');
  const state = row ? parseRmmPollState(row) : null;
  if (!state?.active || !state.pollingEnabled) {
    logger.info('[RmmAlertReconciliationJob] Skipping: integration inactive or polling disabled', data);
    return;
  }
  if (state.reconnectRequired) {
    logger.info('[RmmAlertReconciliationJob] Skipping: integration requires reconnect', data);
    return;
  }
  if (!getRmmAlertFetcher(data.provider)) {
    logger.warn('[RmmAlertReconciliationJob] No fetcher for provider; skipping', data);
    return;
  }

  // Job handlers already run inside the tenant context (both runners wrap
  // execution in runWithTenant).
  const { knex } = await createTenantKnex();
  let result: Awaited<ReturnType<typeof runRmmAlertReconciliation>>;
  try {
    result = await runRmmAlertReconciliation(
      { knex, deps: buildRmmAlertPipelineDeps() },
      { tenantId: data.tenantId, integrationId: data.integrationId, provider: data.provider }
    );
  } catch (error) {
    if (data.provider === 'unifi' && error instanceof Error && error.name === 'TierAccessError') {
      logger.info('[RmmAlertReconciliationJob] Skipping: tenant entitlement required', data);
      return;
    }
    const reconnectRequired = await isReconnectRequiredFailure(error, () =>
      tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
        .where({ integration_id: data.integrationId })
        .first('settings')
    );
    if (!reconnectRequired) throw error;
    logger.info('[RmmAlertReconciliationJob] Skipping: integration requires reconnect', {
      ...data,
      detectedDuring: 'run',
    });
    return;
  }
  for (const warning of result.warnings) {
    logger.warn('[RmmAlertReconciliationJob] warning', { ...data, warning });
  }
  logger.info('[RmmAlertReconciliationJob] cycle complete', {
    ...data,
    remoteActive: result.remoteActive,
    ingested: result.ingested,
    resolved: result.resolved,
    resetsSynthesized: result.resetsSynthesized,
  });
}

/**
 * A provider's device sync. Registered rather than imported so this module
 * stays free of per-provider dependencies — several live under ee/ and must
 * not be reachable from a CE build.
 */
export interface RmmDeviceSyncInput {
  tenantId: string;
  integrationId: string;
  since: Date;
  execution: { kind: 'scheduled' } | { kind: 'on-demand'; actor: AssetAuthUser };
}

export interface RmmDeviceSyncStrategy {
  /** Sync devices changed since `since`. Returns how many rows it touched. */
  syncDevicesIncremental(input: RmmDeviceSyncInput): Promise<{ devicesProcessed: number }>;
}

const deviceSyncStrategies = new Map<string, RmmDeviceSyncStrategy>();

export function registerRmmDeviceSyncStrategy(provider: string, strategy: RmmDeviceSyncStrategy): void {
  deviceSyncStrategies.set(provider, strategy);
}

export function getRmmDeviceSyncStrategy(provider: string): RmmDeviceSyncStrategy | undefined {
  return deviceSyncStrategies.get(provider);
}

let deviceSyncStrategiesEnsured = false;

/**
 * Register the per-provider device syncs. Same shape as ensureFetchersRegistered:
 * dynamic @enterprise imports that resolve to CE stubs exporting undefined, so a
 * community build simply has no strategy for that provider and the job no-ops.
 */
/**
 * Exported so an on-demand trigger (the v1 API) resolves strategies through the
 * same registry the job does, rather than reaching for each provider's manual
 * sync and letting the two paths drift.
 */
export async function ensureRmmDeviceSyncStrategies(): Promise<void> {
  return ensureDeviceSyncStrategiesRegistered();
}

async function ensureDeviceSyncStrategiesRegistered(): Promise<void> {
  if (deviceSyncStrategiesEnsured) return;
  try {
    const mod = await import('@enterprise/lib/integrations/ninjaone/sync/deviceSyncStrategy');
    if (mod.ninjaOneDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('ninjaone', mod.ninjaOneDeviceSyncStrategy);
    }
  } catch {
    // CE build without the alias target — NinjaOne device sync unavailable.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/levelio/sync/deviceSyncStrategy');
    if (mod.levelIoDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('levelio', mod.levelIoDeviceSyncStrategy);
    }
  } catch {
    // CE build without the alias target — Level.io device sync unavailable.
  }
  try {
    // Not behind @enterprise: Tactical's sync ships in packages/integrations,
    // so scheduled device sync works in CE as well as EE.
    const mod = await import('@alga-psa/integrations/lib/rmm/tacticalrmm/deviceSyncStrategy');
    if (mod.tacticalRmmDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('tacticalrmm', mod.tacticalRmmDeviceSyncStrategy);
    }
  } catch {
    // Subpath unavailable in this build — Tactical device sync unavailable.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/xcitium/deviceSyncStrategy');
    if (mod.xcitiumDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('xcitium', mod.xcitiumDeviceSyncStrategy);
    }
  } catch {
    // No Xcitium strategy in Community Edition.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/action1/deviceSyncStrategy');
    if (mod.action1DeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('action1', mod.action1DeviceSyncStrategy);
    }
  } catch {
    // No Action1 strategy in Community Edition.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/datto/deviceSyncStrategy');
    if (mod.dattoRmmDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('datto', mod.dattoRmmDeviceSyncStrategy);
    }
  } catch {
    // CE build without the alias target — Datto device sync unavailable.
  }
  try {
    const mod = await import('@enterprise/lib/integrations/tanium/sync/deviceSyncStrategy');
    if (mod.taniumDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('tanium', mod.taniumDeviceSyncStrategy);
    }
  } catch {
    // CE build without the alias target — Tanium device sync unavailable.
  }
  // LEVERAGE: pattern rmm-provider-registration — hand-written dynamic-import registration block per provider
  try {
    const mod = await import('@enterprise/lib/integrations/unifi/sync/deviceSyncStrategy');
    if (mod.uniFiDeviceSyncStrategy) {
      registerRmmDeviceSyncStrategy('unifi', mod.uniFiDeviceSyncStrategy);
    }
  } catch {
    // CE build without the alias target — UniFi device sync unavailable.
  }
  deviceSyncStrategiesEnsured = true;
}

/**
 * Where a delta starts. Mirrors the cursor NinjaOne's manual incremental sync
 * already uses, so the scheduled and manual paths cannot drift: the last
 * incremental, else the last full sync, else a bounded look-back so a first
 * scheduled run does not attempt the entire estate.
 */
export function resolveDeviceSyncCursor(row: {
  last_incremental_sync_at?: unknown;
  last_full_sync_at?: unknown;
}): Date {
  const candidate = row.last_incremental_sync_at ?? row.last_full_sync_at;
  if (candidate) {
    const parsed = new Date(candidate as string);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(Date.now() - 24 * 60 * 60 * 1000);
}

export async function rmmDeviceSyncHandler(
  _jobId: string,
  data: RmmDeviceSyncJobData
): Promise<void> {
  await ensureDeviceSyncStrategiesRegistered();

  const adminKnex = await getAdminConnection();
  const row = await tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
    .where({ integration_id: data.integrationId })
    .first('is_active', 'settings', 'last_incremental_sync_at', 'last_full_sync_at');

  // Re-check eligibility per run: a schedule that outlives its integration
  // between reconciliations must be a no-op, not an error.
  const state = row ? parseRmmDeviceSyncState(row) : null;
  if (!state?.active || !state.pollingEnabled) {
    logger.info('[RmmDeviceSyncJob] Skipping: integration inactive or device sync disabled', data);
    return;
  }

  // Suspension takes effect immediately, but the schedule survives until the
  // next reconciler pass minutes later. Without this check that window sends
  // provider API traffic for a tenant that is supposed to be dormant.
  const tenantRow = await tenantScopedTable(adminKnex, 'tenants', data.tenantId)
    .first('suspended_at');
  if (tenantRow?.suspended_at) {
    logger.info('[RmmDeviceSyncJob] Skipping: tenant suspended', data);
    return;
  }

  // Gate before any strategy or client is touched. Deliberately writes no
  // sync_status / sync_error / cursor: the last real outcome stays visible and
  // the window is re-read after reconnect.
  if (state.reconnectRequired) {
    logger.info('[RmmDeviceSyncJob] Skipping: integration requires reconnect', data);
    return;
  }

  const strategy = getRmmDeviceSyncStrategy(data.provider);
  if (!strategy) {
    logger.warn('[RmmDeviceSyncJob] No device sync strategy for provider; skipping', data);
    return;
  }

  const since = resolveDeviceSyncCursor(row);
  const startedAt = new Date();

  try {
    const result = await strategy.syncDevicesIncremental({
      tenantId: data.tenantId,
      integrationId: data.integrationId,
      since,
      execution: { kind: 'scheduled' },
    });

    await tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
      .where({ integration_id: data.integrationId })
      .update({
        last_incremental_sync_at: startedAt,
        last_sync_at: startedAt,
        sync_status: 'completed',
        sync_error: null,
        updated_at: adminKnex.fn.now(),
      });

    logger.info('[RmmDeviceSyncJob] cycle complete', {
      ...data,
      since: since.toISOString(),
      devicesProcessed: result.devicesProcessed,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Record the failure but leave the cursor alone, so the next run retries
    // the same window rather than skipping whatever changed inside it.
    await tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
      .where({ integration_id: data.integrationId })
      .update({ sync_status: 'failed', sync_error: message, updated_at: adminKnex.fn.now() })
      .catch(() => undefined);

    logger.warn('[RmmDeviceSyncJob] cycle failed', { ...data, error: message });

    // The failure above is recorded truthfully, but a reconnect-required
    // integration is an expected state, not a job failure: return so the
    // message is acked instead of redelivered. The re-read is needed because
    // the Temporal adapter loses the error type.
    if (data.provider === 'unifi' && error instanceof Error && error.name === 'TierAccessError') return;
    const reconnectRequired = await isReconnectRequiredFailure(error, () =>
      tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
        .where({ integration_id: data.integrationId })
        .first('settings')
    );
    if (!reconnectRequired) throw error;
    logger.info('[RmmDeviceSyncJob] Skipping: integration requires reconnect', {
      ...data,
      detectedDuring: 'run',
    });
  }
}

export async function huntressIncidentPollHandler(
  _jobId: string,
  data: HuntressIncidentPollJobData
): Promise<void> {
  const adminKnex = await getAdminConnection();
  const row = await tenantScopedTable(adminKnex, 'rmm_integrations', data.tenantId)
    .where({ integration_id: data.integrationId, is_active: true })
    .first('integration_id');
  if (!row) {
    logger.info('[HuntressIncidentPollJob] Skipping: integration inactive', data);
    return;
  }

  // Real poller in EE builds; the CE stub exports undefined (Huntress is
  // EE-only, so this job is never scheduled in CE anyway).
  const mod = await import('@enterprise/lib/integrations/huntress/incidents/incidentPoller');
  if (!mod.runHuntressIncidentPoll) {
    logger.warn('[HuntressIncidentPollJob] Huntress poller unavailable in this edition', data);
    return;
  }
  await mod.runHuntressIncidentPoll({
    tenantId: data.tenantId,
    integrationId: data.integrationId,
    trigger: 'scheduled',
  });
}

interface ExistingRecurringJob {
  job_id: string;
  tenant: string;
  interval: string | null;
}

async function findExistingRecurringJob(
  adminKnex: Awaited<ReturnType<typeof getAdminConnection>>,
  tenantId: string,
  singletonKey: string,
  options?: { anyStatus?: boolean }
): Promise<ExistingRecurringJob | null> {
  const query = tenantScopedTable(adminKnex, 'jobs', tenantId)
    .whereRaw(`metadata->>'singletonKey' = ?`, [singletonKey])
    .whereRaw(`metadata->>'recurring' = 'true'`)
    // external_id is the live schedule pointer; cancelJob nulls it on teardown.
    .whereNotNull('external_id')
    .orderBy('created_at', 'desc')
    .first('job_id', 'tenant', adminKnex.raw(`metadata->>'interval' as interval`));
  if (!options?.anyStatus) {
    query.whereNotIn('status', ['failed', 'completed']);
  }
  const row = await query;
  return (row as unknown as ExistingRecurringJob | undefined) ?? null;
}

interface ReconcileArgs {
  tenantId: string;
  integrationId: string;
  provider: string;
  row: { is_active: boolean; settings: unknown; tenant_suspended_at?: unknown };
}

interface ReconcileOutcome {
  ensured: number;
  cancelled: number;
}

/**
 * Converge one integration's alert-polling schedule. Behaviour is unchanged
 * from when this lived inline in the reconciler loop; it is a function so that
 * device sync can be reconciled independently of its early exits.
 */
async function reconcileAlertScheduleForIntegration(
  runner: IJobRunner,
  adminKnex: Knex,
  { tenantId, integrationId, provider, row }: ReconcileArgs
): Promise<ReconcileOutcome> {
  const isHuntress = provider === 'huntress';
  const jobName = isHuntress ? HUNTRESS_INCIDENT_POLL_JOB : RMM_ALERT_RECONCILIATION_JOB;
  const singletonKey = `${jobName}:${tenantId}:${integrationId}`;
  const state = isHuntress ? parseHuntressPollState(row) : parseRmmPollState(row);
  // Suspended tenants are ineligible, so the control loop cancels their
  // polls and recreates them automatically once the suspension clears.
  const eligible =
    state.active
    && state.pollingEnabled
    && !row.tenant_suspended_at
    && !state.reconnectRequired
    && (isHuntress || Boolean(getRmmAlertFetcher(provider)));
  const desiredCron = intervalMinutesToCron(state.intervalMinutes);

  const data = isHuntress
    ? ({ tenantId, integrationId } satisfies HuntressIncidentPollJobData)
    : ({ tenantId, integrationId, provider } satisfies RmmAlertReconciliationJobData);

  return convergeSchedule(runner, adminKnex, {
    tenantId,
    integrationId,
    provider,
    jobName,
    singletonKey,
    eligible,
    desiredCron,
    data,
  });
}

/**
 * Converge one integration's device-sync schedule. Eligibility is deliberately
 * narrower than the alert path: the provider must be on the device-sync list
 * AND deviceSync.enabled must be explicitly true, so nothing acquires a
 * recurring provider API load by default.
 */
async function reconcileDeviceSyncForIntegration(
  runner: IJobRunner,
  adminKnex: Knex,
  { tenantId, integrationId, provider, row }: ReconcileArgs
): Promise<ReconcileOutcome> {
  const singletonKey = `${RMM_DEVICE_SYNC_JOB}:${tenantId}:${integrationId}`;
  const state = parseRmmDeviceSyncState(row);
  const eligible =
    state.active
    && state.pollingEnabled
    && !row.tenant_suspended_at
    && !state.reconnectRequired
    && RMM_DEVICE_SYNC_PROVIDERS.includes(provider);
  const desiredCron = intervalMinutesToCron(state.intervalMinutes);

  return convergeSchedule(runner, adminKnex, {
    tenantId,
    integrationId,
    provider,
    jobName: RMM_DEVICE_SYNC_JOB,
    singletonKey,
    eligible,
    desiredCron,
    data: { tenantId, integrationId, provider } satisfies RmmDeviceSyncJobData,
  });
}

/**
 * The create/recreate/cancel decision, shared by both capabilities. Errors are
 * caught per schedule so one bad integration cannot abort the whole pass.
 */
export type FindExistingRecurringJob = (
  adminKnex: Knex,
  tenantId: string,
  singletonKey: string,
  options?: { anyStatus?: boolean }
) => Promise<ExistingRecurringJob | null>;

export async function convergeSchedule(
  runner: IJobRunner,
  adminKnex: Knex,
  args: {
    tenantId: string;
    integrationId: string;
    provider: string;
    jobName: string;
    singletonKey: string;
    eligible: boolean;
    desiredCron: string;
    data: { tenantId: string; integrationId: string } & Record<string, unknown>;
  },
  findExisting: FindExistingRecurringJob = findExistingRecurringJob
): Promise<ReconcileOutcome> {
  const { tenantId, integrationId, provider, jobName, singletonKey, eligible, desiredCron, data } = args;
  let ensured = 0;
  let cancelled = 0;

  try {
    const existing = await findExisting(adminKnex, tenantId, singletonKey);

    if (!eligible) {
      // Cancel via the newest record of ANY status: a failed last run must
      // not strand the underlying schedule (cancelJob unschedules
      // recurring records regardless of run status; repeat cancels no-op).
      const candidate =
        existing ?? (await findExisting(adminKnex, tenantId, singletonKey, { anyStatus: true }));
      if (candidate) {
        const didCancel = await runner.cancelJob(candidate.job_id, tenantId);
        if (didCancel) cancelled += 1;
      }
      return { ensured, cancelled };
    }

    if (existing && existing.interval === desiredCron) {
      return { ensured, cancelled }; // converged
    }
    if (existing) {
      // Interval changed: recreate (neither backend mutates args in place).
      await runner.cancelJob(existing.job_id, tenantId);
      cancelled += 1;
    }

    await runner.scheduleRecurringJob(jobName, data, desiredCron, { singletonKey });
    ensured += 1;
  } catch (error) {
    logger.warn('[RmmPollingReconciler] Failed to reconcile schedule', {
      tenantId,
      integrationId,
      provider,
      jobName,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { ensured, cancelled };
}

/**
 * Control loop: converge per-integration polling jobs onto the desired state
 * in rmm_integrations. Safe to run from anywhere, any time — operations are
 * keyed by singletonKey and only touch jobs whose desired state changed.
 */
export async function reconcileRmmPollingSchedules(
  runner: IJobRunner
): Promise<{ ensured: number; cancelled: number }> {
  await ensureFetchersRegistered();
  const adminKnex = await getAdminConnection();
  const integrations = await tenantDb(adminKnex, RMM_POLLING_RECONCILE_TENANT)
    .unscoped('rmm_integrations', RMM_POLLING_RECONCILE_REASON)
    .join('tenants as t', 'rmm_integrations.tenant', 't.tenant')
    .whereIn('provider', [
      ...new Set([...RMM_ALERT_POLLING_PROVIDERS, 'huntress', ...RMM_DEVICE_SYNC_PROVIDERS]),
    ])
    .select(
      'rmm_integrations.tenant',
      'rmm_integrations.integration_id',
      'rmm_integrations.provider',
      'rmm_integrations.is_active',
      'rmm_integrations.settings',
      't.suspended_at as tenant_suspended_at'
    );

  let ensured = 0;
  let cancelled = 0;

  for (const row of integrations) {
    const tenantId = String(row.tenant);
    const integrationId = String(row.integration_id);
    const provider = String(row.provider);

    // Alerts and device sync are independent capabilities on the same
    // integration: a provider may have one, the other, or both. Each is
    // reconciled on its own so an ineligible alert poll cannot suppress a
    // device sync (or vice versa).
    for (const outcome of [
      await reconcileAlertScheduleForIntegration(runner, adminKnex, { tenantId, integrationId, provider, row }),
      await reconcileDeviceSyncForIntegration(runner, adminKnex, { tenantId, integrationId, provider, row }),
    ]) {
      ensured += outcome.ensured;
      cancelled += outcome.cancelled;
    }
  }

  if (ensured || cancelled) {
    logger.info('[RmmPollingReconciler] converged', { integrations: integrations.length, ensured, cancelled });
  }
  return { ensured, cancelled };
}

function safeParse(value: string): Record<string, unknown> {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}
