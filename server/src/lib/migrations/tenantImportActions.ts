'use server';

import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';
import { initializeJobRunner } from '@/lib/jobs/initializeJobRunner';
import { dispatchMigrationApply } from '@alga-psa/jobs/lib/migrations/applyDispatch';
import { MIGRATION_PREPARE_JOB } from '@alga-psa/jobs/lib/migrations/migrationJobNames';
import { loadReview } from '@alga-psa/jobs/lib/migrations/tenantImportReview';
import {
  TenantImportRefusedError, type TenantImportDifference, admitTenantImport, confirmTenantImport as confirmImport, resumeTenantImport as resumeImport,
} from '@alga-psa/jobs/lib/migrations/tenantImportAdmission';
import { loadImportStop } from '@alga-psa/jobs/lib/migrations/tenantImportStop';
import { tenantImportStages } from './tenantImportStage';
import {
  CONFIRMATION_REPORT, isTenantImportJob, migrationTargetPolicies, tenantImportScope, type TenantImportReport, type TenantImportReview, type TenantImportStop,
} from './types';

/**
 * A tenant admin's own whole-tenant import, from Settings > Import/Export.
 *
 * Tenant and user are always the session's: no action here accepts either. Refusals are
 * returned as codes, because a production build replaces the text of a thrown error.
 */
export type TenantImportErrorCode = InstanceType<typeof TenantImportRefusedError>['code'] | 'FAILED';
export type TenantImportResult = { ok: true } | { ok: false; code: TenantImportErrorCode; difference?: TenantImportDifference };

export interface TenantImportView {
  review: TenantImportReview | null;
  /** Set once an admin started the import. */
  started: { by: string; at: string } | null;
  /** The tenant is held for this import: it runs, stopped, or waits to be confirmed. */
  held: boolean;
  /** Why it stands still, while it does. */
  stop: TenantImportStop | null;
  /** Whether this user may start, resume and confirm it. */
  canManage: boolean;
  report: TenantImportReport | null;
  confirmed: { by: string; at: string } | null;
}

async function session(action: 'read' | 'manage'): Promise<{ tenant: string; userId: string }> {
  const user = await getCurrentUser();
  // The package is a whole tenant's book of business: client-portal users never see one.
  if (!user?.tenant || user.user_type !== 'internal' || !await hasPermission(user, 'import_export', action)) {
    throw new TenantImportRefusedError('PERMISSION_DENIED');
  }
  return { tenant: user.tenant, userId: user.user_id };
}

async function attempt(work: () => Promise<void>): Promise<TenantImportResult> {
  try {
    await work();
    return { ok: true };
  } catch (error) {
    if (error instanceof TenantImportRefusedError) {
      if (error.code === 'NOT_RECONCILED') logger.error('[tenant_import] the restored records no longer match the package', { error: (error.cause as Error)?.message });
      return { ok: false, code: error.code, ...(error.difference ? { difference: error.difference } : {}) };
    }
    logger.error('[tenant_import] action failed', { error });
    return { ok: false, code: 'FAILED' };
  }
}

async function schedulePreparation(tenant: string, userId: string, migrationJobId: string): Promise<void> {
  const { knex } = await createTenantKnex(tenant);
  try {
    await initializeJobRunner();
    await (await getJobRunner()).scheduleJob(MIGRATION_PREPARE_JOB, {
      tenantId: tenant, userId, migrationJobId, metadata: { user_id: userId, migrationJobId },
    });
  } catch (error) {
    await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId, state: 'uploaded' })
      .update({ state: 'failed', failure_code: 'scheduling_failed', error: 'Preparation could not be scheduled', updated_at: knex.fn.now() });
    throw error;
  }
}

