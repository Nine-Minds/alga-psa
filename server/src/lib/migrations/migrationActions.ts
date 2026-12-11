'use server';

import { createTenantKnex, tenantDb, type TenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';
import { initializeJobRunner } from '@/lib/jobs/initializeJobRunner';
import type { Knex } from 'knex';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import type { AmpDiagnostic } from '@alga-psa/migration-sdk';
import { getUploadPolicy } from '@alga-psa/storage/config/storage';
import type { AssetTypeField } from '@alga-psa/types';
import { isLicensedUserType } from '@alga-psa/types';
import { loadTicketBoardChoices, validateTicketBoardConfiguration, type TicketBoardChoices } from './ticketBoardConfiguration';
import { reconcileMigrationRunnerFailure } from './migrationRunnerRecovery';
import { MigrationPlanner, parseConfiguration } from './MigrationPlanner';
import { isMigrationFailureCode } from '@alga-psa/jobs/lib/migrations/migrationFailure';
import { MigrationReportService } from './MigrationReportService';
import {
  loadMigrationPreflightRecords,
  saveMigrationConflictResolution,
  saveMigrationRecordImporterWinsFields,
  type LoadMigrationPreflightRecordsOptions,
} from './migrationPreflightService';
import {
  type MigrationConflictResolution,
  type MigrationEntityProgress,
  type MigrationJobConfiguration,
  type MigrationJobDetails,
  type MigrationJobSummary,
  type MigrationOutcomeRecord,
  type MigrationOutcomeSummary,
  type MigrationPreflightRecordsResult,
  type MigrationSkipProvenance,
  type PreflightResult,
  type SetMigrationImporterWinsResult,
} from './types';

async function requirePermission(action: 'read' | 'manage'): Promise<{ tenant: string; userId: string }> {
  const currentUser = await getCurrentUser();
  if (!currentUser) {
    throw new Error('No authenticated user found');
  }
  const allowed = await hasPermission(currentUser, 'import_export', action);
  if (!allowed) {
    throw new Error('Permission denied for imports & exports');
  }
  if (!currentUser.tenant) {
    throw new Error('No tenant found');
  }
  return { tenant: currentUser.tenant, userId: currentUser.user_id };
}

export async function listMigrationJobs(): Promise<MigrationJobSummary[]> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  let jobs = await db.table('migration_jobs').orderBy('created_at', 'desc').limit(100);
  for (const job of jobs.filter(row => ['queued', 'applying'].includes(row.state) && row.job_id)) {
    await reconcileMigrationRunnerFailure(knex, tenant, job.migration_job_id);
  }
  jobs = await db.table('migration_jobs').orderBy('created_at', 'desc').limit(100);
  const entities = await db
    .table('migration_job_entities')
    .whereIn(
      'migration_job_id',
      jobs.map((job) => job.migration_job_id)
    );

  return jobs.map((job) => toSummary(job, entities));
}

/**
 * The one upload limit, read from the storage policy rather than restated in
 * the browser: the dialog shows it in its hint and refuses a larger selection
 * before it sends a byte (FR4, FR7).
 */
export async function getMigrationUploadLimit(): Promise<{ maxFileSize: number }> {
  await requirePermission('manage');
  const { maxFileSize } = await getUploadPolicy();
  return { maxFileSize };
}

export async function getMigrationJobDetails(migrationJobId: string): Promise<MigrationJobDetails> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  await reconcileMigrationRunnerFailure(knex, tenant, migrationJobId);
  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  const entities = await db.table('migration_job_entities').where({ migration_job_id: migrationJobId });
  // What the converter noticed about the source, persisted by `migration_prepare`
  // when the package it produced was accepted. The operator has to see it before
  // applying, so it is part of the detail rather than a separate fetch.
  const conversionReport = await db
    .table('migration_reports')
    .where({ migration_job_id: migrationJobId, report_type: 'conversion' })
    .first();
  const conversionSummary = parseReportSummary(conversionReport?.summary);

  return {
    ...toSummary(job, entities),
    conversionNotes: Array.isArray(conversionSummary.diagnostics) ? conversionSummary.diagnostics : [],
    conversionNoteCount: typeof conversionSummary.diagnosticCount === 'number' ? conversionSummary.diagnosticCount : 0,
    failureDiagnostics: parseDiagnostics(job.failure_diagnostics),
    manifest: typeof job.manifest === 'string' ? JSON.parse(job.manifest) : job.manifest,
    configuration: parseConfiguration(job.configuration),
    error: job.error ?? null,
    preflightedAt: job.preflighted_at ? new Date(job.preflighted_at).toISOString() : null,
    startedAt: job.started_at ? new Date(job.started_at).toISOString() : null,
  };
}

