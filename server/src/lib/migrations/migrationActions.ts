'use server';

import { createTenantKnex, tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { canReadPrices, sourceContainsPrices, visibleConversionNotes } from './migrationPriceAccess';
import { featureFlags } from '@alga-psa/core/server';
import { minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import { AMP_ASSUMED_CURRENCY_EXTENSION_KEY, AMP_PRICE_TEXT_EXTENSION_KEY } from '@alga-psa/migration-spec';
import { unparseCSV } from '../utils/csvParser';
import { PRICE_BOOK_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/priceBookFlag';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '@alga-psa/billing/lib/catalog/marketplaceFlag';
import { catalogImportPolicy, configurationForPriceBookJob } from './priceBookJobIdentity';
import { isOrphanedQueuedJob, ORPHANED_QUEUED_DISPATCH_STALE_MS } from './queuedDispatchGuard';
import { databaseTimestampToken, dispatchMigrationApply } from '@alga-psa/jobs/lib/migrations/applyDispatch';
import { isHeldForTenantImport, isTenantImportActiveError } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { getPriceBook } from '@alga-psa/billing/lib/catalog/priceBooks';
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
import { listSourceConnections } from './sourceConnections';
import { getPuller, listPullers } from '@alga-psa/migration-sources';
import { loadPullOutboundPolicy, manualOutboundAddresses } from '@alga-psa/jobs/lib/migrations/pullDeployment';
import { withReviewGuidance } from '@alga-psa/jobs/lib/migrations/pullReview';
import { livePullRunnerAddresses } from '@alga-psa/jobs/lib/migrations/pullRunners';
import { MigrationPlanner, parseConfiguration } from './MigrationPlanner';
import { MIGRATION_CREATE_RESOURCES } from '@alga-psa/jobs/lib/migrations/applyPermissions';
import { activeMspTechnicians, extractTechnicianIdentity } from '@alga-psa/jobs/lib/migrations/technicianUserMapping';
import { extractCheckoutUserHolderIdentity } from './checkoutUserMapping';
import { spreadsheetFailureFindings } from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { isMigrationFailureCode, isSpreadsheetPreparationFailure } from '@alga-psa/jobs/lib/migrations/migrationFailure';
import { MigrationReportService, exclusionCsvRows } from './MigrationReportService';
import {
  selectionPreview,
  loadMigrationPreflightRecords,
  saveMigrationConflictResolution,
  saveMigrationRecordImporterWinsFields,
  type LoadMigrationPreflightRecordsOptions,
} from './migrationPreflightService';
import {
  EXCLUSION_REPORT_PREFIX,
  isMigrationSourceOrigin,
  isMigrationSourceType,
  isTenantImportJob,
  migrationTargetPolicies,
  type MigrationConflictResolution,
  type MigrationEntityProgress,
  type MigrationJobConfiguration,
  type MigrationJobDetails,
  type MigrationJobSourceFile,
  type MigrationJobSummary,
  type MigrationOutcomeRecord,
  type MigrationOutcomeSummary,
  type MigrationPreflightRecordsResult,
  type MigrationPullCapabilities,
  parsePullOptionsRecord,
  type MigrationPullProgress,
  type MigrationSkipProvenance,
  type MigrationSourceConnectionSummary,
  type MigrationSourceType,
  type PreflightResult,
  type SetMigrationImporterWinsResult,
  type TenantImportStage,
} from './types';
import { tenantImportStages } from './tenantImportStage';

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

/**
 * A CSV import started from the Clients or Contacts screen is a migration job too, but it belongs to the person who
 * started it and may hold records the caller cannot see. No action here works on one, whatever the caller's rights.
 */
async function refuseRecordsImport(tenant: string, migrationJobId: string): Promise<void> {
  const { knex } = await createTenantKnex(tenant);
  const job = await tenantDb(knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  // Nothing about a whole-tenant import is settled record by record.
  if (job?.records_import || (job && isTenantImportJob(job))) throw new Error('Migration job not found');
}

/** A whole-tenant import has its own review, start, resume and confirmation; the steps of a partial import would bypass them. */
function refuseTenantImport(job: Record<string, unknown>): void {
  if (isTenantImportJob(job)) throw new Error('A full tenant import is started and resumed from its own review.');
}

/** Protect price book jobs on every entry point and check domain creation rights before dispatch. */
async function requirePriceBookJobAccess(tenant: string, migrationJobId: string, applying = false): Promise<void> {
  const dbConn = await createTenantKnex(tenant);
  const job = await tenantDb(dbConn.knex, tenant).table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) return;
  if (job.records_import) throw new Error('Migration job not found');
  // The package is a whole tenant's book of business: client-portal users never see one.
  if (isTenantImportJob(job) && (await getCurrentUser())?.user_type !== 'internal') throw new Error('Migration job not found');
  const workspace = migrationTargetPolicies(job);
  if (workspace && !applying) return;
  const db = tenantDb(dbConn.knex, tenant);
  const stagedTypes = new Set<string>((await db.table('migration_staged_records')
    .where({ migration_job_id: migrationJobId }).whereIn('entity_type', ['services', 'catalog_prices', 'products', ...Object.keys(MIGRATION_CREATE_RESOURCES)])
    .distinct('entity_type')).map(row => String(row.entity_type)));
  if (!workspace) await configurationForPriceBookJob(dbConn.knex, tenant, job);
  const { hasCatalogImports, requiresPriceBookAccess } = catalogImportPolicy(job, stagedTypes);
  const checkCatalog = !workspace && hasCatalogImports && (requiresPriceBookAccess || applying);
  const createResources = applying
    ? Object.entries(MIGRATION_CREATE_RESOURCES).filter(([entity]) => stagedTypes.has(entity))
    : [];
  if (!checkCatalog && !createResources.length) return;
  const user = await getCurrentUser();
  if (!user) throw new Error('No authenticated user found');
  for (const [, resource] of createResources) {
    if (!(await hasPermission(user, resource, 'create'))) {
      throw new Error(`AMP_PERMISSION_DENIED:${resource}:create`);
    }
  }
  if (!checkCatalog) return;
  if (requiresPriceBookAccess) {
    if (
      !(await featureFlags.isEnabled(PRICE_BOOK_FEATURE_FLAG, { userId: user.user_id, tenantId: tenant })) &&
      !(await featureFlags.isEnabled(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { userId: user.user_id, tenantId: tenant }))
    ) {
      throw new Error('Price books are not enabled for this account.');
    }
    if (!(await hasPermission(user, 'import_export', 'manage'))) throw new Error('Permission denied: import_export:manage is required for price book imports.');
    if (!(await hasPermission(user, 'billing', 'read'))) throw new Error('Permission denied: billing:read is required for price book imports.');
    if (!applying) return;
    if ((job.price_book_id || stagedTypes.has('catalog_prices')) && !(await hasPermission(user, 'service', 'update'))) {
      throw new Error('Permission denied: service:update is required for price book imports.');
    }
  }
  // Products can be new even when no rates will be written.
  const reports = new MigrationReportService(dbConn.knex, tenant);
  const [plan, preflight] = await Promise.all([
    requiresPriceBookAccess
      ? reports.getCatalogPricePlan(migrationJobId)
      : Promise.resolve(null),
    reports.getPreflightReport(migrationJobId),
  ]);
  const plannedItemCreates = preflight?.plan
    .filter((entity) => entity.entityType === 'products' || entity.entityType === 'services')
    .reduce((total, entity) => total + entity.toCreate, 0);
  const createsItems = (plannedItemCreates === undefined
    ? (stagedTypes.has('services') || stagedTypes.has('products'))
    : plannedItemCreates > 0)
    || (plan?.rows ?? []).some((row) => row.outcome === 'create' && !row.matchedItemId);
  if (createsItems) {
    if (!(await hasPermission(user, 'service', 'create'))) throw new Error('Permission denied: service:create is required for new catalog items.');
  }
}

export async function listMigrationJobs(): Promise<MigrationJobSummary[]> {
  const { tenant } = await requirePermission('read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  // Price book import jobs live in Billing settings → Price books, and records imports in the screen they were
  // started from; neither is listed in this workspace.
  const hasRecordsImports = await knex.schema.hasColumn('migration_jobs', 'records_import');
  const newest = () => {
    const ordinary = db.table('migration_jobs').whereNull('price_book_id');
    if (hasRecordsImports) ordinary.whereNull('records_import');
    return ordinary.orderBy('created_at', 'desc').limit(100);
  };
  let jobs = await newest();
  for (const job of jobs.filter(row => ['queued', 'applying'].includes(row.state) && row.job_id)) {
    await reconcileMigrationRunnerFailure(knex, tenant, job.migration_job_id);
  }
  jobs = await newest();
  const entities = await db
    .table('migration_job_entities')
    .whereIn(
      'migration_job_id',
      jobs.map((job) => job.migration_job_id)
    );

  const stages = await tenantImportStages(knex, tenant, jobs);
  return jobs.map((job) => toSummary(job, entities, stages.get(job.migration_job_id)));
}

/**
 * The operator's saved connections to source systems (FR13), for the list and
 * for **Pull again**. Never a secret: the summary is the non-secret half of a
 * connection and there is no read path to the credential at all.
 *
 * A read action, like `listMigrationJobs`; the four things that *change* a pull
 * go through `/api/migrations/<jobId>/pull` instead, because those have to
 * return a failure code the browser can translate and a production build
 * replaces thrown server error text.
 */
export async function listMigrationSourceConnections(): Promise<MigrationSourceConnectionSummary[]> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  return listSourceConnections(knex, tenant);
}

/**
 * What the Connect tab renders itself from: which sources have a puller, the
 * fields each one asks for, the options it supports, and the addresses this
 * installation's pulls leave from right now (FR34a).
 *
 * The descriptors travel as data rather than being imported, so adding a source
 * changes no browser code (FR1/FR2) and the puller package — which carries an
 * HTTP client — stays out of the bundle.
 */
export async function getMigrationPullCapabilities(): Promise<MigrationPullCapabilities> {
  const { tenant } = await requirePermission('manage');
  const { knex } = await createTenantKnex(tenant);
  const policy = await loadPullOutboundPolicy();
  return {
    sources: listPullers().map((puller) => ({
      sourceType: puller.sourceType as MigrationSourceType,
      fields: puller.fields.map((field) => ({
        name: field.name,
        kind: field.kind,
        labelKey: field.labelKey,
        ...(field.helpKey ? { helpKey: field.helpKey } : {}),
        required: field.required,
        ...(field.choices ? { choices: field.choices.map((choice) => ({ ...choice })) } : {}),
        ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
        ...(field.maxLength === undefined ? {} : { maxLength: field.maxLength }),
        ...(field.requiredUnless ? { requiredUnless: [...field.requiredUnless] } : {}),
      })),
      options: { since: puller.options.since, excludeBoards: puller.options.excludeBoards,
        excludeRecordTypes: puller.options.excludeRecordTypes },
      recordTypes: puller.recordTypes,
      needsOutboundAddresses: puller.needsOutboundAddresses ?? false,
      feeds: puller.feeds.map((feed) => ({ feed: feed.feed, fileName: feed.fileName })),
    })),
    // An administrator's own list replaces the lookup (FR34d); otherwise the
    // runners alive right now are what the tab shows.
    outboundAddresses: manualOutboundAddresses().length > 0
      ? manualOutboundAddresses()
      : await livePullRunnerAddresses(knex).catch(() => []),
    allowPrivateAddresses: policy.allowPrivateAddresses ?? false,
  };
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
  await requirePriceBookJobAccess(tenant, migrationJobId);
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
  const pullOptions = parsePullOptionsRecord(job.pull_options);
  const puller = getPuller(job.source_type);
  const pullProgress = withReviewGuidance(parsePullProgress(job.pull_progress), puller?.feeds ?? []);
  const user = await getCurrentUser();
  const notes = Array.isArray(conversionSummary.diagnostics) ? conversionSummary.diagnostics : [];
  const preview = selectionPreview(pullOptions?.excludeRecordTypes ?? [], pullProgress, await visibleConversionNotes(user, notes));

  // This also protects rows written by earlier preparation workers.
  const spreadsheetFailure = isSpreadsheetPreparationFailure(job);
  const diagnostics = parseDiagnostics(job.failure_diagnostics);

  return {
    ...toSummary(job, entities, (await tenantImportStages(knex, tenant, [job])).get(migrationJobId)),
    sourceType: isMigrationSourceType(job.source_type) ? job.source_type : undefined,
    recordTypes: puller?.recordTypes,
    ...preview,
    conversionNoteCount: Math.max(preview.conversionNotes.length,
      typeof conversionSummary.diagnosticCount === 'number' ? conversionSummary.diagnosticCount : 0),
    failureDiagnostics: spreadsheetFailure ? spreadsheetFailureFindings(job.failure_code, diagnostics) : diagnostics,
    manifest: typeof job.manifest === 'string' ? JSON.parse(job.manifest) : job.manifest,
    configuration: parseConfiguration(job.configuration),
    error: spreadsheetFailure ? null : job.error ?? null,
    preflightedAt: job.preflighted_at ? new Date(job.preflighted_at).toISOString() : null,
    startedAt: job.started_at ? new Date(job.started_at).toISOString() : null,
    sourceConnectionId: (job.source_connection_id as string | null) ?? null,
    pullOptions,
    pullProgress,
    sourceFiles: await migrationJobSourceFiles(db, job, user),
  };
}

function parsePullProgress(raw: unknown): MigrationPullProgress | null {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as MigrationPullProgress;
}

/**
 * The files a pulled job's conversion reads, so the job page can list and offer
 * them (F051). Named from the file store rather than the job row: the row keeps
 * ids, and the store is what survives.
 *
 * One query for the whole list, and only for a job that pulled. This detail is
 * what the job page polls every three seconds while a job runs; a round trip
 * per file — up to sixty-four of them for a pull's parts — would make the poll
 * of an ordinary uploaded job cost sixty-four more queries than it did before
 * pulls existed, for a list that job never shows.
 */
async function migrationJobSourceFiles(
  db: TenantDb,
  job: Record<string, unknown>,
  user: Awaited<ReturnType<typeof getCurrentUser>>,
): Promise<MigrationJobSourceFile[]> {
  if (job.source_origin !== 'pull') return [];
  const raw = typeof job.source_file_ids === 'string' ? JSON.parse(job.source_file_ids) : job.source_file_ids;
  const ids = (Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : [])
    .slice(0, 64);
  if (ids.length === 0) return [];
  const rows = await db.table('external_files')
    .whereIn('file_id', ids)
    .where({ is_deleted: false })
    .select('file_id', 'original_name', 'file_size');
  const sensitive = new Set(rows.filter(row => sourceContainsPrices(job, row.original_name)));
  const visible = sensitive.size && !(await canReadPrices(user))
    ? rows.filter(row => !sensitive.has(row)) : rows;
  const stored = new Map(visible.map((row: { file_id: string; original_name: string; file_size: string | number }) => (
    [row.file_id, row]
  )));
  // In the job row's order — which is feed and part order — and silent about an
  // id the retention sweep has already reclaimed.
  return ids.flatMap((fileId) => {
    const row = stored.get(fileId);
    return row ? [{ fileId, name: String(row.original_name), size: Number(row.file_size) }] : [];
  });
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
  technicianUserIds: string[];
  packageTechnicians: Array<{ key: string; name: string | null }>;
  packageCheckoutUsers: Array<{ key: string; email: string | null; name: string | null }>;
  packageAssetCustomFields: Array<{ assetTypeName: string; fieldName: string; sampleValue: string | null; recordCount: number }>;
  stagedEntityTypes: AmpEntityType[];
}

export async function getMigrationConfigurationOptions(
  migrationJobId: string
): Promise<MigrationConfigurationOptions> {
  const { tenant } = await requirePermission('read');
  await requirePriceBookJobAccess(tenant, migrationJobId);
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
    stagedTechnicians,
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
      .whereRaw(`planned_match_key IS DISTINCT FROM 'identity_mapping'`)
      .select('payload'),
    db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'time_entries' })
      .whereRaw(`planned_match_key IS DISTINCT FROM 'identity_mapping'`)
      .distinct(knex.raw(`payload ->> 'technician_email' AS technician_email`),
        knex.raw(`payload ->> 'technician_external_identifier' AS technician_external_identifier`),
        knex.raw(`payload ->> 'technician_name' AS technician_name`)),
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

  const technicians = new Map<string, { key: string; name: string | null }>();
  for (const row of stagedTechnicians) {
    const { key, name } = extractTechnicianIdentity(row);
    if (key) technicians.set(key, { key, name });
  }

  const checkoutUserMap = new Map<string, { key: string; email: string | null; name: string | null }>();
  for (const row of stagedCheckoutUserRows as Array<{ payload: unknown }>) {
    const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown>;
    const identity = extractCheckoutUserHolderIdentity(payload);
    if (!identity.key || checkoutUserMap.has(identity.key)) continue;
    checkoutUserMap.set(identity.key, {
      key: identity.key,
      email: identity.emailLower,
      name: identity.name,
    });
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
    technicianUserIds: technicians.size ? await activeMspTechnicians(db).pluck('user_id') : [],
    packageTechnicians: [...technicians.values()].sort((a, b) => a.key.localeCompare(b.key)),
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
  await requirePriceBookJobAccess(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  refuseTenantImport(job);
  if (!['needs_configuration', 'blocked', 'ready'].includes(String(job.state))) {
    throw new Error(`Configuration cannot change while the job is ${job.state}.`);
  }

  let nextConfiguration = configuration;
  if (job.price_book_id) {
    const current = await configurationForPriceBookJob(knex, tenant, job);
    if (configuration.priceBook && (
      configuration.priceBook.priceBookId !== job.price_book_id
      || String(configuration.priceBook.effectiveDate).slice(0, 10) !== current.priceBook?.effectiveDate
      || (configuration.priceBook.currency ?? null) !== current.priceBook?.currency
    )) {
      throw new Error('The price book identity cannot be changed for an existing import job.');
    }
    nextConfiguration = { ...configuration, priceBook: current.priceBook };
  } else if (configuration.priceBook) {
    throw new Error('A price book cannot be attached through generic migration configuration. Upload a price book CSV to create its authoritative job identity.');
  }

  if (nextConfiguration.tickets) {
    const errors = await validateTicketBoardConfiguration(knex, tenant, nextConfiguration.tickets);
    if (errors.length) throw new Error(errors.join(' '));
  }

  const updated = await db.table('migration_jobs').where({ migration_job_id: migrationJobId, state: job.state }).update({
    configuration: JSON.stringify(nextConfiguration),
    // Changing configuration invalidates any prior plan.
    state: 'needs_configuration',
    preflighted_at: null,
    reviewed_preview_fingerprint: null,
    reviewed_catalog_snapshot: null,
    reviewed_impact_snapshot: null,
    updated_at: knex.fn.now(),
  });
  if (Number(updated) === 0) throw new Error('The migration job changed while configuration was being saved. Reopen it and try again.');
}

export async function preflightMigrationJob(migrationJobId: string): Promise<PreflightResult> {
  const { tenant } = await requirePermission('manage');
  await requirePriceBookJobAccess(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  refuseTenantImport(job);
  const retryablePriceBookState = Boolean(job.price_book_id) &&
    ['failed', 'cancelled', 'completed_with_errors'].includes(String(job.state));
  if (retryablePriceBookState) {
    const book = await getPriceBook(knex, tenant, String(job.price_book_id));
    const unpublishedRevision = !job.price_book_published_at && (
      book?.status === 'draft' || (book?.status === 'scheduled' && book.effective_date > new Date().toISOString().slice(0, 10))
    );
    if (!unpublishedRevision) {
      throw new Error('Only an unpublished price book import can be resumed.');
    }
    // Recovery keeps the append-only ledger and identity mappings intact. The
    // new preflight rebuilds the plan for this same reserved revision.
    const reset = await db.table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: job.state })
      .update({
        state: 'needs_configuration',
        // A prior attempt's runner id identifies the completed/failed attempt,
        // not the retry. Dispatch reserves a fresh job id after review.
        job_id: null,
        preflighted_at: null,
        cancel_requested_at: null,
        error: null,
        updated_at: knex.fn.now(),
      })
      .returning('updated_at');
    if (reset.length === 0) {
      throw new Error('The saved import changed while recovery was starting. Reopen its report and retry.');
    }
    job.state = 'needs_configuration';
    job.updated_at = reset[0].updated_at;
  }
  // A job left in 'preflighting' by a crashed or killed request would otherwise
  // be un-preflightable forever, so a stale one may be re-run.
  const staleAfterMs = 5 * 60 * 1000;
  const staleInFlight =
    job.state === 'preflighting' && Date.now() - new Date(job.updated_at).getTime() > staleAfterMs;
  if (!['needs_configuration', 'blocked', 'ready', 'failed'].includes(job.state) && !staleInFlight) {
    throw new Error(`Job in state ${job.state} cannot be preflighted.`);
  }

  // Preserve PostgreSQL microseconds: pg's default Date parser truncates
  // updated_at to milliseconds, which is not a safe compare-and-swap token.
  const reservedUpdatedAt = await databaseTimestampToken(knex);
  const reserved = await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId, state: job.state })
    .update({ state: 'preflighting', reviewed_preview_fingerprint: null, reviewed_catalog_snapshot: null, reviewed_impact_snapshot: null, updated_at: reservedUpdatedAt })
    .returning('migration_job_id');
  if (reserved.length === 0) {
    throw new Error('The migration job changed while preflight was starting. Reopen it and try again.');
  }
  try {
    const planner = new MigrationPlanner(knex, tenant);
    return await planner.preflight(migrationJobId, { reservationUpdatedAt: reservedUpdatedAt });
  } catch (error) {
    // The planner resets per-record blocks before it can fail, so any prior
    // plan is no longer trustworthy; send the job back to be preflighted again
    // rather than leaving it spinning in 'preflighting'.
    try {
      await db
        .table('migration_jobs')
        .where({ migration_job_id: migrationJobId, state: 'preflighting', updated_at: reservedUpdatedAt })
        .update({ state: 'needs_configuration', preflighted_at: null, updated_at: knex.fn.now() });
    } catch (revertError) {
      console.error('[migrations] failed to revert job state after preflight failure', revertError);
    }
    throw error;
  }
}

