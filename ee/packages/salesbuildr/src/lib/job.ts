/**
 * `salesbuildr-sync`: the job the Temporal worker runs natively, for scheduled
 * runs and for "Sync now" alike.
 *
 * Everything reachable from here must load in plain Node: no Next.js module,
 * no server action, nothing under `server/src`. `verify-salesbuildr-build.mjs`
 * fails the worker build otherwise.
 */
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getJobRunner } from '@alga-psa/core/jobRunnerAccessor';
import { createTenantKnex, isTenantSuspended, runWithTenant } from '@alga-psa/db';
import { resolveTenantTier } from '@alga-psa/licensing';
import { TIER_FEATURES, tierHasFeature } from '@alga-psa/types';
import { buildSalesbuildrClient } from './connection';
import {
  SALESBUILDR_APPLY_JOB,
  SALESBUILDR_SYNC_JOB,
  SalesbuildrError,
  SalesbuildrSyncInterruptedError,
  type SalesbuildrErrorCode,
  type SalesbuildrInboundKind,
  type SalesbuildrLastResults,
} from './contracts';
import { hasInbound, hasNewHints } from './inbound';
import {
  claimSalesbuildrRun,
  finishSalesbuildrRun,
  getSalesbuildrIntegration,
  heartbeatSalesbuildrRun,
  releaseSalesbuildrRun,
  type SalesbuildrIntegration,
} from './repository';
import { SalesbuildrSyncRun } from './sync';

/**
 * Work time of one run: two full rate-limit windows, about 1,000 requests.
 * A larger first load continues from its cursor on the next run instead of
 * holding one of the worker's few activity slots for hours. The Temporal
 * activity is given 30 minutes, so a run always ends on its own terms.
 */
export const SALESBUILDR_RUN_BUDGET_MS = 20 * 60 * 1000;
/** Also how soon a run notices that its tenant disconnected. */
export const SALESBUILDR_HEARTBEAT_MS = 10 * 1000;
/** Two 30-minute attempts and the pause between them. */
export const SALESBUILDR_WORKFLOW_TIMEOUT_MS = 65 * 60 * 1000;

export interface SalesbuildrSyncJobData extends Record<string, unknown> {
  tenantId: string;
  integrationId: string;
  /** `webhook` and `retry` read what Salesbuildr sent and leave the catalog compare to the schedule. */
  trigger?: 'schedule' | 'manual' | 'setup' | 'webhook' | 'retry';
}

export interface SalesbuildrSyncJobContext {
  /** Identity of this job execution, stable across its retries. */
  executionId: string;
  attempt: number;
  signal?: AbortSignal;
  budgetMs?: number;
}

export interface SalesbuildrSyncJobResult extends Record<string, unknown> {
  outcome: 'completed' | 'partial' | 'failed' | 'skipped';
  reason?: string;
  requests?: number;
  durationMs?: number;
  results?: SalesbuildrLastResults;
}

/** Re-checked on every run: a schedule can outlive the state it was made for. */
export async function salesbuildrSkipReason(knex: Knex, tenantId: string, integration: SalesbuildrIntegration | null, integrationId: string): Promise<string | null> {
  if (!integration || integration.integration_id !== integrationId) return 'not_configured';
  if (!integration.is_active) return 'inactive';
  if (await isTenantSuspended(knex, tenantId)) return 'tenant_suspended';
  if (!tierHasFeature(await resolveTenantTier(tenantId), TIER_FEATURES.INTEGRATIONS)) return 'tier';
  return null;
}

export async function runSalesbuildrSyncJob(data: SalesbuildrSyncJobData, context: SalesbuildrSyncJobContext): Promise<SalesbuildrSyncJobResult> {
  const { tenantId, integrationId } = data ?? {};
  if (!tenantId || !integrationId) throw new Error('tenantId and integrationId are required in the Salesbuildr sync payload');
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    const integration = await getSalesbuildrIntegration(knex, tenantId);
    const reason = await salesbuildrSkipReason(knex, tenantId, integration, integrationId);
    if (reason || !integration) {
      logger.info('[salesbuildr-sync] skipped', { tenantId, integrationId, reason });
      return { outcome: 'skipped', reason: reason ?? 'not_configured' };
    }
    const runId = `${context.executionId}:${context.attempt}`;
    if (!await claimSalesbuildrRun(knex, tenantId, integrationId, context.executionId, runId)) {
      logger.info('[salesbuildr-sync] another run is in progress', { tenantId, integrationId });
      return { outcome: 'skipped', reason: 'already_running' };
    }
    const result = await execute(knex, integration, runId, data.trigger, context);
    await enqueueFollowUps(knex, integration, result.outcome === 'completed');
    return result;
  });
}

