import type { Knex } from 'knex';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import { carriesArrearsHold } from '@alga-psa/migration-spec';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { holdPastEndedContractPeriods } from '@alga-psa/shared/billingClients/endedContractHold';
import { hasPermission } from '@alga-psa/auth/rbac';
import { ApplierContext } from './apply/context';
import { MigrationLedger } from './apply/MigrationLedger';
import { reconcileTransfer, type ComparedRecord } from './apply/reconcileTransfer';
import { findOwnWork, readBaselineRows, sourceAlreadyReceived } from './tenantImportFreshness';
import { agreedTo, findStagedReplacements } from './tenantImportReplacements';
import { loadReview, saveReport, withFingerprint } from './tenantImportReview';
import { seatSubjects } from './technicianUserMapping';
import { configureTicketReferences } from './transferTicketReferences';
import { supportsFullTransfer } from './workspaceBillingSupport';
import {
  BASELINE_REPORT, CONFIRMATION_REPORT, REVIEW_REPORT, isTenantImportJob, migrationTargetPolicies, tenantImportScope,
  type TenantImportReport, type TenantImportReview, type TenantImportTargetPolicies,
} from './types';

/**
 * A tenant admin restoring a full export into the tenant they are signed in to.
 *
 * The admission kind beside the installation operator's. It never creates a tenant, it holds
 * the tenant under its own suspension reason, and neither kind accepts what the other wrote.
 * Tenant and user are the caller's session; nothing here reads them from a package, a
 * configuration or a request.
 */

export interface TenantImportDifference { entity: string; name?: string }

/** What a person would find the packaged record by. */
export function differenceOf({ entity, payload = {} }: ComparedRecord): TenantImportDifference | undefined {
  if (!entity) return undefined;
  const text = (...fields: string[]) => fields.map(field => payload[field]).filter(value => typeof value === 'string' && value.trim()).join(' ');
  const name = text('source_ticket_number', 'title') || text('number') || text('name') || text('first_name', 'last_name') || text('email') || text('description');
  return { entity, ...(name ? { name: name.slice(0, 200) } : {}) };
}

/** A refusal the screen states in the reader's language, by its code. */
export class TenantImportRefusedError extends Error {
  constructor(readonly code: 'PERMISSION_DENIED' | 'NOT_FOUND' | 'CHANGED' | 'NOT_ACCEPTED' | 'NOT_FRESH' | 'ON_HOLD' | 'NOT_READY' | 'NOT_RECONCILED',
    /** The first record that no longer matches the package. */
    readonly difference?: TenantImportDifference) {
    super(`TENANT_IMPORT_${code}`);
    this.name = 'TenantImportRefusedError';
  }
}

/** How `migration_jobs.error` begins when records failed, and when what was written differs from the package. */
export const RECORDS_FAILED = 'Transfer incomplete.';
export const NOT_RECONCILED_PREFIX = 'TENANT_IMPORT_NOT_RECONCILED ';

/** The first difference in a form a screen can state: the job row keeps nothing but this text. */
export function notReconciled(error: unknown, compared: ComparedRecord): unknown {
  // An error with a code is the database's or the connection's, not a comparison.
  if (!(error instanceof Error) || 'code' in error || error.name === 'MigrationApplyInterruptedError') return error;
  return new Error(NOT_RECONCILED_PREFIX + JSON.stringify({ difference: differenceOf(compared), detail: error.message }), { cause: error });
}

/** The package creates people, roles and permissions, so the importer must be allowed to do that by hand. */
const REQUIRED_PERMISSIONS = [
  ['import_export', 'manage'], ['user', 'create'], ['user', 'update'], ['security_settings', 'create'], ['security_settings', 'update'],
] as const;

export async function requireTenantImporter(knex: Knex, tenant: string, userId: string): Promise<void> {
  const user = await getUserWithRoles(userId, tenant);
  if (!user || user.is_inactive || user.tenant !== tenant || user.user_type !== 'internal'
    || await seatSubjects(tenantDb(knex, tenant)).where({ user_id: userId }).first()) throw new TenantImportRefusedError('PERMISSION_DENIED');
  for (const [resource, action] of REQUIRED_PERMISSIONS) {
    if (!await hasPermission(user, resource, action, knex)) throw new TenantImportRefusedError('PERMISSION_DENIED');
  }
}

