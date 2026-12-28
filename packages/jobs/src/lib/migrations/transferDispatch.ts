import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { migrationTargetPolicies, tenantImportScope } from './types';

/** The only work allowed through the suspension is this target's admitted
 * apply attempt. The handler independently claims and checks the attempt. */
export async function admittedTransferDelivery(knex: Knex, tenant: string, data: Record<string, unknown>): Promise<boolean> {
  return deliverable(knex, tenant, data, { reason: 'amp_workspace_review', created: true });
}

/** The same exception for an import a tenant admin admitted into their own tenant. */
export async function admittedTenantImportDelivery(knex: Knex, tenant: string, data: Record<string, unknown>): Promise<boolean> {
  return deliverable(knex, tenant, data, { reason: 'amp_tenant_import', created: false });
}

/** Either admission. What the job runners ask before letting an apply through a suspension. */
export async function admittedApplyDelivery(knex: Knex, tenant: string, data: Record<string, unknown>): Promise<boolean> {
  return await admittedTransferDelivery(knex, tenant, data) || await admittedTenantImportDelivery(knex, tenant, data);
}

async function deliverable(knex: Knex, tenant: string, data: Record<string, unknown>, kind: { reason: string; created: boolean }): Promise<boolean> {
  if (typeof data.migrationJobId !== 'string' || typeof data.userId !== 'string' || typeof data.migrationQueuedAt !== 'string') return false;
  const own = tenantDb(knex, tenant);
  const target = await own.table('tenants').where({ suspended_reason: kind.reason }).first();
  if (!target?.suspended_at) return false;
  const job = await own.table('migration_jobs').where({
    migration_job_id: data.migrationJobId, owner_user_id: data.userId, queued_at: data.migrationQueuedAt, created_target: kind.created,
  }).first();
  if (!job || !['queued', 'applying'].includes(job.state)) return false;
  const policies = migrationTargetPolicies(job);
  const transfer = kind.created ? policies?.transfer : tenantImportScope(policies);
  return Boolean(transfer && transfer.target === tenant && transfer.digest === job.package_sha256 && transfer.packageId === job.package_id);
}
