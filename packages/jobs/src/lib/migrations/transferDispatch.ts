import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { migrationTargetPolicies } from './types';

/** The only work allowed through the suspension is this target's admitted
 * apply attempt. The handler independently claims and checks the attempt. */
export async function admittedTransferDelivery(knex: Knex, tenant: string, data: Record<string, unknown>): Promise<boolean> {
  if (typeof data.migrationJobId !== 'string' || typeof data.userId !== 'string' || typeof data.migrationQueuedAt !== 'string') return false;
  const own = tenantDb(knex, tenant);
  const target = await own.table('tenants').where({ suspended_reason: 'amp_workspace_review' }).first();
  if (!target?.suspended_at) return false;
  const job = await own.table('migration_jobs').where({
    migration_job_id: data.migrationJobId, owner_user_id: data.userId, queued_at: data.migrationQueuedAt, created_target: true,
  }).first();
  if (!job || !['queued', 'applying'].includes(job.state)) return false;
  const transfer = migrationTargetPolicies(job)?.transfer;
  return Boolean(transfer && transfer.target === tenant && transfer.digest === job.package_sha256 && transfer.packageId === job.package_id);
}