/** The operator's lock for the same tenant, so the two paths exclude each other. */
async function lockTenant(trx: Knex.Transaction, tenant: string): Promise<void> {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`amp-workspace:${tenant.toLowerCase()}`]);
}

async function lockedJob(trx: Knex.Transaction, tenant: string, jobId: string): Promise<Record<string, any>> {
  const job = await tenantDb(trx, tenant).table('migration_jobs').where({ migration_job_id: jobId }).forUpdate().first();
  if (!job || !isTenantImportJob(job)) throw new TenantImportRefusedError('NOT_FOUND');
  return job;
}

/** Stores why this tenant cannot take the package now, as a new check would find it, and withdraws the start. */
async function refuseUnusableTenant(knex: Knex, tenant: string, jobId: string, review: TenantImportReview): Promise<'ON_HOLD' | 'NOT_FRESH' | 'CHANGED' | null> {
  const own = tenantDb(knex, tenant);
  const target = await own.table('tenants').first('suspended_at');
  const held = Boolean(target?.suspended_at);
  const blocker = held ? 'TENANT_SUSPENDED' : await sourceAlreadyReceived(knex, tenant, jobId) ? 'SOURCE_ALREADY_IMPORTED' : null;
  const found = blocker ? [] : await findOwnWork(knex, tenant);
  if (!blocker && !found.length) return null;
  await saveReport(knex, tenant, jobId, REVIEW_REPORT, blocker
    ? { ...review, state: 'blocked', blockers: [{ code: blocker }], found: [] } : { ...review, state: 'not_fresh', found });
  await own.table('migration_jobs').where({ migration_job_id: jobId })
    .update({ state: blocker ? 'blocked' : 'transfer_review', target_policies: '{}', error: null, updated_at: knex.fn.now() });
  return held ? 'ON_HOLD' : blocker ? 'CHANGED' : 'NOT_FRESH';
}

/** Check the package against this tenant again; the caller schedules it. */
export async function reopenTenantImportReview(knex: Knex, tenant: string, migrationJobId: string): Promise<void> {
  await knex.transaction(async trx => {
    await lockTenant(trx, tenant);
    const job = await lockedJob(trx, tenant, migrationJobId);
    // Only a review: an import that was started is resumed, never read again from the start.
    if (migrationTargetPolicies(job) || !['transfer_review', 'blocked', 'failed'].includes(job.state)) throw new TenantImportRefusedError('NOT_READY');
    const own = tenantDb(trx, tenant);
    // A held tenant runs no preparation: the check would never finish.
    if ((await own.table('tenants').first('suspended_at'))?.suspended_at) throw new TenantImportRefusedError('ON_HOLD');
    await own.table('migration_jobs').where({ migration_job_id: migrationJobId })
      .update({ state: 'uploaded', failure_code: null, error: null, updated_at: trx.fn.now() });
  });
}

/** Work still waiting is skipped while the tenant is held, so each job says so instead of appearing to run. */
async function withdrawWaiting(trx: Knex.Transaction, tenant: string, heldFor: string): Promise<void> {
  const own = tenantDb(trx, tenant);
  // Read together: a pull that is handing its files over is found on one side or the other.
  const waiting = await own.table('migration_jobs').whereIn('state', ['uploaded', 'connecting', 'pulling']).whereNull('records_import')
    .whereNot({ migration_job_id: heldFor }).forUpdate().select('migration_job_id', 'state', 'source_type', 'entity_type', 'created_target');
  for (const job of waiting) {
    if (job.state !== 'uploaded') {
      // As the sweep does for a pull that lost its worker: what was copied stays, and Try again goes on from there.
      await own.table('migration_jobs').where({ migration_job_id: job.migration_job_id }).update({
        state: 'failed', failure_code: 'source_pull_failed', error: 'A full import put the tenant on hold before the pull finished',
        completed_at: trx.fn.now(), updated_at: trx.fn.now(),
      });
      continue;
    }
    const review = isTenantImportJob(job) ? await loadReview(trx, tenant, job.migration_job_id) : null;
    if (review) await saveReport(trx, tenant, job.migration_job_id, REVIEW_REPORT, { ...review, state: 'blocked', blockers: [{ code: 'TENANT_SUSPENDED' }], found: [] });
    await own.table('migration_jobs').where({ migration_job_id: job.migration_job_id }).update({
      ...(review ? { state: 'blocked', target_policies: '{}' }
        : { state: 'failed', failure_code: 'preparation_abandoned', error: 'A full import put the tenant on hold before this was prepared', completed_at: trx.fn.now() }),
      updated_at: trx.fn.now(),
    });
  }
  // A reviewed import whose turn never came can be run again after the hold. Imports of records recover by themselves.
  const queued = () => own.table('migration_jobs').where({ state: 'queued' }).whereNull('records_import').whereNot({ migration_job_id: heldFor });
  await queued().whereNotNull('cancel_requested_at').update({ state: 'cancelled', completed_at: trx.fn.now(), updated_at: trx.fn.now() });
  await queued().update({ state: 'ready', job_id: null, queued_at: null, updated_at: trx.fn.now() });
  await own.table('tenant_export_jobs').where({ state: 'queued' }).update({
    state: 'failed', error: 'A full import put the tenant on hold before the export started', error_code: 'TENANT_IMPORT_ACTIVE',
    completed_at: trx.fn.now(), updated_at: trx.fn.now(),
  });
}

