import { AMP_ENTITY_TABLES, AMP_ENTITY_REFERENCES, AMP_POLYMORPHIC_REFERENCES, AMP_LIMITS } from '@alga-psa/migration-spec';
import type { AmpDiagnostic } from '@alga-psa/migration-sdk';
import type { AmpEntityType, AmpManifest } from '@alga-psa/migration-spec';

/** Lifecycle states of a migration job (mirrors the migration_job_state enum). */
export type MigrationJobState =
  | 'uploaded'
  | 'inspecting'
  | 'needs_configuration'
  | 'rejected'
  | 'preflighting'
  | 'ready'
  | 'blocked'
  | 'queued'
  | 'applying'
  | 'completed'
  | 'completed_with_errors'
  | 'failed'
  | 'cancelled';

/** Operator-supplied ticket reference data. Required when tickets are staged. */
export interface TicketMigrationConfiguration {
  boardId: string;
  defaultStatusId?: string | null;
  defaultPriorityId?: string | null;
  defaultCategoryId?: string | null;
  defaultSubcategoryId?: string | null;
  /** Optional category mapping; unmapped source names remain in ticket attributes. */
  categoryMapping?: Record<string, { categoryId?: string | null; subcategoryId?: string | null }>;
  /** Source status_name → tenant status_id. Every staged status name must map. */
  statusMapping: Record<string, string>;
  /** Source priority_name → tenant priority_id. Every staged priority name must map. */
  priorityMapping: Record<string, string>;
  /** Client used when a ticket's organization cannot be resolved. */
  defaultRequesterClientId: string;
  /** Absent means tickets arrive unassigned. */
  defaultAssigneeId?: string | null;
}

/** Operator-supplied asset reference data. Required when assets are staged. */
export interface AssetMigrationConfiguration {
  /** Source asset_type_name → tenant asset type slug. Every staged name must map. */
  assetTypeMapping: Record<string, string>;
  /** Target custom asset-type slug → source custom field name → target field key. */
  customFieldMapping?: Record<string, Record<string, string>>;
}

/** Operator-supplied product reference data. Required when products are staged. */
export interface ProductMigrationConfiguration {
  /** Tenant service type (service_types.id) that newly created products are filed under. */
  serviceTypeId?: string | null;
}

export interface MigrationTargetPolicies {
  createTargetTenant: true;
  deactivateImportedUsers: true;
  requireReauthForConnections: true;
  pauseDispatch: true;
}
export interface MigrationJobConfiguration {
  /** Client that receives orphaned contacts/assets (no resolvable organization). */
  defaultClientId?: string | null;
  tickets?: TicketMigrationConfiguration;
  assets?: AssetMigrationConfiguration;
  products?: ProductMigrationConfiguration;
}

export interface MigrationJobSummary {
  migrationJobId: string;
  state: MigrationJobState;
  sourceFileName: string;
  packageId: string | null;
  sourceSystem: string | null;
  producer: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  ownerUserId: string;
  entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>>;
}

export interface MigrationEntityProgress {
  phase: number;
  state: string;
  plannedCount: number;
  appliedCount: number;
  skippedCount: number;
  failedCount: number;
}

export interface MigrationJobDetails extends MigrationJobSummary {
  manifest: AmpManifest | null;
  configuration: MigrationJobConfiguration;
  error: string | null;
  preflightedAt: string | null;
  startedAt: string | null;
}

/** One blocking or advisory issue surfaced by preflight. */
export interface PreflightIssue {
  severity: 'blocking' | 'warning';
  code: string;
  message: string;
  entityType?: AmpEntityType;
  /** Number of staged records affected, when the issue is record-shaped. */
  recordCount?: number;
  /** Sample package_record_ids for drill-down (bounded). */
  sampleRecordIds?: string[];
}

export interface PreflightEntityPlan {
  entityType: AmpEntityType;
  stagedCount: number;
  toCreate: number;
  toSkipIdentityMapped: number;
  blocked: number;
  /**
   * Staged rows this engine carries for reference without creating them (the
   * billing entities). Absent on a report written before this existed.
   */
  carriedNotApplied?: number;
}

/**
 * What the package carries over besides the records themselves, counted before
 * anything is applied. These are source-package counts, not retention claims.
 * The results service separately measures retained values in destination rows.
 * Absent on a report written before this existed.
 */
export interface PreflightCarriedSummary {
  /** Tickets carrying a source opening time. */
  ticketsWithCreatedAt: number;
  /** Tickets carrying a source closure time. */
  ticketsWithClosedAt: number;
  /** Staged tickets carrying the source system's own ticket number. */
  ticketsWithSourceNumber: number;
  /** Comments carrying a source timestamp. */
  commentsWithCreatedAt: number;
  /** Staged comments whose author can be shown (matched contact or source name). */
  commentsWithResolvableAuthor: number;
}

