import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { CONFIRMATION_REPORT, REVIEW_REPORT, isTenantImportJob, migrationTargetPolicies, tenantImportScope, type TenantImportStage } from './types';

/** A step between two states of a running import takes seconds; one this old was lost with its worker. */
const LOST_STEP_MS = 2 * 60 * 1000;
const PREPARING = ['uploaded', 'converting', 'inspecting', 'needs_configuration', 'preflighting'];

/** Where a whole-tenant import stands for the person looking at it, for each such job in the list. */
export async function tenantImportStages(knex: Knex, tenant: string, jobs: ReadonlyArray<Record<string, any>>): Promise<Map<string, TenantImportStage>> {
  const imports = jobs.filter(isTenantImportJob);
  const stages = new Map<string, TenantImportStage>();
  if (!imports.length) return stages;
  const reports = await tenantDb(knex, tenant).table('migration_reports')
    .whereIn('migration_job_id', imports.map(job => job.migration_job_id)).whereIn('report_type', [REVIEW_REPORT, 'transfer', CONFIRMATION_REPORT])
    .select('migration_job_id', 'report_type', knex.raw("summary ->> 'state' as state"), knex.raw("summary ->> 'partial' as partial"));
  for (const job of imports) {
    const report = (type: string) => reports.find(row => row.migration_job_id === job.migration_job_id && row.report_type === type);
    stages.set(job.migration_job_id, stageOf(job, report(REVIEW_REPORT)?.state, report('transfer')?.partial, Boolean(report(CONFIRMATION_REPORT))));
  }
  return stages;
}

function stageOf(job: Record<string, any>, review: string | undefined, partial: string | undefined, confirmed: boolean): TenantImportStage {
  const started = Boolean(tenantImportScope(migrationTargetPolicies(job)));
  const lost = Date.now() - new Date(job.updated_at).getTime() > LOST_STEP_MS;
  if (job.state === 'completed') return confirmed ? (partial === 'true' ? 'partial' : 'complete') : 'confirm';
  if (!started) {
    if (PREPARING.includes(job.state)) return 'checking';
    if (job.state === 'transfer_review') return review === 'not_fresh' ? 'not_fresh' : 'review';
    return job.state === 'blocked' ? 'blocked' : 'failed';
  }
  if (PREPARING.includes(job.state) || job.state === 'applying') return 'running';
  if (job.state === 'ready' || (job.state === 'queued' && !job.job_id)) return lost ? 'stopped' : 'running';
  if (job.state === 'queued') return 'running';
  // Refused by the last check before its first write.
  return job.state === 'blocked' && review === 'blocked' ? 'blocked' : 'stopped';
}
