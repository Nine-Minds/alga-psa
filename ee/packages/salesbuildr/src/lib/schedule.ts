/**
 * Desired state → recurring job, on the same engine the RMM polls use. Runs in
 * the web app (it only talks to the job runner); the job itself runs in the
 * Temporal worker. Not reachable from `job.ts`, whose graph must stay loadable
 * in plain Node.
 */
import logger from '@alga-psa/core/logger';
import { getAdminConnection } from '@alga-psa/db/admin';
import { convergeSchedule } from '@alga-psa/jobs/handlers/rmmAlertPollingHandlers';
import { SALESBUILDR_SYNC_JOB } from './contracts';
import { listSalesbuildrScheduleStates } from './repository';

type ScheduleRunner = Parameters<typeof convergeSchedule>[0];

/**
 * Each tenant gets its own minute within the interval. Without it every
 * tenant's full compare would start at :00 and land on the database together.
 */
export function salesbuildrCron(tenant: string, intervalMinutes: number): string {
  let hash = 0;
  for (const char of tenant) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const offset = hash % intervalMinutes;
  return intervalMinutes === 60 ? `${offset} * * * *` : `${offset}-59/${intervalMinutes} * * * *`;
}

export async function reconcileSalesbuildrSchedules(runner: ScheduleRunner, onlyTenant?: string): Promise<{ ensured: number; cancelled: number }> {
  const knex = await getAdminConnection();
  const states = (await listSalesbuildrScheduleStates(knex)).filter((state) => !onlyTenant || state.tenant === onlyTenant);
  let ensured = 0;
  let cancelled = 0;
  for (const state of states) {
    const outcome = await convergeSchedule(runner, knex, {
      tenantId: state.tenant,
      integrationId: state.integration_id,
      provider: 'salesbuildr',
      jobName: SALESBUILDR_SYNC_JOB,
      singletonKey: `${SALESBUILDR_SYNC_JOB}:${state.tenant}:${state.integration_id}`,
      eligible: state.is_active && !state.suspended,
      desiredCron: salesbuildrCron(state.tenant, state.intervalMinutes),
      data: { tenantId: state.tenant, integrationId: state.integration_id, trigger: 'schedule' },
    });
    ensured += outcome.ensured;
    cancelled += outcome.cancelled;
  }
  if (ensured || cancelled) logger.info('[SalesbuildrScheduleReconciler] converged', { integrations: states.length, ensured, cancelled });
  return { ensured, cancelled };
}