export interface MigrationConfigurationOptions {
  boards: Array<{ id: string; name: string }>;
  ticketChoicesByBoard: Record<string, TicketBoardChoices>;
  packageCategoryNames: string[];
  assetTypes: Array<{ slug: string; name: string; isBuiltin: boolean; fields: AssetTypeField[] }>;
  assetStatuses: Array<{ slug: string; label: string; kind: string }>;
  vendors: Array<{ id: string; name: string }>;
  serviceTypes: Array<{ id: string; name: string }>;
  users: Array<{ id: string; name: string; email: string | null; username: string | null }>;
  packageStatusNames: string[];
  packagePriorityNames: string[];
  packageAssetTypeNames: string[];
  packageAssetStatuses: Array<{ name: string; statusKind: string | null }>;
  packageAssetVendorNames: string[];
  packageCheckoutUsers: Array<{ key: string; email: string | null; name: string | null }>;
  packageAssetCustomFields: Array<{ assetTypeName: string; fieldName: string; sampleValue: string | null; recordCount: number }>;
  stagedEntityTypes: AmpEntityType[];
}

export async function getMigrationConfigurationOptions(
  migrationJobId: string
): Promise<MigrationConfigurationOptions> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  return loadMigrationConfigurationOptions(db, knex, migrationJobId, tenant);
}