export interface PreflightResult {
  state: Extract<MigrationJobState, 'ready' | 'blocked'>;
  issues: PreflightIssue[];
  plan: PreflightEntityPlan[];
  /** Omitted when the package stages neither tickets nor comments. */
  carried?: PreflightCarriedSummary;
  preflightedAt: string;
}

export interface MigrationOutcomeSummary {
  entityType: AmpEntityType;
  created: number;
  skipped: number;
  failed: number;
}

/**
 * Machine-readable prefix of the outcome warning appliers wrote when they
 * matched an existing product by SKU, before the warning became a code; the
 * report service turns either spelling into MigrationOutcomeClaim.matchReason.
 */
// LEVERAGE: friction outcome-structured-reason — migration_record_outcomes has no reason column, so a skip's cause rides in its warnings.
export const SKU_MATCH_WARNING_PREFIX = 'sku_match: ';

/**
 * The SKU match now rides as a code with its own context, like every other
 * outcome message: the server records what happened and the browser chooses
 * the language, rather than storing an English sentence that renders raw on a
 * translated screen.
 */
export const SKU_MATCH_WARNING_CODE = 'PRODUCT_SKU_MATCHED';

export function skuMatchWarning(productName: string, sku: string): string {
  return JSON.stringify({ code: SKU_MATCH_WARNING_CODE, context: { productName, sku } });
}

/** True for both the code form and the warnings written before it. */
export function isSkuMatchWarning(warning: string): boolean {
  if (warning.startsWith(SKU_MATCH_WARNING_PREFIX)) return true;
  if (!warning.startsWith('{')) return false;
  try {
    return (JSON.parse(warning) as { code?: unknown }).code === SKU_MATCH_WARNING_CODE;
  } catch {
    return false;
  }
}

/** The prior migration whose identity mapping claimed a skipped record. */
export interface MigrationOutcomeClaim {
  migrationJobId: string;
  sourceFileName: string | null;
  /** True when the claim's package matches the reporting job's package. */
  samePackage: boolean;
  /** Why the record was skipped when it was matched rather than identity-mapped; null for identity re-runs. */
  matchReason: 'sku_match' | null;
}

export interface MigrationOutcomeRecord {
  stagedRecordId: string;
  entityType: AmpEntityType;
  packageRecordId: string;
  sourceRecordId: string;
  attempt: number;
  action: 'created' | 'skipped' | 'failed';
  targetEntityType: string | null;
  targetEntityId: string | null;
  errors: string[];
  /**
   * What the record lost on the way in, when it still applied: a source date
   * the model refused, a source ticket number another ticket already claims.
   * Never a failure — the record is in the tenant.
   */
  warnings: string[];
  createdAt: string;
  /** Set for a skip that matched an identity mapping; null otherwise. */
  claimedBy: MigrationOutcomeClaim | null;
}

export interface MigrationSkipProvenanceEntry {
  migrationJobId: string | null;
  sourceFileName: string | null;
  skippedCount: number;
  samePackage: boolean;
}

/**
 * Where the skipped records of one job came from. Lets the results copy make
 * the "same package" claim only when the claiming mappings actually came from
 * this package.
 */
export interface MigrationSkipProvenance {
  /** True when every skip was claimed by this job or an identical package. */
  allSamePackage: boolean;
  skippedCount: number;
  entries: MigrationSkipProvenanceEntry[];
}

export interface MigrationUploadResult {
  migrationJobId: string;
  state: MigrationJobState;
  diagnostics: AmpDiagnostic[];
  rowCounts: Partial<Record<string, number>>;
}

/** Entity application order (dependency order). */
/** Dependency order comes from the interchange graph, not a second hand-maintained roster. */
function orderedEntities(): AmpEntityType[] {
  const ordered: AmpEntityType[] = [], pending = new Set<AmpEntityType>(AMP_ENTITY_TABLES);
  while (pending.size) {
    let progressed = false;
    for (const entity of pending) {
      if (AMP_POLYMORPHIC_REFERENCES[entity]?.targetTables.some(target => pending.has(target))) continue;
      if (AMP_ENTITY_REFERENCES[entity].some(edge => !edge.deferred && edge.targetTable !== entity && pending.has(edge.targetTable))) continue;
      ordered.push(entity); pending.delete(entity); progressed = true;
    }
    if (!progressed) throw new Error('AMP dependency graph has a cycle');
  }
  return ordered;
}
export const MIGRATION_PHASE_ORDER: readonly AmpEntityType[] = orderedEntities();

export function migrationPhaseFor(entityType: AmpEntityType): number {
  return MIGRATION_PHASE_ORDER.indexOf(entityType) + 1;
}