/** Returned rather than thrown: a production build hides the message of a thrown error. */
const TENANT_IMPORT_ACTIVE = { error: 'TENANT_IMPORT_ACTIVE' } as const;

export async function executeMigrationJob(migrationJobId: string, reviewedFingerprint?: string): Promise<{ jobId: string } | typeof TENANT_IMPORT_ACTIVE> {
  const { tenant, userId } = await requirePermission('manage');
  await requirePriceBookJobAccess(tenant, migrationJobId, true);
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  const job = await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .select('migration_jobs.*', knex.raw('now() as db_now'))
    .first();
  if (!job) {
    throw new Error('Migration job not found');
  }
  refuseTenantImport(job);
  // Checked again when the job is queued; here so a refused retry keeps its saved state.
  if (await isHeldForTenantImport(knex, tenant)) return TENANT_IMPORT_ACTIVE;
  const unpublishedBook = job.price_book_id ? await getPriceBook(knex, tenant, String(job.price_book_id)) : null;
  if (job.price_book_id && (
    !reviewedFingerprint || reviewedFingerprint !== job.reviewed_preview_fingerprint ||
    !job.reviewed_catalog_snapshot || !job.reviewed_impact_snapshot
  )) {
    throw new Error('Price book publication requires the fingerprint and snapshots from the latest reviewed preview.');
  }
  if (job.price_book_id && ['failed', 'cancelled', 'completed_with_errors'].includes(String(job.state))) {
    throw new Error('Re-preview this unpublished price book before dispatching its retry.');
  }
  const retryingOrdinaryAmp = !job.price_book_id
    && ['failed', 'cancelled', 'completed_with_errors'].includes(String(job.state));
  const retryingPriceBook = Boolean(job.price_book_id) && (
    !job.price_book_published_at && ['failed', 'cancelled', 'completed_with_errors'].includes(String(job.state))
    && (unpublishedBook?.status === 'draft' || (unpublishedBook?.status === 'scheduled' && unpublishedBook.effective_date > new Date().toISOString().slice(0, 10)))
  );
  // A crash after the queued transition commits but before a runner id is
  // recorded leaves a queued job that nothing will poll. Only a stale,
  // uncancelled reservation may be reclaimed so a fresh in-flight dispatch or a
  // pending cancellation is never clobbered.
  const nowMs = job.db_now ? new Date(job.db_now).getTime() : Date.now();
  const orphanedQueued = isOrphanedQueuedJob(job, nowMs);
  if (job.state !== 'ready' && !retryingPriceBook && !retryingOrdinaryAmp && !orphanedQueued) {
    throw new Error('Only a ready job or a retryable failed job can run. Preflight it first.');
  }
  if (retryingPriceBook || retryingOrdinaryAmp || orphanedQueued) {
    // The ledger and row outcomes are durable. A retry clears only the
    // terminal/orphaned job marker; applied rows are skipped through their
    // identity mappings and the finalizer can safely complete the migration.
    const resetQuery = db.table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: job.state });
    // Failed retries may still carry the previous attempt's runner id; an
    // orphaned queued reservation must still be uncancelled, without a runner
    // id, and strictly older than the staleness threshold in SQL.
    if (orphanedQueued) {
      resetQuery
        .whereNull('job_id')
        .whereNull('cancel_requested_at')
        .whereRaw("queued_at < now() - (? * interval '1 millisecond')", [ORPHANED_QUEUED_DISPATCH_STALE_MS]);
    }
    const resetValues: Record<string, unknown> = {
      state: 'ready',
      job_id: null,
      error: null,
      updated_at: knex.fn.now(),
    };
    if (!orphanedQueued) {
      resetValues.cancel_requested_at = null;
    }
    const reset = await resetQuery.update(resetValues);
    if (Number(reset) === 0) throw new Error('The import state changed while recovery was starting. Check its saved status before retrying.');
  }

  const unresolvedConflict = await db
    .table('migration_staged_records')
    .where({ migration_job_id: migrationJobId, planned_outcome: 'conflict' })
    .first('migration_staged_record_id');
  if (unresolvedConflict) {
    throw new Error('All reconciliation conflicts must be resolved before running the migration.');
  }

  try {
    return await dispatchMigrationApply(knex, tenant, {
      migrationJobId,
      userId,
      ...(job.price_book_id ? { reviewedFingerprint } : {}),
      getRunner: async () => {
        await initializeJobRunner();
        return getJobRunner();
      },
    });
  } catch (error) {
    if (isTenantImportActiveError(error)) return TENANT_IMPORT_ACTIVE;
    throw error;
  }
}