/** Kept separate so the database-backed suite exercises this exact query. */
export async function loadMigrationConfigurationOptions(
  db: TenantDb,
  knex: Knex,
  migrationJobId: string,
  tenant: string
): Promise<MigrationConfigurationOptions> {

  const distinctPayloadValues = async (entityType: string, field: string): Promise<string[]> => {
    const rows = await db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: entityType })
      .whereRaw('payload ->> ? IS NOT NULL', [field])
      .distinct(knex.raw('payload ->> ? AS value', [field]))
      .orderBy('value');
    return rows.map((row: { value: string }) => row.value);
  };

  // Clients are picked by server search in the panel, so they are not listed here.
  const [boards, assetTypes, assetStatuses, vendors, serviceTypes, users, stagedTypes] = await Promise.all([
    db.table('boards').select('board_id', 'board_name').orderBy('board_name'),
    db.table('asset_type_registry').select('slug', 'name', 'is_builtin', 'fields_schema').orderBy('name'),
    db.table('asset_statuses').where({ is_active: true }).select('slug', 'label', 'kind').orderBy('display_order', 'asc'),
    db.table('vendors').select('vendor_id', 'vendor_name').orderBy('vendor_name'),
    db.table('service_types').where({ is_active: true }).select('id', 'name').orderBy('name'),
    db
      .table('users')
      .where({ is_inactive: false })
      .select('user_id', 'first_name', 'last_name', 'email', 'username', 'user_type')
      .orderBy(['first_name', 'last_name']),
    db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .distinct('entity_type'),
  ]);

  const [
    packageStatusNames,
    packagePriorityNames,
    packageAssetTypeNames,
    packageCategoryNames,
    stagedAssetStatusRows,
    stagedAssetVendorRows,
    stagedCheckoutUserRows,
  ] = await Promise.all([
    distinctPayloadValues('tickets', 'status_name'),
    distinctPayloadValues('tickets', 'priority_name'),
    distinctPayloadValues('assets', 'asset_type_name'),
    distinctPayloadValues('tickets', 'category_name'),
    db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets' })
      .whereRaw(`COALESCE(BTRIM(payload ->> 'status'), '') <> ''`)
      .select(
        knex.raw(`BTRIM(payload ->> 'status') AS status_name`),
        knex.raw(`NULLIF(BTRIM((NULLIF(payload ->> 'extension_json', '')::jsonb) ->> 'status_kind'), '') AS status_kind`),
      ),
    db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'assets' })
      .whereRaw(`COALESCE(BTRIM((NULLIF(payload ->> 'extension_json', '')::jsonb) ->> 'vendor_name'), '') <> ''`)
      .distinct(knex.raw(`BTRIM((NULLIF(payload ->> 'extension_json', '')::jsonb) ->> 'vendor_name') AS value`))
      .orderBy('value'),
    db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'checkouts' })
      .whereRaw(`payload ->> 'holder_kind' = 'user'`)
      .whereRaw(`COALESCE(payload ->> 'is_open', '1') <> '0'`)
      .whereRaw(`payload ->> 'checked_in_at' IS NULL`)
      .select('payload'),
  ]);
  const customFieldQuery = await knex.raw(`
    SELECT s.payload->>'asset_type_name' AS "assetTypeName", field.key AS "fieldName",
           MIN(field.value #>> '{}') AS "sampleValue", COUNT(*)::int AS "recordCount"
    FROM migration_staged_records s
    CROSS JOIN LATERAL jsonb_each(s.custom_field_values) AS field(key, value)
    WHERE s.tenant = ? AND s.migration_job_id = ? AND s.entity_type = 'assets'
    GROUP BY s.payload->>'asset_type_name', field.key
    ORDER BY 1, 2`, [tenant, migrationJobId]);

  const assetStatusMap = new Map<string, string | null>();
  for (const row of stagedAssetStatusRows as Array<{ status_name: string; status_kind: string | null }>) {
    if (!row.status_name) continue;
    if (!assetStatusMap.has(row.status_name) || (!assetStatusMap.get(row.status_name) && row.status_kind)) {
      assetStatusMap.set(row.status_name, row.status_kind ?? null);
    }
  }
  const packageAssetStatuses = [...assetStatusMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, statusKind]) => ({ name, statusKind }));

  const packageAssetVendorNames = (stagedAssetVendorRows as Array<{ value: string }>)
    .map((row) => row.value)
    .filter(Boolean);

  const checkoutUserMap = new Map<string, { key: string; email: string | null; name: string | null }>();
  for (const row of stagedCheckoutUserRows as Array<{ payload: unknown }>) {
    const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown>;
    const email = typeof payload.holder_user_email === 'string' && payload.holder_user_email.trim()
      ? payload.holder_user_email.trim().toLowerCase()
      : null;
    const ext = typeof payload.holder_external_identifier === 'string' && payload.holder_external_identifier.trim()
      ? payload.holder_external_identifier.trim()
      : null;
    const name = typeof payload.holder_name === 'string' && payload.holder_name.trim()
      ? payload.holder_name.trim()
      : null;
    const key = email ?? ext ?? name;
    if (!key || checkoutUserMap.has(key)) continue;
    checkoutUserMap.set(key, { key, email, name });
  }
  const packageCheckoutUsers = [...checkoutUserMap.values()].sort((a, b) => a.key.localeCompare(b.key));

  return {
    boards: boards.map((row) => ({ id: row.board_id, name: row.board_name })),
    ticketChoicesByBoard: Object.fromEntries(await Promise.all(boards.map(async (board) => [board.board_id, await loadTicketBoardChoices(knex, tenant, board.board_id)]))),
    packageCategoryNames,
    assetTypes: assetTypes.map((row) => ({
      slug: row.slug,
      name: row.name,
      isBuiltin: Boolean(row.is_builtin),
      fields: (typeof row.fields_schema === 'string' ? JSON.parse(row.fields_schema) : row.fields_schema ?? []) as AssetTypeField[],
    })),
    assetStatuses: assetStatuses.map((row: { slug: string; label: string; kind: string }) => ({
      slug: row.slug,
      label: row.label,
      kind: row.kind,
    })),
    vendors: vendors.map((row: { vendor_id: string; vendor_name: string }) => ({
      id: row.vendor_id,
      name: row.vendor_name,
    })),
    serviceTypes: serviceTypes.map((row) => ({ id: row.id, name: row.name })),
    users: users
      .filter((row: { user_type?: string | null }) => !row.user_type || isLicensedUserType(row.user_type))
      .map((row: { user_id: string; first_name?: string | null; last_name?: string | null; email?: string | null; username?: string | null }) => ({
        id: row.user_id,
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.username || row.email || 'User',
        email: row.email ?? null,
        username: row.username ?? null,
      })),
    packageStatusNames,
    packagePriorityNames,
    packageAssetTypeNames,
    packageAssetStatuses,
    packageAssetVendorNames,
    packageCheckoutUsers,
    packageAssetCustomFields: (customFieldQuery.rows ?? customFieldQuery).map((row: any) => ({
      assetTypeName: row.assetTypeName,
      fieldName: row.fieldName,
      sampleValue: row.sampleValue,
      recordCount: Number(row.recordCount),
    })),
    stagedEntityTypes: stagedTypes.map((row: { entity_type: AmpEntityType }) => row.entity_type),
  };
}

