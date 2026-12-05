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

/** Operator-supplied service reference data. Required when new services will be created. */
export interface ServiceMigrationConfiguration {
  /** Tenant service type (service_types.id) that newly created services are filed under. */
  serviceTypeId?: string | null;
  /** Billing method of newly created services. */
  billingMethod?: 'fixed' | 'hourly' | 'usage' | null;
}

/** The price book a catalog price import writes into. */
export interface PriceBookMigrationConfiguration {
  /** The draft `catalog_price_books` row created at upload. */
  priceBookId: string;
  /** Mirrors the price book's effective date (YYYY-MM-DD). */
  effectiveDate: string;
  /** The job currency used for rows whose currency cell is blank. */
  currency?: string | null;
}

export interface MigrationJobConfiguration {
  /** Client that receives orphaned contacts/assets (no resolvable organization). */
  defaultClientId?: string | null;
  tickets?: TicketMigrationConfiguration;
  assets?: AssetMigrationConfiguration;
  products?: ProductMigrationConfiguration;
  services?: ServiceMigrationConfiguration;
  priceBook?: PriceBookMigrationConfiguration;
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
}

export interface PreflightResult {
  state: Extract<MigrationJobState, 'ready' | 'blocked'>;
  issues: PreflightIssue[];
  plan: PreflightEntityPlan[];
  preflightedAt: string;
}

/** How one price row resolves in a dry run (docs/plans/2026-11-18-pricebooks-csv-import.md §4.2). */
export type CatalogPriceOutcome =
  | 'create'
  | 'update'
  | 'unchanged'
  | 'unmatched'
  | 'ambiguous'
  | 'conflict'
  | 'invalid';

export const CATALOG_PRICE_OUTCOMES: readonly CatalogPriceOutcome[] = [
  'create', 'update', 'unchanged', 'unmatched', 'ambiguous', 'conflict', 'invalid',
];

/** One row of the price preview. Item ids never appear here; the UI shows names. */
export interface CatalogPricePlanRow {
  packageRecordId: string;
  /** 1-based data row of the upload. */
  sourceRow: number;
  outcome: CatalogPriceOutcome;
  /** Block code when the row will not be imported (`CATALOG_PRICE_DUPLICATE_ROW`, ...). */
  code: string | null;
  message: string | null;
  itemName: string | null;
  itemKind: 'product' | 'service' | null;
  currency: string | null;
  /** The rate in effect on the price book date; null for a new item or currency. */
  currentRateMinor: number | null;
  newRateMinor: number | null;
  /** Item candidates for an `ambiguous` or `conflict` row, described without ids. */
  candidates: string[];
  warnings: string[];
  /** Resolved existing item (server side only; stripped before it reaches the browser). */
  matchedItemId: string | null;
  /** True when this exact price book row already exists (an idempotent re-run). */
  alreadyApplied: boolean;
  /** Item-only CSV rows still create or match the catalog item without writing a rate. */
  itemAction?: 'create' | 'match';
}

export interface CatalogPricePlan {
  priceBookId: string | null;
  effectiveDate: string | null;
  counts: Record<CatalogPriceOutcome, number>;
  rows: CatalogPricePlanRow[];
  plannedAt: string;
}

/** The outcome of one applied (or blocked) price row, in upload order. */
export interface CatalogPriceReportRow {
  sourceRow: number;
  currency: string | null;
  itemName: string | null;
  itemKind: 'product' | 'service' | null;
  /** `created`, `updated`, `unchanged`, `unchanged (already applied)`, `blocked:<code>`, `failed`, `pending`. */
  result: string;
  oldRateMinor: number | null;
  newRateMinor: number | null;
  message: string | null;
  published: boolean;
  itemAction?: 'create' | 'match';
}

export interface MigrationOutcomeSummary {
  entityType: AmpEntityType;
  created: number;
  skipped: number;
  failed: number;
}

/**
 * Machine-readable prefix of the outcome warning an applier writes when it
 * matched an existing product by SKU; the report service turns it into
 * MigrationOutcomeClaim.matchReason.
 */
// LEVERAGE: friction outcome-structured-reason — migration_record_outcomes has no reason column, so a skip's cause rides as a prefixed free-text warning.
export const SKU_MATCH_WARNING_PREFIX = 'sku_match: ';

/**
 * Machine-readable prefix of the outcome warning the price applier writes; its
 * JSON tail carries the structured price outcome the report reads back.
 */
// LEVERAGE: friction outcome-structured-reason — a second structured payload riding the same prefixed free-text warning.
/** Block/failure code for a price row whose price book row is already in effect. */
export const CATALOG_PRICE_ALREADY_EFFECTIVE = 'CATALOG_PRICE_ALREADY_EFFECTIVE';

export const CATALOG_PRICE_OUTCOME_PREFIX = 'price_outcome: ';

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
export const MIGRATION_PHASE_ORDER: readonly AmpEntityType[] = [
  'organizations',
  'locations',
  'contacts',
  'tickets',
  'ticket_comments',
  'assets',
  // Items first (products and services), then the prices that reference them,
  // then vendor offers, which reference products.
  'products',
  'services',
  'catalog_prices',
  'vendor_products',
];

export function migrationPhaseFor(entityType: AmpEntityType): number {
  return MIGRATION_PHASE_ORDER.indexOf(entityType) + 1;
}

/** AMP packages get their own cap — deliberately not the legacy asset-CSV cap. */
export const MAX_MIGRATION_PACKAGE_BYTES = 250 * 1024 * 1024;