/**
 * The outcome warning on a record whose entity AMP carries but the import
 * engine does not create: the billing domain added in AMP 2.2 travels in a
 * package so an export is complete, and is reported rather than applied.
 *
 * A code, like every other outcome message: the server records what happened
 * and the browser chooses the language. Stored as the sentence it used to be,
 * it rendered raw English once per carried record on every translated screen.
 */
export const CARRIED_NOT_APPLIED = 'RECORD_CARRIED_NOT_APPLIED';

/** AMP packages get their own cap — deliberately not the legacy asset-CSV cap. */
export const MAX_MIGRATION_PACKAGE_BYTES = AMP_LIMITS.packageBytes;

export function parseConfiguration(raw: unknown): MigrationJobConfiguration {
  if (raw === null || raw === undefined) {
    return {};
  }
  if (typeof raw === 'string') {
    return JSON.parse(raw) as MigrationJobConfiguration;
  }
  return raw as MigrationJobConfiguration;
}

/** Only engine-owned job columns can authorize a full workspace target. Editable configuration
 * never grants this policy, even if a caller sends a similarly named configuration property. */
export function migrationTargetPolicies(job: { created_target?: unknown; target_policies?: unknown }): MigrationTargetPolicies | undefined {
  if (job.created_target !== true) return undefined;
  const raw = typeof job.target_policies === 'string' ? JSON.parse(job.target_policies) : job.target_policies;
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (!['createTargetTenant', 'deactivateImportedUsers', 'requireReauthForConnections', 'pauseDispatch'].every(key => value[key] === true)) return undefined;
  return value as unknown as MigrationTargetPolicies;
}

/** Artifacts expire this long after the export completed; the retention job then deletes the bytes. */
export const TENANT_EXPORT_RETENTION_DAYS = 7;

export const TENANT_EXPORT_JOB_NAME = 'tenant_export';

export type TenantExportState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';
export type TenantExportFormat = 'amp' | 'csv';
export type TenantExportProfileName = 'tenant_owner';

/** A stored artifact: the file-store id of the bytes, with the digest the download is checked against. */
export interface TenantExportArtifact {
  kind: TenantExportFormat;
  fileId: string;
  fileName: string;
  size: number;
  sha256: string;
}

/** What the runner has read so far; the exports view polls this while a job is active. */
export interface TenantExportProgress {
  entity: string | null;
  entitiesDone: number;
  entitiesTotal: number;
  rows: number;
  files: number;
}

/**
 * One statement about what an export left out. `detail` is the English prose
 * the package itself carries; `code` and its values are what the screens
 * translate, so an exclusion reads in the admin's own language.
 */
export interface TenantExportExclusion {
  reason: string;
  detail: string;
  code?: string;
  /** AMP entity the statement is about, for the localized sentence. */
  entity?: string;
  /** Records, documents or fields the statement counts. */
  count?: number;
  /** Field names the statement lists. */
  fields?: string;
  /** How many exclusion rows in the package say exactly the same thing. */
  occurrences?: number;
}

/**
 * Why an export failed, as something a screen can state in the admin's own
 * language: a code and its values, never only the server's English sentence.
 * `LIMIT` carries an AMP limit overage, so the failure reads with the same
 * localized copy the dialog uses before the export starts.
 */
export type TenantExportFailureCode = 'LIMIT' | 'ARTIFACT_TOO_LARGE' | 'RUNNER_LOST' | 'NO_PROGRESS' | 'UNKNOWN';

export interface TenantExportFailure {
  /** The English sentence kept on the row for logs and support. */
  message: string;
  code: TenantExportFailureCode;
  values?: Record<string, string | number>;
}