export async function saveMigrationConfiguration(
  migrationJobId: string,
  configuration: MigrationJobConfiguration
): Promise<void> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  if (['queued', 'applying', 'completed', 'completed_with_errors'].includes(job.state)) {
    throw new Error(`Configuration cannot change while the job is ${job.state}.`);
  }

  if (configuration.tickets) {
    const errors = await validateTicketBoardConfiguration(knex, tenant, configuration.tickets);
    if (errors.length) throw new Error(errors.join(' '));
  }

  await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
    configuration: JSON.stringify(configuration),
    // Changing configuration invalidates any prior plan.
    state: 'needs_configuration',
    preflighted_at: null,
    updated_at: knex.fn.now(),
  });
}

export async function preflightMigrationJob(migrationJobId: string): Promise<PreflightResult> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  // A job left in 'preflighting' by a crashed or killed request would otherwise
  // be un-preflightable forever, so a stale one may be re-run.
  const staleAfterMs = 5 * 60 * 1000;
  const staleInFlight =
    job.state === 'preflighting' && Date.now() - new Date(job.updated_at).getTime() > staleAfterMs;
  if (!['needs_configuration', 'blocked', 'ready', 'failed'].includes(job.state) && !staleInFlight) {
    throw new Error(`Job in state ${job.state} cannot be preflighted.`);
  }

  await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .update({ state: 'preflighting', updated_at: knex.fn.now() });

  try {
    const planner = new MigrationPlanner(knex, tenant);
    return await planner.preflight(migrationJobId);
  } catch (error) {
    // The planner resets per-record blocks before it can fail, so any prior
    // plan is no longer trustworthy; send the job back to be preflighted again
    // rather than leaving it spinning in 'preflighting'.
    try {
      await db
        .table('migration_jobs')
        .where({ migration_job_id: migrationJobId })
        .update({ state: 'needs_configuration', preflighted_at: null, updated_at: knex.fn.now() });
    } catch (revertError) {
      console.error('[migrations] failed to revert job state after preflight failure', revertError);
    }
    throw error;
  }
}

export async function executeMigrationJob(migrationJobId: string): Promise<{ jobId: string }> {
  const { tenant, userId } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  if (job.state !== 'ready') {
    throw new Error('Only a job with a clean preflight can run. Preflight it first.');
  }

  const unresolvedConflict = await db
    .table('migration_staged_records')
    .where({ migration_job_id: migrationJobId, planned_outcome: 'conflict' })
    .first('migration_staged_record_id');
  if (unresolvedConflict) {
    throw new Error('All reconciliation conflicts must be resolved before running the migration.');
  }

  // AMP apply must use the same edition-aware runner that registers its worker
  // handler. The legacy JobService always enqueues through pg-boss, which can
  // be consumed by an unrelated CE worker in an enterprise deployment.
  await initializeJobRunner();
  const runner = await getJobRunner();
  // A runner may start the handler before scheduleJob returns. Claim the ready
  // migration first so the worker sees a runnable state and concurrent Apply
  // requests cannot dispatch it twice.
  const queuedAt = new Date();
  const claimed = await db.table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: 'ready' })
    .update({ state: 'queued', job_id: null, queued_at: queuedAt, started_at: null, completed_at: null, error: null, cancel_requested_at: null, updated_at: knex.fn.now() });
  if (!claimed) {
    throw new Error('Only a job with a clean preflight can run. Preflight it first.');
  }

  let jobId: string;
  try {
    const scheduled = await runner.scheduleJob('migration_apply', {
      tenantId: tenant,
      metadata: { user_id: userId, migrationJobId },
      migrationJobId,
      migrationQueuedAt: queuedAt.toISOString(),
      userId,
    });
    if (!scheduled.jobId) {
      throw new Error('Migration job scheduling completed without returning a job id.');
    }
    jobId = scheduled.jobId;
  } catch (error) {
    // A worker may already have started even when dispatch reports an error.
    // Restore only our still-queued claim, never a worker's newer state.
    await db.table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'queued', queued_at: queuedAt })
      .update({ state: 'ready', job_id: job.job_id ?? null, queued_at: job.queued_at ?? null, updated_at: knex.fn.now() });
    throw error;
  }

  // Link the runner without overwriting applying/completed (or a newer run).
  await db.table('migration_jobs').where({ migration_job_id: migrationJobId, queued_at: queuedAt }).update({
    job_id: jobId,
    updated_at: knex.fn.now(),
  });

  return { jobId };
}