/**
 * The admin starts the import they reviewed. Stores what they accepted doing without, and
 * leaves the job for `migration_prepare` to stage; the caller schedules it.
 */
export async function admitTenantImport(knex: Knex, input: {
  tenant: string; userId: string; migrationJobId: string;
  /** The review that was on the screen. */
  fingerprint: string;
  acceptGaps: boolean;
  acceptReplacements: boolean;
}): Promise<void> {
  const { tenant, userId, migrationJobId } = input;
  await requireTenantImporter(knex, tenant, userId);
  const refused = await knex.transaction(async trx => {
    await lockTenant(trx, tenant);
    const job = await lockedJob(trx, tenant, migrationJobId);
    const review = await loadReview(trx, tenant, migrationJobId);
    if (job.state !== 'transfer_review' || review?.state !== 'ready' || review.fingerprint !== input.fingerprint
      || !job.package_sha256 || review.digest !== job.package_sha256) throw new TenantImportRefusedError('CHANGED');
    if ((review.gaps.length && !input.acceptGaps) || (review.replaces && !input.acceptReplacements)) throw new TenantImportRefusedError('NOT_ACCEPTED');
    const reason = await refuseUnusableTenant(trx, tenant, migrationJobId, review);
    if (reason) return reason;
    const policies: TenantImportTargetPolicies = {
      existingTarget: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true,
      transfer: {
        admission: 'tenant_admin', target: tenant, digest: review.digest, packageId: review.packageId, counts: review.counts,
        gaps: review.gaps, ...(review.replaces ? { replaces: review.replaces } : {}), admittedBy: userId, admittedAt: new Date().toISOString(),
      },
    };
    await tenantDb(trx, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
      state: 'uploaded', owner_user_id: userId, target_policies: JSON.stringify(policies), error: null, failure_code: null, updated_at: trx.fn.now(),
    });
    return null;
  });
  // The finding is stored, so the screen names what is in the way.
  if (refused) throw new TenantImportRefusedError(refused);
}

/**
 * The last check before the first write, under the tenant's lock. From here until the admin
 * confirms, the tenant is held: no email, scheduled job, API key, webhook, push or workflow action runs for it.
 * All the apply needs is stored with the hold, so a held tenant can always be resumed.
 * Returns false when the tenant was put to use, on hold or already given this source since the admin started the import,
 * or when it would now write over a record that was not on the list they agreed to.
 */
export async function beginTenantImport(knex: Knex, tenant: string, migrationJobId: string): Promise<boolean> {
  return knex.transaction(async trx => {
    await lockTenant(trx, tenant);
    const job = await lockedJob(trx, tenant, migrationJobId);
    const scope = tenantImportScope(migrationTargetPolicies(job));
    const review = await loadReview(trx, tenant, migrationJobId);
    if (!scope || !review || scope.target !== tenant || scope.digest !== job.package_sha256 || scope.packageId !== job.package_id) {
      throw new Error('This import was not admitted for this tenant and package');
    }
    if (await refuseUnusableTenant(trx, tenant, migrationJobId, review)) return false;
    const replaces = await findStagedReplacements(trx, tenant, migrationJobId);
    if (!agreedTo(replaces, scope.replaces)) {
      await saveReport(trx, tenant, migrationJobId, REVIEW_REPORT, withFingerprint({ ...review, replaces, replacesChanged: true }));
      await tenantDb(trx, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId })
        .update({ state: 'transfer_review', target_policies: '{}', error: null, updated_at: trx.fn.now() });
      return false;
    }
    await saveReport(trx, tenant, migrationJobId, BASELINE_REPORT, { rows: await readBaselineRows(trx, tenant) });
    await configureTicketReferences(trx, tenant, migrationJobId, { reuse: true });
    // The clock now, not when this transaction began: a resume that waited for the lock must see a live import.
    await tenantDb(trx, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).update({ updated_at: new Date() });
    await tenantDb(trx, tenant).table('tenants').update({ suspended_at: trx.fn.now(), suspended_reason: 'amp_tenant_import' });
    await withdrawWaiting(trx, tenant, migrationJobId);
    return true;
  });
}

