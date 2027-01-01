'use server';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { BASELINE_REPORT } from '@alga-psa/jobs/lib/migrations/types';

// Apart from the import's own actions: every MSP page asks this, and none of them needs the engine.
/** Whether this tenant is held for an import, for the banner every signed-in colleague sees. */
export async function getTenantImportMode(): Promise<{ active: boolean; migrationJobId: string | null }> {
  const user = await getCurrentUser();
  if (!user?.tenant || user.user_type !== 'internal') return { active: false, migrationJobId: null };
  const { knex } = await createTenantKnex(user.tenant);
  const own = tenantDb(knex, user.tenant);
  const target = await own.table('tenants').first('suspended_reason');
  if (target?.suspended_reason !== 'amp_tenant_import') return { active: false, migrationJobId: null };
  if (!await hasPermission(user, 'import_export', 'manage')) return { active: true, migrationJobId: null };
  const report = await own.table('migration_reports').where({ report_type: BASELINE_REPORT }).orderBy('created_at', 'desc').first('migration_job_id');
  return { active: true, migrationJobId: report?.migration_job_id ?? null };
}