export async function cancelMigrationJob(migrationJobId: string): Promise<void> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  if (!['queued', 'applying'].includes(job.state)) {
    throw new Error(`Job in state ${job.state} cannot be cancelled.`);
  }

  await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
    cancel_requested_at: knex.fn.now(),
    updated_at: knex.fn.now(),
  });
}

/** Full validation diagnostics for a rejected job, kept after upload. */
export async function getMigrationInspectionDiagnostics(
  migrationJobId: string
): Promise<unknown[]> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);
  const row = await db
    .table('migration_reports')
    .where({ migration_job_id: migrationJobId, report_type: 'inspection' })
    .first();
  if (!row) {
    return [];
  }
  const summary = typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary;
  return (summary as { diagnostics?: unknown[] }).diagnostics ?? [];
}

export async function getMigrationPreflightReport(
  migrationJobId: string
): Promise<PreflightResult | null> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getPreflightReport(migrationJobId);
}

export async function getMigrationPreflightRecords(
  migrationJobId: string,
  options: LoadMigrationPreflightRecordsOptions = {}
): Promise<MigrationPreflightRecordsResult> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  return loadMigrationPreflightRecords(knex, tenant, migrationJobId, options);
}

export async function resolveMigrationConflict(
  migrationJobId: string,
  migrationStagedRecordId: string,
  resolution: MigrationConflictResolution | null
): Promise<PreflightResult> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  return saveMigrationConflictResolution(
    knex,
    tenant,
    migrationJobId,
    migrationStagedRecordId,
    resolution
  );
}

export async function setMigrationRecordImporterWinsFields(
  migrationJobId: string,
  migrationStagedRecordId: string,
  importerWinsFields: string[]
): Promise<SetMigrationImporterWinsResult> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  return saveMigrationRecordImporterWinsFields(
    knex,
    tenant,
    migrationJobId,
    migrationStagedRecordId,
    importerWinsFields
  );
}

export async function getMigrationRetainedHistory(migrationJobId: string) {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getRetainedHistory(migrationJobId);
}

export async function getMigrationOutcomeSummary(
  migrationJobId: string
): Promise<MigrationOutcomeSummary[]> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getOutcomeSummary(migrationJobId);
}

export async function getMigrationOutcomeRecords(
  migrationJobId: string,
  options: {
    entityType?: AmpEntityType;
    action?: 'created' | 'skipped' | 'failed';
    limit?: number;
  } = {}
): Promise<MigrationOutcomeRecord[]> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getOutcomeRecords(migrationJobId, options);
}

/**
 * Where this job's skipped records came from, so the results copy only claims
 * "same package" when that is true.
 */
export async function getMigrationSkipProvenance(
  migrationJobId: string
): Promise<MigrationSkipProvenance> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getSkipProvenance(migrationJobId);
}

/** CSV export of the preflight or outcome report for download. */
export async function getMigrationReportCsv(
  migrationJobId: string,
  reportType: 'preflight' | 'outcome'
): Promise<string> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const reports = new MigrationReportService(knex, tenant);

  if (reportType === 'preflight') {
    const report = await reports.getPreflightReport(migrationJobId);
    if (!report) {
      return '';
    }
    return reports.toCsv(
      report.issues.map((issue) => ({
        severity: issue.severity,
        code: issue.code,
        entity_type: issue.entityType ?? '',
        record_count: issue.recordCount ?? '',
        message: issue.message,
      }))
    );
  }

  const records = await reports.getOutcomeRecords(migrationJobId, { limit: 100_000 });
  return reports.toCsv(
    records.map((record) => ({
      entity_type: record.entityType,
      package_record_id: record.packageRecordId,
      source_record_id: record.sourceRecordId,
      attempt: record.attempt,
      action: record.action,
      target_entity_type: record.targetEntityType ?? '',
      target_entity_id: record.targetEntityId ?? '',
      errors: record.errors.join('; '),
      warnings: record.warnings.join('; '),
      created_at: record.createdAt,
    }))
  );
}