export async function cancelMigrationJob(migrationJobId: string): Promise<void> {
  const { tenant } = await requirePermission('manage');
  await requirePriceBookJobAccess(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).forUpdate().first();
    if (!job) throw new Error('Migration job not found');
    // Publication and cancellation serialize on this row lock. Once the
    // committed marker is present, cancellation must report the committed
    // result regardless of the runner's lagging state value.
    if (job.price_book_published_at || ['completed', 'completed_with_errors'].includes(job.state)) {
      throw new Error('The migration has already committed. Its saved report contains the committed result.');
    }
    if (!['queued', 'applying'].includes(job.state)) {
      throw new Error(`Job in state ${job.state} cannot be cancelled.`);
    }
    await db.table('migration_jobs').where({ migration_job_id: migrationJobId }).update({
      cancel_requested_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });
  });
}

/** Full validation diagnostics for a rejected job, kept after upload. */
export async function getMigrationInspectionDiagnostics(
  migrationJobId: string
): Promise<unknown[]> {
  const { tenant } = await requirePermission('read');
  await requirePriceBookJobAccess(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);
  const row = await db
    .table('migration_reports')
    .where({ migration_job_id: migrationJobId, report_type: 'inspection' })
    .first();
  if (!row) {
    return [];
  }
  const job = await db.table('migration_jobs').where({ migration_job_id: migrationJobId })
    .first('source_type', 'state', 'failure_code', 'records_import');
  if (job && isSpreadsheetPreparationFailure(job)) {
    const summary = parseReportSummary(row.summary);
    return spreadsheetFailureFindings(job.failure_code, parseDiagnostics(summary.diagnostics));
  }
  const summary = typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary;
  return (summary as { diagnostics?: unknown[] }).diagnostics ?? [];
}