export interface TenantExportJobRecord {
  exportJobId: string;
  requestedBy: string;
  state: TenantExportState;
  formats: TenantExportFormat[];
  includeFiles: boolean;
  profile: TenantExportProfileName;
  jobId: string | null;
  packageId: string | null;
  progress: TenantExportProgress | null;
  rowCounts: Record<string, number>;
  exclusions: TenantExportExclusion[];
  artifacts: TenantExportArtifact[];
  error: string | null;
  errorCode: TenantExportFailureCode | null;
  errorValues: Record<string, string | number> | null;
  queuedAt: string | null;
  startedAt: string | null;
  cancelRequestedAt: string | null;
  completedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The only legal state moves. Every repository mutation derives its `WHERE
 * state IN (...)` from this map, so an illegal move (completed → running,
 * expired → completed) updates no row rather than rewriting history.
 */
export const TENANT_EXPORT_TRANSITIONS: Readonly<Record<TenantExportState, readonly TenantExportState[]>> = Object.freeze({
  queued: ['running', 'cancelled', 'failed'],
  running: ['completed', 'failed', 'cancelled'],
  completed: ['expired'],
  failed: [],
  cancelled: [],
  expired: [],
});

export function canTransitionTenantExport(from: TenantExportState, to: TenantExportState): boolean {
  return (TENANT_EXPORT_TRANSITIONS[from] ?? []).includes(to);
}

/** States an export may legally move into `to` from. */
export function tenantExportStatesInto(to: TenantExportState): TenantExportState[] {
  return (Object.keys(TENANT_EXPORT_TRANSITIONS) as TenantExportState[]).filter(from =>
    canTransitionTenantExport(from, to)
  );
}

/** One AMP limit an export would exceed, as the dialog reports it before starting. */
export interface TenantExportLimitOverage {
  limit: 'packageBytes' | 'attachmentBytes' | 'zipEntries' | 'rowsPerEntity' | 'rowsPerPackage';
  /** The limit itself. */
  value: number;
  /** What this tenant has: bytes, rows, files, or the number of over-limit files. */
  actual: number;
  entity?: string;
}

export interface TenantExportEstimate {
  entities: Array<{ entity: string; count: number }>;
  totalRows: number;
  fileCount: number;
  fileBytes: number;
  /** Limits that would stop the export from being written as asked. */
  exceeded: TenantExportLimitOverage[];
  /**
   * Limits the export routes around by itself: an oversize attachment becomes
   * one exclusion and the rest of the export proceeds. Worth saying, never a
   * reason to export less than was asked for.
   */
  notices: TenantExportLimitOverage[];
  fitsWithFiles: boolean;
  /** True when every overage is about file bytes, so a records-only export fits. */
  fitsRecordsOnly: boolean;
}

/** Overages that a records-only export no longer has: the file side of the package. */
const FILE_LIMITS: ReadonlySet<TenantExportLimitOverage['limit']> = new Set(['packageBytes', 'zipEntries']);

/**
 * Which limits an export would hit, split into what stops it and what it
 * handles by itself. A single attachment over `attachmentBytes` is the latter:
 * `workspaceFiles` excludes that one file, declares it, and carries on — so it
 * must never make the dialog offer a records-only export of the whole business
 * in place of what the admin asked for.
 */
export function summarizeTenantExportLimits(input: {
  totalRows: number;
  fileCount: number;
  fileBytes: number;
  oversizeFileCount: number;
  /** The smaller of the AMP package limit and this installation's per-file storage ceiling. */
  packageBytes: number;
  largestEntity?: { entity: string; count: number };
}): Pick<TenantExportEstimate, 'exceeded' | 'notices' | 'fitsWithFiles' | 'fitsRecordsOnly'> {
  const exceeded: TenantExportLimitOverage[] = [];
  if (input.fileBytes > input.packageBytes) {
    exceeded.push({ limit: 'packageBytes', value: input.packageBytes, actual: input.fileBytes });
  }
  if (input.fileCount > AMP_LIMITS.zipEntries) {
    exceeded.push({ limit: 'zipEntries', value: AMP_LIMITS.zipEntries, actual: input.fileCount });
  }
  if (input.largestEntity && input.largestEntity.count > AMP_LIMITS.rowsPerEntity) {
    exceeded.push({
      limit: 'rowsPerEntity',
      value: AMP_LIMITS.rowsPerEntity,
      actual: input.largestEntity.count,
      entity: input.largestEntity.entity,
    });
  }
  if (input.totalRows > AMP_LIMITS.rowsPerPackage) {
    exceeded.push({ limit: 'rowsPerPackage', value: AMP_LIMITS.rowsPerPackage, actual: input.totalRows });
  }
  const notices: TenantExportLimitOverage[] =
    input.oversizeFileCount > 0
      ? [{ limit: 'attachmentBytes', value: AMP_LIMITS.attachmentBytes, actual: input.oversizeFileCount }]
      : [];
  return {
    exceeded,
    notices,
    fitsWithFiles: exceeded.length === 0,
    // Only the file side of a package goes away when files do; a row-count
    // problem is the same either way.
    fitsRecordsOnly: exceeded.every(item => FILE_LIMITS.has(item.limit)),
  };
}

export interface TenantExportDownload {
  downloadId: string;
  artifactKind: string;
  userId: string;
  downloadedAt: string;
}

export interface TenantExportList {
  exports: TenantExportJobRecord[];
  /** The queued or running export, if any: while one exists no second may start. */
  active: TenantExportJobRecord | null;
  /** Display names of the users who started or downloaded these exports, by id. */
  userNames: Record<string, string>;
  canManage: boolean;
}

export interface TenantExportDetails {
  export: TenantExportJobRecord;
  downloads: TenantExportDownload[];
  userNames: Record<string, string>;
  canManage: boolean;
}