/** A step between two states that has not moved for this long was lost with its worker; a live one stamps every minute. */
const LOST_STEP = "now() - interval '2 minutes'";

/**
 * Continue an import that stopped, with the package it was started with. What was restored
 * stays restored: the ledger skips it. Returns which job the caller has to schedule.
 */
export async function resumeTenantImport(knex: Knex, input: { tenant: string; userId: string; migrationJobId: string }): Promise<'prepare' | 'apply'> {
  const { tenant, userId, migrationJobId } = input;
  await requireTenantImporter(knex, tenant, userId);
  return knex.transaction(async trx => {
    await lockTenant(trx, tenant);
    const own = tenantDb(trx, tenant);
    const job = await lockedJob(trx, tenant, migrationJobId);
    if (!tenantImportScope(migrationTargetPolicies(job))) throw new TenantImportRefusedError('NOT_READY');
    const target = await own.table('tenants').first('suspended_at', 'suspended_reason');
    const started = await own.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: BASELINE_REPORT }).first('migration_report_id');
    const held = Boolean(target?.suspended_at) && target.suspended_reason === 'amp_tenant_import' && Boolean(started);
    const next = (state: string) => own.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
      state, owner_user_id: userId, job_id: null, queued_at: null, cancel_requested_at: null, completed_at: null,
      error: null, failure_code: null, failure_diagnostics: null, updated_at: trx.fn.now(),
    });
    const lost = Boolean(await own.table('migration_jobs').where({ migration_job_id: migrationJobId }).whereRaw(`updated_at < ${LOST_STEP}`).first('migration_job_id'));
    if (held) {
      const undispatched = job.state === 'ready' || (job.state === 'queued' && !job.job_id);
      if (!(lost && undispatched) && !['blocked', 'failed', 'cancelled'].includes(job.state)) throw new TenantImportRefusedError('NOT_READY');
      await next('ready');
      return 'apply';
    }
    // Stopped before anything was written, so the package is staged again.
    const unfinished = lost && ['needs_configuration', 'ready', 'blocked'].includes(job.state);
    if (!(unfinished || job.state === 'failed')) throw new TenantImportRefusedError('NOT_READY');
    if (target?.suspended_at) throw new TenantImportRefusedError('ON_HOLD');
    await next('uploaded');
    return 'prepare';
  });
}

/**
 * Contracts are restored inactive, so nothing bills while an import is under review. Call this once the restored rows have
 * been reconciled with the package: it makes them active and holds what must not be billed by itself.
 */
export async function restoreActiveAssignments(trx: Knex.Transaction, tenant: string, jobId: string): Promise<void> {
  const own = tenantDb(trx, tenant);
  const restored = (entityType: string) => own.table('migration_identity_mappings as m')
    .where({ 'm.migration_job_id': jobId, 'm.entity_type': entityType }).select('m.target_entity_id');
  const assignments = restored('client_contracts')
    .join('migration_staged_records as s', function () {
      this.on('s.tenant', 'm.tenant').andOn('s.migration_job_id', 'm.migration_job_id')
        .andOn('s.entity_type', 'm.entity_type').andOn('s.namespace', 'm.namespace').andOn('s.source_record_id', 'm.source_record_id');
    })
    .whereRaw("s.payload->>'active' = '1'");
  await own.table('client_contracts').whereIn('client_contract_id', assignments).update({ is_active: true });
  await holdPeriodsOfOlderPackage(trx, tenant, jobId, restored);
}