export async function getTenantImport(migrationJobId: string): Promise<TenantImportView | null> {
  const { tenant } = await session('read');
  const { knex } = await createTenantKnex(tenant);
  const own = tenantDb(knex, tenant);
  const job = await own.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job || !isTenantImportJob(job)) return null;
  const scope = tenantImportScope(migrationTargetPolicies(job));
  const target = await own.table('tenants').first('suspended_reason');
  const report = async (type: string) => {
    const row = await own.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: type }).first('summary');
    return typeof row?.summary === 'string' ? JSON.parse(row.summary) : row?.summary ?? null;
  };
  const [review, transfer, confirmation] = await Promise.all([loadReview(knex, tenant, migrationJobId), report('transfer'), report(CONFIRMATION_REPORT)]);
  const stopped = (await tenantImportStages(knex, tenant, [job])).get(migrationJobId) === 'stopped';
  const user = await getCurrentUser();
  const names = await userNames(own, [scope?.admittedBy, confirmation?.confirmedBy]);
  return {
    review,
    started: scope ? { by: names[scope.admittedBy] ?? '', at: scope.admittedAt } : null,
    held: Boolean(scope) && target?.suspended_reason === 'amp_tenant_import',
    stop: stopped ? await loadImportStop(knex, tenant, job) : null,
    canManage: Boolean(user && await hasPermission(user, 'import_export', 'manage')),
    report: transfer,
    confirmed: confirmation ? { by: names[confirmation.confirmedBy] ?? '', at: confirmation.confirmedAt } : null,
  };
}

async function userNames(own: ReturnType<typeof tenantDb>, ids: Array<string | undefined>): Promise<Record<string, string>> {
  const wanted = ids.filter((id): id is string => Boolean(id));
  if (!wanted.length) return {};
  const users = await own.table('users').whereIn('user_id', wanted).select('user_id', 'first_name', 'last_name', 'email');
  return Object.fromEntries(users.map(user => [user.user_id, [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email]));
}

/** Start the import from the review that was on the screen. */
export async function startTenantImport(migrationJobId: string, input: { fingerprint: string; acceptGaps: boolean }): Promise<TenantImportResult> {
  return attempt(async () => {
    const { tenant, userId } = await session('manage');
    const { knex } = await createTenantKnex(tenant);
    await admitTenantImport(knex, { tenant, userId, migrationJobId, fingerprint: String(input.fingerprint), acceptGaps: input.acceptGaps === true });
    await schedulePreparation(tenant, userId, migrationJobId);
  });
}

/** Check the package against this tenant again, after something in the way was removed. */
export async function recheckTenantImport(migrationJobId: string): Promise<TenantImportResult> {
  return attempt(async () => {
    const { tenant, userId } = await session('manage');
    const { knex } = await createTenantKnex(tenant);
    const own = tenantDb(knex, tenant);
    const job = await own.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
    if (!job || !isTenantImportJob(job)) throw new TenantImportRefusedError('NOT_FOUND');
    // Only a review: an import that was started is resumed, never read again from the start.
    const reset = migrationTargetPolicies(job) ? 0 : await own.table('migration_jobs')
      .where({ migration_job_id: migrationJobId }).whereIn('state', ['transfer_review', 'blocked', 'failed'])
      .update({ state: 'uploaded', failure_code: null, error: null, updated_at: knex.fn.now() });
    if (!reset) throw new TenantImportRefusedError('NOT_READY');
    await schedulePreparation(tenant, userId, migrationJobId);
  });
}

export async function resumeTenantImport(migrationJobId: string): Promise<TenantImportResult> {
  return attempt(async () => {
    const { tenant, userId } = await session('manage');
    const { knex } = await createTenantKnex(tenant);
    if (await resumeImport(knex, { tenant, userId, migrationJobId }) === 'prepare') {
      await schedulePreparation(tenant, userId, migrationJobId);
      return;
    }
    await dispatchMigrationApply(knex, tenant, { migrationJobId, userId, getRunner: async () => {
      await initializeJobRunner();
      return getJobRunner();
    } });
  });
}

export async function confirmTenantImport(migrationJobId: string): Promise<TenantImportResult> {
  return attempt(async () => {
    const { tenant, userId } = await session('manage');
    const { knex } = await createTenantKnex(tenant);
    await confirmImport(knex, { tenant, userId, migrationJobId });
  });
}