export interface MigrationMappingProfile {
  migrationMappingProfileId: string;
  entityType: string;
  sourceSignature: string;
  name: string;
  mapping: Record<string, string>;
  updatedAt: string;
}

/**
 * Saved CSV/source→canonical mapping profiles, scoped to entity type and
 * source signature (the ordered header set) so a repeat import of the same
 * shape needs no re-mapping.
 */
export async function listMigrationMappingProfiles(
  entityType: string,
  sourceSignature?: string
): Promise<MigrationMappingProfile[]> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  let query = db
    .table('migration_mapping_profiles')
    .where({ entity_type: entityType })
    .orderBy('updated_at', 'desc')
    .limit(50);
  if (sourceSignature) {
    query = query.where({ source_signature: sourceSignature });
  }
  const rows = await query;
  return rows.map((row) => ({
    migrationMappingProfileId: row.migration_mapping_profile_id,
    entityType: row.entity_type,
    sourceSignature: row.source_signature,
    name: row.name,
    mapping: typeof row.mapping === 'string' ? JSON.parse(row.mapping) : row.mapping,
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}

export async function saveMigrationMappingProfile(profile: {
  entityType: string;
  sourceSignature: string;
  name: string;
  mapping: Record<string, string>;
}): Promise<void> {
  const { tenant, userId } = await requirePermission('manage');
  if (!profile.name.trim()) {
    throw new Error('A mapping profile needs a name.');
  }
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  await db
    .table('migration_mapping_profiles')
    .insert({
      tenant,
      entity_type: profile.entityType,
      source_signature: profile.sourceSignature,
      name: profile.name.trim(),
      mapping: JSON.stringify(profile.mapping),
      created_by: userId,
    })
    .onConflict(['tenant', 'entity_type', 'source_signature', 'name'])
    // Citus rejects STABLE functions (knex.fn.now() → CURRENT_TIMESTAMP) inside
    // ON CONFLICT DO UPDATE SET on distributed tables — must pass a literal.
    .merge({ mapping: JSON.stringify(profile.mapping), updated_at: new Date().toISOString() });
}

function toSummary(
  job: Record<string, unknown>,
  entities: Array<Record<string, unknown>>
): MigrationJobSummary {
  const entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>> = {};
  for (const entity of entities) {
    if (entity.migration_job_id !== job.migration_job_id) {
      continue;
    }
    entityCounts[entity.entity_type as AmpEntityType] = {
      phase: Number(entity.phase),
      state: String(entity.state),
      plannedCount: Number(entity.planned_count),
      appliedCount: Number(entity.applied_count),
      skippedCount: Number(entity.skipped_count),
      failedCount: Number(entity.failed_count),
    };
  }
  return {
    migrationJobId: String(job.migration_job_id),
    state: job.state as MigrationJobSummary['state'],
    failureCode: isMigrationFailureCode(job.failure_code) ? job.failure_code : null,
    sourceFileName: String(job.source_file_name),
    packageId: (job.package_id as string | null) ?? null,
    sourceSystem: (job.source_system as string | null) ?? null,
    producer: job.producer_name ? `${job.producer_name}@${job.producer_version}` : null,
    createdAt: new Date(job.created_at as string).toISOString(),
    updatedAt: new Date(job.updated_at as string).toISOString(),
    completedAt: job.completed_at ? new Date(job.completed_at as string).toISOString() : null,
    ownerUserId: String(job.owner_user_id),
    entityCounts,
  };
}

/** Persisted validator findings, however the driver hands back the jsonb. */
function parseDiagnostics(raw: unknown): AmpDiagnostic[] {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(value) ? (value as AmpDiagnostic[]) : [];
}

/** A report's jsonb summary, whichever way the driver hands it back. */
function parseReportSummary(raw: unknown): { diagnostics?: unknown; diagnosticCount?: unknown } {
  if (raw == null) return {};
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