export async function getMigrationPreflightReport(
  migrationJobId: string
): Promise<PreflightResult | null> {
  const { tenant } = await requirePermission('read');
  await requirePriceBookJobAccess(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getPreflightReport(migrationJobId);
}

export async function getMigrationPreflightRecords(
  migrationJobId: string,
  options: LoadMigrationPreflightRecordsOptions = {}
): Promise<MigrationPreflightRecordsResult> {
  const { tenant } = await requirePermission('read');
  await refuseRecordsImport(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  return loadMigrationPreflightRecords(knex, tenant, migrationJobId, options);
}

export async function resolveMigrationConflict(
  migrationJobId: string,
  migrationStagedRecordId: string,
  resolution: MigrationConflictResolution | null
): Promise<PreflightResult> {
  const { tenant } = await requirePermission('manage');
  await refuseRecordsImport(tenant, migrationJobId);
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
  await refuseRecordsImport(tenant, migrationJobId);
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
  await refuseRecordsImport(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getRetainedHistory(migrationJobId);
}

export async function getMigrationOutcomeSummary(
  migrationJobId: string
): Promise<MigrationOutcomeSummary[]> {
  const { tenant } = await requirePermission('read');
  await requirePriceBookJobAccess(tenant, migrationJobId);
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
  await requirePriceBookJobAccess(tenant, migrationJobId);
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
  await requirePriceBookJobAccess(tenant, migrationJobId);
  const { knex } = await createTenantKnex(tenant);
  return new MigrationReportService(knex, tenant).getSkipProvenance(migrationJobId);
}

/** CSV export of the preflight or outcome report for download. */
export async function getMigrationReportCsv(
  migrationJobId: string,
  reportType: 'preflight' | 'outcome' | 'prices' | 'exclusions'
): Promise<string> {
  const { tenant } = await requirePermission('read');
  await requirePriceBookJobAccess(tenant, migrationJobId);
  // Deferred prices skip the price book check above, but the file still lists rates.
  if (reportType === 'prices') {
    const user = await getCurrentUser();
    if (!user || !(await hasPermission(user, 'billing', 'read'))) {
      throw new Error('Permission denied: billing:read is required to download prices.');
    }
  }
  const { knex } = await createTenantKnex(tenant);
  const reports = new MigrationReportService(knex, tenant);

  if (reportType === 'prices' || reportType === 'exclusions') {
    const db = tenantDb(knex, tenant);
    const report = await reports.getPreflightReport(migrationJobId);
    if (reportType === 'exclusions') {
      if (!report?.issues.some(issue => issue.code === 'ATTACHMENT_FILES_EXCLUDED')) return '';
      const row = await db.table('migration_reports')
        .where({ migration_job_id: migrationJobId, report_type: 'inspection' }).first('summary');
      const summary = typeof row?.summary === 'string' ? JSON.parse(row.summary) : row?.summary;
      const fields = ['package_record_id', 'entity_package_record_id', 'reason', 'detail'];
      if (!summary?.exclusionPages) return unparseCSV(summary?.exclusions ?? [], fields);
      const header = unparseCSV([], fields);
      const parts = [header];
      for (let page = 0; page < summary.exclusionPages; page++) {
        const chunk = await db.table('migration_reports').where({
          migration_job_id: migrationJobId, report_type: `${EXCLUSION_REPORT_PREFIX}${page}`,
        }).first('summary');
        if (!chunk) throw new Error('Missing attachment exclusion report page.');
        const data = typeof chunk.summary === 'string' ? JSON.parse(chunk.summary) : chunk.summary;
        parts.push(unparseCSV(data.exclusions, fields).slice(header.length));
      }
      return parts.join('');
    }
    if (!report?.issues.some(issue => issue.code === 'CATALOG_PRICES_DEFERRED')) return '';
    const prices = await db.table('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: 'catalog_prices', planned_outcome: 'skipped' })
      .whereNull('planned_match_key')
      .whereRaw("conflict_resolution->>'action' IS DISTINCT FROM ?", ['skip'])
      .orderBy('package_record_id').select('payload');
    return unparseCSV(prices.map(row => {
      const item = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      const extension = JSON.parse(item.extension_json || '{}');
      const currency = item.currency || extension[AMP_ASSUMED_CURRENCY_EXTENSION_KEY];
      const price = item.rate_minor != null && currency
        ? minorUnitsToDecimalText(item.rate_minor, currency) : extension[AMP_PRICE_TEXT_EXTENSION_KEY];
      return { ...item, price, currency };
    }), ['item_kind', 'sku', 'name', 'price', 'currency']);
  }

  if (reportType === 'preflight') {
    const report = await reports.getPreflightReport(migrationJobId);
    if (!report) {
      return '';
    }
    return reports.toCsv([
      ...report.issues.map((issue) => ({
        severity: issue.severity,
        code: issue.code,
        entity_type: issue.entityType ?? '',
        record_count: issue.recordCount ?? '',
        message: issue.message,
      })),
      ...await exclusionCsvRows(report),
    ]);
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
  sourceSignature?: string,
  permission: 'read' | 'manage' = 'read',
): Promise<MigrationMappingProfile[]> {
  const { tenant } = await requirePermission(permission === 'manage' ? 'manage' : 'read');
  const { knex } = await createTenantKnex(tenant);
  const db = tenantDb(knex, tenant);

  let query = db
    .table('migration_mapping_profiles')
    .where({ entity_type: entityType })
    .orderBy('updated_at', 'desc');
  query = sourceSignature ? query.where({ source_signature: sourceSignature }) : query.limit(50);
  const rows = await query;
  return rows.map((row) => ({
    migrationMappingProfileId: row.migration_mapping_profile_id,
    entityType: row.entity_type,
    sourceSignature: row.source_signature,
    name: row.name,
    mapping: readProfileMapping(row.mapping),
    updatedAt: new Date(row.updated_at).toISOString(),
  }));
}

function readProfileMapping(value: unknown): Record<string, string> {
  try {
    const mapping = typeof value === 'string' ? JSON.parse(value) : value;
    return mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? mapping : {};
  } catch {
    // A malformed profile can be skipped while the next matching one is considered.
    return {};
  }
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
  entities: Array<Record<string, unknown>>,
  tenantImport?: TenantImportStage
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
    sourceOrigin: isMigrationSourceOrigin(job.source_origin) ? job.source_origin : 'upload',
    ...(tenantImport ? { tenantImport } : {}),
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