/**
 * After the claim is given back. Fetched records go to the web app, the only
 * place that can import them. A delivery that arrived while this run held the
 * claim had its own job skipped, so its hint is still waiting: run once more.
 */
async function enqueueFollowUps(knex: Knex, integration: SalesbuildrIntegration, finished: boolean): Promise<void> {
  const { tenant, integration_id: integrationId, settings } = integration;
  const scope = { tenant, realm: integration.host };
  const kinds: SalesbuildrInboundKind[] = [...(settings.intake.enabled ? ['quote' as const] : []), ...(settings.opportunities.enabled ? ['opportunity' as const] : [])];
  if (!integration.setup_completed_at || kinds.length === 0) return;
  try {
    const waiting = await hasInbound(knex, scope, kinds, 'pending_apply');
    // After a run that failed, the same hints would only fail again.
    const missed = finished && await hasNewHints(knex, scope, kinds);
    if (!waiting && !missed) return;
    const runner = await getJobRunner();
    const data = { tenantId: tenant, integrationId };
    if (waiting) await runner.scheduleJob(SALESBUILDR_APPLY_JOB, data);
    if (missed) await runner.scheduleJob(SALESBUILDR_SYNC_JOB, { ...data, trigger: 'webhook' });
  } catch (error) {
    // The next scheduled run finds the same rows.
    logger.warn('[salesbuildr-sync] could not queue the follow-up', { tenantId: tenant, error: error instanceof Error ? error.message : String(error) });
  }
}

async function execute(knex: Knex, integration: SalesbuildrIntegration, runId: string, trigger: SalesbuildrSyncJobData['trigger'], context: SalesbuildrSyncJobContext): Promise<SalesbuildrSyncJobResult> {
  const tenantId = integration.tenant;
  const startedAt = Date.now();
  const inboundOnly = trigger === 'webhook' || trigger === 'retry';
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  context.signal?.addEventListener('abort', interrupt, { once: true });
  if (context.signal?.aborted) interrupt();

  let run: SalesbuildrSyncRun | null = null;
  let beating = false;
  const timer = setInterval(() => {
    if (beating) return;
    beating = true;
    heartbeatSalesbuildrRun(knex, tenantId, runId, run ? run.resume : integration.resume)
      // A lost claim means the tenant disconnected or another worker took over.
      .then((held) => { if (!held) interrupt(); })
      .catch((error) => logger.warn('[salesbuildr-sync] heartbeat failed', { tenantId, error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { beating = false; });
  }, SALESBUILDR_HEARTBEAT_MS);
  timer.unref?.();

  const fail = async (errorCode: SalesbuildrErrorCode): Promise<SalesbuildrSyncJobResult> => {
    await finishSalesbuildrRun(knex, tenantId, runId, {
      status: 'failed', errorCode, resume: run ? run.resume : integration.resume, results: integration.last_results,
    });
    return { outcome: 'failed', reason: errorCode, durationMs: Date.now() - startedAt };
  };

  try {
    const client = await buildSalesbuildrClient(tenantId, integration.host);
    run = new SalesbuildrSyncRun({
      knex, integration, client, signal: controller.signal, deadline: startedAt + (context.budgetMs ?? SALESBUILDR_RUN_BUDGET_MS),
      inboundOnly,
    });
    const outcome = await run.run();
    // A short run says nothing about the phases it left out: an earlier failure stays on the screen until the next full run.
    const earlier = inboundOnly && outcome.status !== 'failed' && (integration.sync_status === 'failed' || integration.sync_status === 'partial')
      ? { status: integration.sync_status, errorCode: integration.sync_error } : null;
    await finishSalesbuildrRun(knex, tenantId, runId, { ...outcome, ...earlier });
    const summary = { outcome: outcome.status, requests: client.requestCount, durationMs: Date.now() - startedAt, results: outcome.results };
    logger.info('[salesbuildr-sync] finished', { tenantId, errorCode: outcome.errorCode, ...summary });
    return { ...summary, ...(outcome.errorCode ? { reason: outcome.errorCode } : {}) };
  } catch (error) {
    if (error instanceof SalesbuildrSyncInterruptedError || controller.signal.aborted) {
      await releaseSalesbuildrRun(knex, tenantId, runId, run ? run.resume : integration.resume);
      logger.info('[salesbuildr-sync] interrupted', { tenantId, cancelled: context.signal?.aborted === true });
      // Only a cancelled activity is worth another attempt; after a lost claim
      // there is nothing left for this job to do.
      if (context.signal?.aborted) throw new SalesbuildrSyncInterruptedError();
      return { outcome: 'skipped', reason: 'interrupted' };
    }
    if (error instanceof SalesbuildrError) return await fail(error.code);
    await fail('internal');
    throw error;
  } finally {
    clearInterval(timer);
    context.signal?.removeEventListener('abort', interrupt);
  }
}