/**
 * A package written before the arrears hold cutoff existed says nothing about which final periods of ended contracts were
 * already owed, and billing them now takes none of anyone's say-so. So they are held as the upgrade migration holds them:
 * the assignments that have ended by the day of the import get that day as their cutoff, and the restored periods that
 * match it are held. A newer package carries the source's own cutoffs, and an end date without one bills as usual.
 */
async function holdPeriodsOfOlderPackage(trx: Knex.Transaction, tenant: string, jobId: string,
  restored: (entityType: string) => Knex.QueryBuilder): Promise<void> {
  const own = tenantDb(trx, tenant);
  const job = await own.table('migration_jobs').where({ migration_job_id: jobId }).first('manifest');
  const version = job?.manifest?.format_version;
  if (typeof version !== 'string') throw new Error(`Migration job ${jobId} has no package version`);
  if (carriesArrearsHold(version)) return;
  await lockTenantBilling(trx, tenant);
  const today = new Date().toISOString().slice(0, 10);
  await own.table('client_contracts').whereIn('client_contract_id', restored('client_contracts'))
    .where('end_date', '<', today).whereNull('arrears_hold_through').update({ arrears_hold_through: today });
  const periods = (await restored('recurring_periods')).map((row: { target_entity_id: string }) => row.target_entity_id);
  // One bind parameter per record, and a statement takes only so many.
  for (let from = 0; from < periods.length; from += 5_000) {
    await holdPastEndedContractPeriods(trx, tenant, periods.slice(from, from + 5_000));
  }
}

/** A one-time workflow start that came due during the hold was skipped and never fires again, so it says so instead of staying scheduled. */
async function endMissedWorkflowStarts(trx: Knex.Transaction, tenant: string): Promise<void> {
  // Only the Enterprise migrations create this table.
  if (!await trx.schema.hasTable('tenant_workflow_schedule')) return;
  await tenantDb(trx, tenant).table('tenant_workflow_schedule').where({ trigger_type: 'schedule', status: 'scheduled' }).where('run_at', '<=', trx.fn.now()).update({
    enabled: false, status: 'failed', next_fire_at: null, last_run_status: 'skipped', last_error: 'A full import held this workspace at the scheduled time', updated_at: trx.fn.now(),
  });
}

/**
 * The admin confirms the result. Everything the package carried is compared once more; only
 * then is the tenant released. Imported people stay inactive and imported workflows paused.
 */
export async function confirmTenantImport(knex: Knex, input: { tenant: string; userId: string; migrationJobId: string }): Promise<TenantImportReport> {
  const { tenant, userId, migrationJobId } = input;
  await requireTenantImporter(knex, tenant, userId);
  return knex.transaction(async trx => {
    await lockTenant(trx, tenant);
    const own = tenantDb(trx, tenant);
    const job = await lockedJob(trx, tenant, migrationJobId);
    const policies = migrationTargetPolicies(job);
    const scope = tenantImportScope(policies);
    const target = await own.table('tenants').where({ suspended_reason: 'amp_tenant_import' }).whereNotNull('suspended_at').forUpdate().first('tenant');
    if (!target || !scope || job.state !== 'completed' || scope.target !== tenant || scope.digest !== job.package_sha256 || scope.packageId !== job.package_id
      || !supportsFullTransfer(job.manifest?.format_version)
      || !await own.table('migration_reports').where({ migration_job_id: migrationJobId, report_type: 'transfer' }).first('migration_report_id')) {
      throw new TenantImportRefusedError('NOT_READY');
    }
    let report: TenantImportReport;
    const compared: ComparedRecord = {};
    try {
      report = await reconcileTransfer(trx, new ApplierContext(tenant, migrationJobId, 0, job.owner_user_id, {}, new MigrationLedger(tenant), policies), compared) as TenantImportReport;
    } catch (error) {
      if (error instanceof Error && !('code' in error)) throw Object.assign(new TenantImportRefusedError('NOT_RECONCILED', differenceOf(compared)), { cause: error });
      throw error;
    }
    await restoreActiveAssignments(trx, tenant, migrationJobId);
    await endMissedWorkflowStarts(trx, tenant);
    await own.table('tenants').where({ suspended_reason: 'amp_tenant_import' }).update({ suspended_at: null, suspended_reason: null });
    await saveReport(trx, tenant, migrationJobId, CONFIRMATION_REPORT, { digest: scope.digest, confirmedBy: userId, confirmedAt: new Date().toISOString() });
    return report;
  }, { isolationLevel: 'serializable' });
}
