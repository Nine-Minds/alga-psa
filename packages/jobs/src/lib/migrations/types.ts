import { AMP_ENTITY_TABLES, AMP_ENTITY_REFERENCES, AMP_POLYMORPHIC_REFERENCES, AMP_LIMITS } from '@alga-psa/migration-spec';
import type { MigrationRecordType } from '@alga-psa/migration-connectors/recordTypeSelection';
import type { MigrationFailureCode } from './migrationFailure';
import { type MigrationSourceType } from './sourceTypes';
import type { AmpDiagnostic } from '@alga-psa/migration-sdk';
import type { RecordsExportFormat, RecordsExportOrigin, RecordsExportSubject } from '@alga-psa/shared/lib/recordsExport/definition';
import type { AmpEntityType, AmpManifest } from '@alga-psa/migration-spec';

export const EXCLUSION_REPORT_PREFIX = 'inspection:exclusions:';

/** Lifecycle states of a migration job (mirrors the migration_job_state enum). */
export type MigrationJobState =
  // Three states precede `uploaded` on a job that pulls its own records:
  // authenticating and counting, waiting for the operator to choose what to
  // copy, and copying. An uploaded job never enters them.
  | 'connecting'
  | 'pull_review'
  | 'pulling'
  | 'uploaded'
  | 'converting'
  | 'inspecting'
  /** A whole-tenant package was checked; its admin reads the review and starts the import. */
  | 'transfer_review'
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

/** What a generic spreadsheet's rows may represent. */
export const MIGRATION_SPREADSHEET_ENTITY_TYPES = [
  'organizations', 'locations', 'contacts', 'tickets', 'ticket_comments',
  'assets', 'products', 'vendor_products',
] as const;

/**
 * Where a migration job's records come from, and therefore what prepares them.
 * Defined in `@alga-psa/jobs` because `migration_prepare` branches on it in the
 * Temporal worker; re-exported here so the browser keeps one types barrel.
 */
export {
  MIGRATION_SOURCE_TYPES,
  isMigrationSourceType,
  type MigrationSourceType,
} from './sourceTypes';

/**
 * The source type behind a selection in the upload dialog.
 *
 * The dialog's first option covers two of these at once — "AMP package or
 * generic CSV/XLSX" — because an operator who has a package and an operator who
 * has a spreadsheet both start there. The file's own extension is what separates
 * them: a `.amp` package is already an AMP 2 container and converts nothing,
 * while a spreadsheet has to be converted and needs an entity type. Derived
 * here, in the one place both the dialog and the endpoint's tests read, so the
 * dialog cannot offer `.amp` and then ask the endpoint for a spreadsheet.
 */
export function migrationSourceTypeForSelection(
  selected: MigrationSourceType,
  fileNames: readonly string[],
): MigrationSourceType {
  if (selected !== 'generic') return selected;
  return fileNames.length === 1 && /\.amp$/i.test(fileNames[0]) ? 'amp' : 'generic';
}

// ---------------------------------------------------------------------------
// Pulling from the source system
// ---------------------------------------------------------------------------

/**
 * Where a job's source files came from. `upload` is every job that exists
 * today and the default for a row that does not say.
 */
export type MigrationSourceOrigin = 'upload' | 'pull';

export function isMigrationSourceOrigin(value: unknown): value is MigrationSourceOrigin {
  return value === 'upload' || value === 'pull';
}

/** The pull options as they ran, stored on the job and shown with it (FR12). */
export interface MigrationPullOptionsRecord {
  /** ISO date; tickets created or updated on or after it, with their comments. */
  since: string | null;
  /** Board ids left out, with their tickets' comments. */
  excludeBoards: string[];
  excludeRecordTypes: string[];
}

/** Both origins use this column. Older jobs predate record selection. */
export function parsePullOptionsRecord(raw: unknown): MigrationPullOptionsRecord | null {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    since: typeof value.since === 'string' ? value.since : null,
    excludeBoards: Array.isArray(value.excludeBoards) ? value.excludeBoards.map(String) : [],
    excludeRecordTypes: Array.isArray(value.excludeRecordTypes) ? value.excludeRecordTypes.map(String) : [],
  };
}

export type MigrationPullFeedState = 'excluded' | 'pending' | 'pulling' | 'stored' | 'failed';

export interface MigrationPullFeedStatus {
  projectedRows?: Record<string, number | null>;
  recordType?: string;
  feed: string;
  fileName: string;
  /** What the source holds; null when it cannot say. */
  atSource: number | null;
  /** What the options select; null when it is not knowable before the pull. */
  selected: number | null;
  received: number;
  parts: number;
  state: MigrationPullFeedState;
  /** Why a feed is unreachable or failed, already scrubbed of credentials. */
  message?: string;
}

/** One board the operator may leave out, with its ticket count. */
export interface MigrationPullBoardChoice {
  id: string;
  name: string;
  tickets: number;
}

/** Which of the review step's options can make a selection smaller. */
export type MigrationPullNarrowing = 'since' | 'excludeBoards' | 'excludeRecordTypes';

/** A selection the pipeline cannot convert yet (FR26). */
export interface MigrationPullLimitBreach {
  scope: 'entity' | 'package';
  /** The feed whose selection is too large; absent for the package total. */
  feed?: string;
  selected: number;
  limit: number;
  /**
   * `selected` counts confirmed AMP rows. `atSource` includes potential
   * rows whose selection or projection cannot be counted before copying.
   * Only confirmed breaches block a start. Legacy rows default to selected.
   */
  basis?: 'selected' | 'atSource';
  /**
   * The options that can reduce this number, from the puller's own feed
   * descriptors. Empty means nothing on the review step can: these records
   * always come across in full. Absent on a row an older build wrote.
   */
  narrowedBy?: MigrationPullNarrowing[];
}

/**
 * One part object a pull stored. The job row keeps the series so a resumed
 * attempt never stores a part twice and the hand-off to conversion can name
 * the files; `migration_prepare` assembles them per feed.
 */
export interface MigrationPullStoredPart {
  feed: string;
  /** The file the connector reads once the parts are assembled. */
  fileName: string;
  part: number;
  fileId: string;
  records: number;
  bytes: number;
}

/** Where a pull continues from; the job's copy of the puller's checkpoint. */
export interface MigrationPullCheckpoint {
  completedFeeds: string[];
  feed?: string;
  nextPart?: number;
  position?: string | null;
  records?: number;
  address?: string | null;
}

/**
 * `migration_jobs.pull_progress` — what the job page shows while a pull runs
 * and keeps afterwards as the record of what was copied (FR27).
 */
export interface MigrationPullProgress {
  phase: 'connecting' | 'review' | 'pulling' | 'stored' | 'failed';
  feeds: MigrationPullFeedStatus[];
  /** Choices for `excludeBoards`; absent for a source without boards. */
  boards?: MigrationPullBoardChoice[];
  /** Feeds or tables the login cannot read, by name (FR48). */
  unreadable?: string[];
  /** Addresses the runner's traffic leaves from, as the attempt saw them. */
  addresses?: string[];
  /** The address a refused attempt came from, so it can be allowed (FR34c). */
  failedFromAddress?: string | null;
  /** The conversion limits the selection was compared with. */
  limits?: {
    rowsPerEntity: number;
    rowsPerPackage: number;
    breaches: MigrationPullLimitBreach[];
  };
  /**
   * The failure recorded here is one another attempt could get further with,
   * so the job stays claimable by the retry the runner was asked for (FR24).
   * Never set on a refused credential or an option the source will not take.
   */
  retryable?: boolean;
  /**
   * When the attempt that holds this pull claimed it; cleared the moment the
   * attempt ends. The one-pull-per-tenant guard (NFR5) reads this and not the
   * job's state: a job the operator has started is `pulling` before any
   * attempt exists, so a guard that read the state alone made two pulls
   * started together wait for each other for ever.
   *
   * Live means claimed *and* stamped: `updated_at` is the attempt's heartbeat,
   * so a runner that died holding the claim stops counting as one.
   */
  claimedAt?: string | null;
  /**
   * The attempt that owns this row, and the condition of every write it makes.
   * A claim says a pull is being copied; this says *by which attempt*, so one
   * that stalled past being given up on cannot wake and overwrite a newer
   * attempt's checkpoint and parts with its own.
   */
  attemptId?: string | null;
  /**
   * Where a resumed pull continues from — written in the same update as
   * `storedParts`, always. The two are one fact: a position past part four is
   * only true if the row also names parts one to four, and `pullPartLedger`
   * is what checks that before a resume or a hand-off is allowed.
   */
  checkpoint?: MigrationPullCheckpoint | null;
  /** The part objects stored so far, so a retry never stores one twice. */
  storedParts?: MigrationPullStoredPart[];
  startedAt?: string | null;
  finishedAt?: string | null;
  /** The connection opted into an unverified certificate (FR35). */
  trustServerCertificate?: boolean;
}

/**
 * One connection input, as the dialog renders it. A copy of the puller's own
 * field descriptor, carried to the browser as data: the form has no per-source
 * code, and the browser never loads the puller package (which holds an HTTP
 * client and has no business in a bundle).
 */
export interface MigrationPullFieldDescriptor {
  name: string;
  kind: 'text' | 'secret' | 'host' | 'port' | 'select' | 'toggle';
  labelKey: string;
  helpKey?: string;
  required: boolean;
  choices?: Array<{ value: string; labelKey: string }>;
  defaultValue?: string | number | boolean;
  maxLength?: number;
  requiredUnless?: string[];
}

/** What a source with a puller offers the dialog. */
export interface MigrationPullSourceDescriptor {
  sourceType: MigrationSourceType;
  fields: MigrationPullFieldDescriptor[];
  recordTypes?: readonly MigrationRecordType[];
  options: { since: boolean; excludeBoards: boolean; excludeRecordTypes?: boolean };
  /** True when the operator has to allow the runner's address at the source. */
  needsOutboundAddresses: boolean;
  feeds: Array<{ feed: string; fileName: string }>;
}

/** Everything the Connect tab needs, in one read. */
export interface MigrationPullCapabilities {
  sources: MigrationPullSourceDescriptor[];
  /** Addresses the pull runners alive right now leave from (FR34a). */
  outboundAddresses: string[];
  /** True when this installation permits a private destination (FR33). */
  allowPrivateAddresses: boolean;
}

/** A saved connection as the browser may see it: no secret, ever. */
export interface MigrationSourceConnectionSummary {
  connectionId: string;
  sourceType: MigrationSourceType;
  name: string;
  /** Host, port, database, base URL, account name, encryption mode. */
  summary: Record<string, string | number | boolean>;
  createdBy: string;
  /** The creator's name, for the list; null when that user is gone. */
  createdByName?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** The previous pull's start, which **Pull again** defaults `since` to (FR30). */
  lastPullStartedAt: string | null;
  /** The source-account namespace key the previous job used. */
  sourceAccountKey: string | null;
  /** True while a job using it is connecting or pulling, so Remove is refused. */
  inUse: boolean;
}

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
  /** Optional source asset status label → tenant asset_statuses.slug override. */
  statusMapping?: Record<string, string>;
  /** Optional source supplier name → existing tenant vendor_id override (blank = auto match or create). */
  vendorMapping?: Record<string, string>;
}

/** Operator-supplied checkout holder overrides. Optional when checkouts are staged. */
export interface CheckoutMigrationConfiguration {
  /** Source MSP user email, external identifier, or display name → active tenant MSP user_id. */
  userMapping?: Record<string, string>;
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

/** What an admitted whole-tenant package is bound to. */
export interface TransferScope {
  target: string;
  digest: string;
  packageId: string;
  counts: Record<string, number>;
}
/** One thing a package does not bring, as the exports screen already states it. `names` lists the files it is about. */
export interface TransferGap extends TenantExportExclusion {
  /** `changed`: the records arrive, but cancelled, ended or switched off. */
  category: 'money' | 'changed' | 'files' | 'unknown' | 'records';
  names?: string[];
}
/** A tenant admin's own admission: the target is the session's tenant, and never comes from the package. */
export interface TenantImportScope extends TransferScope {
  admission: 'tenant_admin';
  /** Everything the admin accepted doing without, who accepted it and when. */
  gaps: TransferGap[];
  /** The records here the admin agreed to have replaced. The import writes over no other product, vendor, stock location or supplier offer. */
  replaces?: TenantImportReplacements;
  admittedBy: string;
  admittedAt: string;
}
interface TargetSafetyPolicies {
  deactivateImportedUsers: true;
  requireReauthForConnections: true;
  pauseDispatch: true;
}
/** The installation operator's admission: it created the target tenant. */
export interface OperatorTargetPolicies extends TargetSafetyPolicies {
  // Only an installation-owned migration_jobs row can grant this scope.
  transfer?: TransferScope & {
    admission?: undefined;
    /** What the operator accepted leaving at the source; repeated in the transfer report. */
    notCarried?: string[] };
  createTargetTenant: true;
}
export interface TenantImportTargetPolicies extends TargetSafetyPolicies {
  existingTarget: true;
  transfer: TenantImportScope;
}
export type MigrationTargetPolicies = OperatorTargetPolicies | TenantImportTargetPolicies;

/** Marks a job whose package is a whole tenant, in the column that says what a spreadsheet's rows are. */
export const WHOLE_TENANT_ENTITY = 'workspaces';
export function isTenantImportJob(job: { source_type?: unknown; entity_type?: unknown; created_target?: unknown }): boolean {
  return job.source_type === 'amp' && job.entity_type === WHOLE_TENANT_ENTITY && job.created_target !== true;
}

/** Where a whole-tenant import stands, for the person who has to do something about it or wait. */
export type TenantImportStage =
  | 'checking' | 'review' | 'not_fresh' | 'blocked' | 'failed'
  | 'running' | 'stopped'
  /** Everything is restored; the tenant is held until its admin confirms. */
  | 'confirm'
  | 'partial' | 'complete';

/** Records named to an admin: how many, and the first few by name. */
export interface NamedRecords {
  area: string;
  count: number;
  names: string[];
}

/** Why a package cannot be imported, for a screen to state. */
export interface TenantImportBlocker {
  code: string;
  entity?: string;
}

/** Why one record could not be written, for a screen to state. */
export type TenantImportFailureReason = 'DEPENDENCY' | 'DUPLICATE' | 'MISSING_VALUE' | 'INVALID_VALUE' | 'FILE' | 'OTHER';
export interface TenantImportFailedRecord {
  entity: string;
  /** What a person finds the record by, or its id at the source. */
  name: string;
  reason: TenantImportFailureReason;
  /** The worker's own words, for whoever supports the installation. */
  detail: string;
}
/** What a stopped import could not do. */
export interface TenantImportStop {
  /** Records that are still not written, by type; `records` names the first of them. */
  failed: Record<string, number>;
  records: TenantImportFailedRecord[];
  code: 'RECORDS_FAILED' | 'NOT_RECONCILED' | 'PERMISSION_DENIED' | 'BLOCKED' | 'INTERRUPTED' | 'OTHER' | null;
  /** NOT_RECONCILED: the first record that differs from the package. */
  difference?: { entity: string; name?: string };
  /** BLOCKED: what the check before the first write found. */
  blockers: TenantImportBlocker[];
  /** The worker's own words, unless `code` already says all of it. */
  detail: string | null;
}

/** Report types of a whole-tenant import: its review, what the tenant held when it started, and who confirmed it. */
export const REVIEW_REPORT = 'transfer_review';
export const BASELINE_REPORT = 'transfer_baseline';
export const CONFIRMATION_REPORT = 'activation';

/** A role by its name, and whose it is: the screen has the words for the side. */
export interface ReviewedRole {
  name: string;
  side: 'staff' | 'client_portal';
}

/** Products, vendors, stock locations and marketplace supplier offers of this tenant that the import would change, by both names. */
export interface TenantImportReplacements {
  /**
   * Each becomes the packaged record: all its fields, what was set up for a product, and the costs of an offer. `code` is what
   * two products share. `pricing` marks a product whose own marketplace rules are switched off or whose own offers are unlinked.
   */
  records: Array<{ entity: 'services' | 'suppliers' | 'inventory_locations' | 'marketplace_supplier_offers'; id: string; name: string; packageRecordId: string; incoming: string;
    code?: 'sku' | 'barcode'; value?: string; pricing?: true }>;
  /** Products that stay as they are but give this code up to the packaged product. */
  codes: Array<{ id: string; name: string; code: 'sku' | 'barcode'; value: string; incoming: string }>;
}

/** `transfer_review`: what an admin reads before a whole-tenant import starts. */
export interface TenantImportReview {
  state: 'ready' | 'not_fresh' | 'blocked';
  digest: string;
  packageId: string;
  exportedAt: string | null;
  /** Identifies what was shown; the start of the import names it, so nothing is accepted unseen. */
  fingerprint: string;
  counts: Record<string, number>;
  gaps: TransferGap[];
  blockers: TenantImportBlocker[];
  /** The tenant's own work that stands in the way. */
  found: NamedRecords[];
  people: {
    /** Arrive inactive. */
    arriving: number;
    /** Packaged people who already have an account here; it stays as it is. */
    matched: string[];
    /** Internal users who are active under the same email in another tenant and cannot be activated until they are not. */
    activeElsewhere: string[];
  };
  /** Records that will exist twice under one name. */
  duplicates: NamedRecords[];
  /** Active workflows of this tenant that start from a date a record carries. Absent when there are none. */
  reminders?: string[];
  /** Absent when nothing here is written over. */
  replaces?: TenantImportReplacements;
  /** The list grew after the admin had agreed to it, so the start was withdrawn. */
  replacesChanged?: true;
  /** Roles of this tenant whose permissions become the source's. Reviews stored earlier hold them as text. */
  rolesChanging: Array<ReviewedRole | string>;
}

/** What stock, orders, bills and materials add up to, as restored; the source adds up to the same. Money is in minor units. */
export interface CommerceTotals {
  stock: {
    onHand: string; reserved: string; held: string;
    /** Levels that disagree with the movement history. They are copied, not repaired, so both numbers are the same. */
    levelsOffLedger: { source: number; restored: number };
  };
  money: Record<string, {
    ordered: string; received: string; landedCosts: string;
    /** Vendor bills, without the void ones. */
    billed: string;
    sold: string; soldInvoiced: string; materialsBilled: string; materialsUnbilled: string;
  }>;
}

/** Bucket and prepaid hours, usage totals and discounts, as restored; the source has the same. Hours are in minutes. */
export interface ContractUsageTotals {
  buckets: {
    used: string; overage: string; rolledOver: string;
    /** Periods whose minutes differ from their own time entries. They are copied, not recalculated. */
    periodsOffHistory: number;
  };
  prepaid: {
    /** Without voided blocks. */
    purchased: string;
    /** On blocks that can still be used. */
    remaining: string;
    /** Blocks that fall due after the import. */
    scheduled: number;
  };
  usage: { recorded: string; billed: string };
  discounts: number;
}

/** Templates and presets, as restored. What is incomplete here is so at the source as well. */
export interface ContractTemplateTotals {
  /** By state: published, draft or archived. */
  templates: Record<string, number>;
  presets: number;
  /** Client contracts that still name their template. */
  contracts: number;
  /** Further currencies that lack an amount a contract in them needs. */
  incompleteCurrencies: number;
  /** Default discounts for a line or service that was deleted. */
  brokenDiscounts: number;
}

/** Marketplace pricing rules, as restored. */
export interface MarketplacePricingTotals {
  /** By state: active or archived. */
  policies: Record<string, number>;
  /** `held` wait for a provider that is not connected here; `on` work. The rest was off at the source. */
  assignments: { on: number; held: number };
  quantityLinks: { on: number; held: number };
  /** The offers and subscriptions the held ones name, with their provider. */
  waitsFor: { count: number; names: string[] };
  calculations: number;
  publications: number;
  /** Finalized invoices with the costs and margins they were billed with. */
  invoices: number;
  /** Records that contradicted each other at the source. They are copied, not repaired. */
  disagreements: number;
}

/** `transfer` on a tenant admin's import: what was restored, and everything that was not. */
export interface TenantImportReport {
  sha256: string;
  packageId: string;
  counts: Record<string, number>;
  currencies: Record<string, { total: string; tax: string; paid: string; appliedCredit: string; outstanding: string }>;
  /** Absent when the package has none of these records. */
  commerce?: CommerceTotals;
  /** Absent when the package has none of these records. */
  contractUsage?: ContractUsageTotals;
  /** Absent when the package has neither templates nor presets. */
  contractTemplates?: ContractTemplateTotals;
  /** Absent when the package has none of these records, or this installation has no marketplace. */
  marketplacePricing?: MarketplacePricingTotals;
  /** Something was left out. The import is never called complete. */
  partial: boolean;
  gaps: TransferGap[];
  acceptedBy: string;
  acceptedAt: string;
  adjustments: Partial<Record<string, string[]>>;
  kept: NamedRecords[];
  made: NamedRecords[];
}

/** Optional marketplace wholesale/MSRP spreadsheet payload stored when `marketplace-subscriptions` is enabled. */
export interface MarketplaceSpreadsheetMigrationConfiguration {
  sourceDigest: string;
  fileName?: string | null;
  defaultEffectiveDate: string;
  defaultCurrency?: string | null;
  monetaryDestinations: Array<{
    header: string;
    target: string;
    destinationKind: 'wholesale_cost' | 'suggested_retail_reference' | 'catalog_sell_price';
    currencyCode: string | null;
    writesToCatalogSellPrice: boolean;
    writesToSupplierOfferCost: boolean;
  }>;
  rows: Array<{
    sourceRow: number;
    itemRef: string | null;
    sku: string | null;
    name: string | null;
    vendorName: string | null;
    offerCode: string | null;
    offerName: string | null;
    billingTerm: string | null;
    commitmentTerm: string | null;
    unitOfMeasure: string | null;
    effectiveDate: string | null;
    effectiveDateError: string | null;
    wholesaleCost: string | null;
    wholesaleCostRaw: string | null;
    wholesaleCostError: string | null;
    wholesaleCurrency: string | null;
    wholesaleCurrencyError: string | null;
    suggestedRetail: string | null;
    suggestedRetailRaw: string | null;
    suggestedRetailCurrency: string | null;
    sellPrices: Array<{
      header: string;
      currency: string | null;
      amountText: string;
      error: string | null;
    }>;
  }>;
  defaultCostAuthorityPolicy?: 'provider_api' | 'csv_import' | 'statement' | 'manual' | null;
  rowAuthorityPolicies?: Record<string, 'provider_api' | 'csv_import' | 'statement' | 'manual'>;
  rowProductOverrides?: Record<string, string>;
}

export interface MigrationJobConfiguration {
  /** Client that receives orphaned contacts/assets (no resolvable organization). */
  defaultClientId?: string | null;
  tickets?: TicketMigrationConfiguration;
  assets?: AssetMigrationConfiguration;
  checkouts?: CheckoutMigrationConfiguration;
  technicians?: { userMapping?: Record<string, string> };
  products?: ProductMigrationConfiguration;
  services?: ServiceMigrationConfiguration;
  priceBook?: PriceBookMigrationConfiguration;
  marketplaceSpreadsheet?: MarketplaceSpreadsheetMigrationConfiguration | null;
}

export interface MigrationJobSummary {
  migrationJobId: string;
  state: MigrationJobState;
  /** Why preparation failed, when it did; the browser turns it into copy. */
  failureCode: MigrationFailureCode | null;
  sourceFileName: string;
  packageId: string | null;
  sourceSystem: string | null;
  producer: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  ownerUserId: string;
  entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>>;
  /** `pull` for a job that downloaded its own sources; `upload` otherwise. */
  sourceOrigin: MigrationSourceOrigin;
  /** Set when the package is a whole tenant, uploaded by its admin: the job has its own screen. */
  tenantImport?: TenantImportStage;
}

export interface MigrationEntityProgress {
  phase: number;
  state: string;
  plannedCount: number;
  appliedCount: number;
  skippedCount: number;
  failedCount: number;
}

/**
 * One thing the converter noticed about the source: a row it skipped, a
 * reference it could not resolve, a column it carried as a custom field. The
 * package is valid — these are facts the operator has to read before applying.
 */
export interface MigrationConversionNote {
  code: string;
  message: string;
  severity?: string;
  entityType?: string;
  sourceRow?: number;
  params?: Record<string, string | number>;
}

export interface MigrationJobDetails extends MigrationJobSummary {
  sourceType?: MigrationSourceType;
  recordTypes?: readonly MigrationRecordType[];
  excludedRecordTypes?: Array<{ type: string; atSource: number | null }>;
  /** The converter's notes about this job's source, as persisted (bounded). */
  conversionNotes: MigrationConversionNote[];
  /** Notes before bounding, so a truncated list can say how many it left out. */
  conversionNoteCount: number;
  /** Validator findings behind a refusal, as persisted on the job (bounded). */
  failureDiagnostics: AmpDiagnostic[];
  manifest: AmpManifest | null;
  configuration: MigrationJobConfiguration;
  error: string | null;
  preflightedAt: string | null;
  startedAt: string | null;
  /** The saved connection this job pulls from; null for an upload. */
  sourceConnectionId: string | null;
  /** The options the pull ran with, or null before they were chosen. */
  pullOptions: MigrationPullOptionsRecord | null;
  /** Per-feed counts and state; kept after the pull as its record. */
  pullProgress: MigrationPullProgress | null;
  /** The pulled or uploaded files, listed on the job and downloadable (F051). */
  sourceFiles: MigrationJobSourceFile[];
}

/** One file the job's conversion reads, as the job page lists it. */
export interface MigrationJobSourceFile {
  fileId: string;
  name: string;
  size: number;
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
  matched: number;
  toSkipIdentityMapped: number;
  conflicts: number;
  blocked: number;
  /**
   * Staged rows this engine carries for reference without creating them (the
   * billing entities). Absent on a report written before this existed.
   */
  carriedNotApplied?: number;
}

/** Planned reconciliation outcome persisted per staged record during preflight. */
export type MigrationPlannedOutcome = 'matched' | 'new' | 'skipped' | 'conflict';

/** Field ownership category used when computing reconciliation differences for matched records. */
export type MigrationFieldOwnership = 'rmm_owned' | 'importer_owned' | 'fill_empty';

/** Whether apply keeps the existing target value or applies the incoming staged value. */
export type MigrationFieldResolution = 'keep_existing' | 'apply_incoming';

/** One field-level difference between an existing matched row and a staged incoming record. */
export interface MigrationPlannedFieldDifference {
  field: string;
  existingValue: unknown;
  incomingValue: unknown;
  ownership: MigrationFieldOwnership;
  resolution: MigrationFieldResolution;
}

/** Ordered match keys evaluated by the migration planner's reconciliation engine. */
export type MigrationMatchKey =
  | 'identity_mapping'
  | 'serial'
  | 'mac'
  | 'asset_tag'
  | 'hostname_or_name'
  | 'email'
  | 'name'
  | 'name_and_address'
  | 'sku';

/** One competing target row recorded when a staged record plans as `conflict`. */
export interface MigrationConflictCandidate {
  entityType: string;
  entityId: string;
  displayName?: string;
}

/** Operator conflict resolution persisted on `migration_staged_records.conflict_resolution`. */
export type MigrationConflictResolution =
  | { action: 'match'; targetEntityType: string; targetEntityId: string }
  | { action: 'create_new' }
  | { action: 'skip' };

/** Field difference hydrated with human-readable display values for the preflight preview UI. */
export interface MigrationPreflightFieldDifference extends MigrationPlannedFieldDifference {
  existingDisplayValue: string | null;
  incomingDisplayValue: string | null;
}

/** Conflict candidate hydrated with human-readable disambiguating metadata (never raw UUIDs). */
export interface MigrationPreflightConflictCandidate extends MigrationConflictCandidate {
  displayName: string;
  subtitle?: string | null;
  /** Whether this candidate is an existing tenant row the operator can choose as a match target. */
  selectable: boolean;
}

/** One staged record hydrated for the dry-run preflight preview UI. */
export interface MigrationPreflightRecord {
  migrationStagedRecordId: string;
  entityType: AmpEntityType;
  packageRecordId: string;
  sourceRecordId: string;
  recordLabel: string;
  recordSubtitle: string | null;
  plannedOutcome: MigrationPlannedOutcome;
  plannedMatchKey: MigrationMatchKey | null;
  plannedTargetEntityType: string | null;
  plannedTargetEntityId: string | null;
  targetDisplayName: string | null;
  targetSubtitle: string | null;
  conflictCandidates: MigrationPreflightConflictCandidate[];
  conflictResolution: MigrationConflictResolution | null;
  fieldDifferences: MigrationPreflightFieldDifference[];
  importerWinsFields: string[];
  validationState: string;
  validationErrors: Array<{ code: string; message: string }>;
}

/** Paginated preflight preview records with outcome totals for the UI tabs. */
export interface MigrationPreflightRecordsResult {
  records: MigrationPreflightRecord[];
  totalCount: number;
  /** Outcome totals scoped to the active entityType filter (or job-wide when unfiltered). */
  outcomeCounts: MigrationOutcomeCountTotals;
  /** Job-wide outcome totals across all entity types (used to gate Apply on zero conflicts). */
  jobOutcomeCounts: MigrationOutcomeCountTotals;
  entityTypes: AmpEntityType[];
  hasMore: boolean;
}

/** Result returned after updating per-field importer-wins overrides on a staged record. */
export interface SetMigrationImporterWinsResult {
  migrationStagedRecordId: string;
  importerWinsFields: string[];
  fieldDifferences: MigrationPreflightFieldDifference[];
}

export interface MigrationOutcomeCountTotals {
  matched: number;
  new: number;
  skipped: number;
  conflict: number;
}

/** Job-level reconciliation summary persisted in `migration_jobs.planned_outcome_counts`. */
export interface MigrationPlannedOutcomeCounts extends MigrationOutcomeCountTotals {
  byEntity: Partial<Record<AmpEntityType, MigrationOutcomeCountTotals>>;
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
  excludedRecordTypes?: MigrationJobDetails['excludedRecordTypes'];
  state: Extract<MigrationJobState, 'ready' | 'blocked'>;
  issues: PreflightIssue[];
  plan: PreflightEntityPlan[];
  /** Omitted when the package stages neither tickets nor comments. */
  carried?: PreflightCarriedSummary;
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
  /** Row of the uploaded file, as a spreadsheet counts it: the header row is 1. */
  sourceRow: number;
  outcome: CatalogPriceOutcome;
  /** Block code when the row will not be imported (`CATALOG_PRICE_DUPLICATE_ROW`, ...). */
  code: string | null;
  message: string | null;
  /** The price as typed when it can mean two amounts, so that the browser can say so in the user's language. */
  ambiguousPrice?: string;
  /** The cost as typed when it cannot be used: a new item is then created without a cost. */
  refusedCost?: { text: string; reason: string };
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
 * Machine-readable prefix of the outcome warning appliers wrote when they
 * matched an existing product by SKU, before the warning became a code; the
 * report service turns either spelling into MigrationOutcomeClaim.matchReason.
 */
// LEVERAGE: friction outcome-structured-reason — migration_record_outcomes has no reason column, so a skip's cause rides in its warnings.
export const SKU_MATCH_WARNING_PREFIX = 'sku_match: ';

/**
 * Machine-readable prefix of the outcome warning the price applier writes; its
 * JSON tail carries the structured price outcome the report reads back.
 */
// LEVERAGE: friction outcome-structured-reason — a second structured payload riding the same prefixed free-text warning.
/** Block/failure code for a price row whose price book row is already in effect. */
export const CATALOG_PRICE_ALREADY_EFFECTIVE = 'CATALOG_PRICE_ALREADY_EFFECTIVE';

export const CATALOG_PRICE_OUTCOME_PREFIX = 'price_outcome: ';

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

/** An imported contract whose source cadence has no Alga equivalent. */
export function billingFrequencyDefaultedWarning(frequency: string): string {
  return JSON.stringify({ code: 'CONTRACT_BILLING_FREQUENCY_DEFAULTED', context: { frequency } });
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
      // An audit entry can be about a record of any type, so every other record is there before it.
      if (entity === 'audit_entries' && pending.size > 1) continue;
      const link = AMP_POLYMORPHIC_REFERENCES[entity];
      if (link && !link.optional && link.targetTables.some(target => pending.has(target))) continue;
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
  const raw = typeof job.target_policies === 'string' ? JSON.parse(job.target_policies) : job.target_policies;
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (!['deactivateImportedUsers', 'requireReauthForConnections', 'pauseDispatch'].every(key => value[key] === true)) return undefined;
  // The operator's admission created the tenant; a tenant admin's never does. Neither passes for the other.
  if (job.created_target === true) return value.createTargetTenant === true ? value as unknown as OperatorTargetPolicies : undefined;
  const transfer = value.transfer as Partial<TenantImportScope> | undefined;
  return value.existingTarget === true && transfer?.admission === 'tenant_admin' && transfer.target && transfer.digest && transfer.packageId
    ? value as unknown as TenantImportTargetPolicies : undefined;
}

/** The tenant admin's admission of this job, when that is what let it in. */
export function tenantImportScope(policies: MigrationTargetPolicies | undefined): TenantImportScope | undefined {
  // Narrowed by property: without strictNullChecks (ee/server) `admission` does not discriminate.
  return policies && 'existingTarget' in policies && policies.transfer.admission === 'tenant_admin' ? policies.transfer : undefined;
}

/**
 * Ordinary partial imports report carried billing rows. A full transfer
 * must instead create or reconcile every admitted financial record.
 *
 * A code, like every other outcome message: the server records what happened
 * and the browser chooses the language. Stored as the sentence it used to be,
 * it rendered raw English once per carried record on every translated screen.
 */
export const CARRIED_NOT_APPLIED = 'RECORD_CARRIED_NOT_APPLIED';

/**
 * Older packages remain readable for ordinary partial imports, but they cannot
 * restore a tenant. 2.3 and earlier lack price-book ownership, billing cadence,
 * payment-reversal identity, numbering counters, per-client billing policy and
 * the ad-hoc/interaction work-item kinds, so a transfer from one would publish
 * unowned rates, re-bill settled periods, re-anchor cycles, offer a reversed
 * payment for reversal again and demote billable work. 2.7 is the first format
 * a full transfer may read; it is defined by this change and has not shipped in
 * any earlier release, so its table set is the one named here.
 */
export const FULL_TRANSFER_MINIMUM_MINOR = 7;

/**
 * The per-entity ceiling an export writes under. Export materializes each
 * entity in the job's process, so it keeps its own budget rather than following
 * `AMP_LIMITS.rowsPerEntity`, which is the (larger) limit a package may be
 * *read* at. The estimate and the writer both read this one constant, so the
 * dialog never promises an export the runner would refuse.
 */
export const WORKSPACE_EXPORT_ROWS_PER_ENTITY = 500_000;

/** Record types an export writes to disk page by page. They answer to the limit of the format, not to the one above, and take no memory. */
export const STREAMED_EXPORT_ENTITIES: ReadonlySet<string> = new Set<AmpEntityType>(['audit_entries']);

/** Artifacts expire this long after the export completed; the retention job then deletes the bytes. */
export const TENANT_EXPORT_RETENTION_DAYS = 7;

export const TENANT_EXPORT_JOB_NAME = 'tenant_export';
/**
 * The Enterprise worker runs exports and has no browser, so it asks the application server for the invoice PDFs
 * an export lacks. The server leaves them in storage under this artifact kind; the worker takes and deletes them.
 */
export const TENANT_EXPORT_INVOICE_PDFS_JOB = 'tenant-export-invoice-pdfs';
export const TENANT_EXPORT_INVOICE_PDF_ARTIFACT = 'invoice-pdf';
export interface TenantExportInvoicePdfsJobData {
  tenantId: string;
  userId: string;
  exportJobId: string;
  attempt: number;
  invoiceIds: string[];
  /** The event-bus request the server completes once the batch is done. */
  replyTo: string;
  /** No render starts after this moment; nobody waits for it any more. */
  deadlineAt: string;
}

export type TenantExportState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';
/** The last two hold one list or REST collection instead of the whole tenant. */
export type TenantExportFormat = 'amp' | 'csv' | 'records_csv' | 'records_json';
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
  /** Invoice PDFs made for this export so far; absent until that starts. */
  pdfs?: { done: number; total: number };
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
  /** What those records are called, every one of them. The list of exports leaves this out. */
  names?: string[];
}

/**
 * Why an export failed, as something a screen can state in the admin's own
 * language: a code and its values, never only the server's English sentence.
 * `LIMIT` carries an AMP limit overage, so the failure reads with the same
 * localized copy the dialog uses before the export starts.
 */
export const TENANT_EXPORT_FAILURE_CODES = [
  'LIMIT', 'TOO_LARGE', 'ARTIFACT_TOO_LARGE', 'RUNNER_LOST', 'NO_PROGRESS', 'TENANT_IMPORT_ACTIVE', 'UNKNOWN',
  // Records exports only: they run in the name of the person who started them.
  'REQUESTER_UNAVAILABLE', 'PERMISSION_DENIED', 'SESSION_ENDED', 'UNSUPPORTED',
] as const;
export type TenantExportFailureCode = typeof TENANT_EXPORT_FAILURE_CODES[number];

export interface TenantExportFailure {
  /** The English sentence kept on the row for logs and support. */
  message: string;
  code: TenantExportFailureCode;
  values?: Record<string, string | number>;
}

/** The MCP connection (an OAuth grant), the agent, or the person whose AI chat asked. */
export interface RecordsExportCredential {
  kind: 'mcp_user' | 'mcp_agent' | 'ai_session';
  id: string;
}

/** What a records export was asked for. Written once, by the server, when the export is created. */
export interface RecordsExportRequest {
  params: Record<string, unknown>;
  format: RecordsExportFormat;
  origin: RecordsExportOrigin;
  /** The record the list belongs to, such as the project of its tasks. */
  subject?: RecordsExportSubject;
  /** The key a REST export was started with; the export runs and is downloaded with its access only. */
  apiKeyId?: string;
  /** Set when that key was made for one request: what such a caller keeps from one request to the next. */
  credential?: RecordsExportCredential;
  /** The service principal that holds the key, when it asked on behalf of the requester: both must be permitted. */
  viaPrincipalUserId?: string;
  sessionId?: string;
}

export interface TenantExportJobRecord {
  exportJobId: string;
  /** Which list or REST collection this holds; null for an export of the whole tenant. */
  exportKind: string | null;
  request: RecordsExportRequest | null;
  dismissedAt: string | null;
  requestedBy: string;
  state: TenantExportState;
  formats: TenantExportFormat[];
  includeFiles: boolean;
  profile: TenantExportProfileName;
  jobId: string | null;
  /** Which run of this export owns the row; a lost worker's later writes match nothing. */
  attempt: number;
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

/** An export as the browser sees it: no file-store, runner, session or key identity. */
export type TenantExportJobView = Omit<TenantExportJobRecord, 'artifacts' | 'jobId' | 'attempt' | 'request' | 'dismissedAt'> & {
  artifacts: Array<Omit<TenantExportArtifact, 'fileId'>>;
  /** Where a records export was started. One started over the API is downloaded over the API. */
  origin: RecordsExportOrigin | null;
  /** The record a list belongs to, such as the project of its tasks. */
  subjectName: string | null;
};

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
  /** Finalized invoices and credit notes without a PDF that can be confirmed as the issued one: an export with files makes one for each. */
  invoicePdfsToRender: number;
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

/** manifest.json, README.txt, exclusions.csv and the files.csv index: the
 * entries a CSV bundle writes whatever the tenant holds. */
const CSV_BUNDLE_FIXED_ENTRIES = 4;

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
  /** Only the bytes that travel: a file over `attachmentBytes` is excluded by
   * the writer, so counting it here would refuse an export that in fact fits. */
  fileBytes: number;
  oversizeFileCount: number;
  /** The smaller of the AMP package limit and this installation's per-file storage ceiling. */
  packageBytes: number;
  /** Entities with rows. The CSV bundle writes one archive entry per entity on
   * top of its files, so the ZIP-entry budget is not the file count alone. */
  entityCount?: number;
  largestEntity?: { entity: string; count: number };
  /** The largest of `STREAMED_EXPORT_ENTITIES`; `largestEntity` is the largest of the others. */
  largestStreamedEntity?: { entity: string; count: number };
}): Pick<TenantExportEstimate, 'exceeded' | 'notices' | 'fitsWithFiles' | 'fitsRecordsOnly'> {
  const exceeded: TenantExportLimitOverage[] = [];
  if (input.fileBytes > input.packageBytes) {
    exceeded.push({ limit: 'packageBytes', value: input.packageBytes, actual: input.fileBytes });
  }
  const zipEntries = input.fileCount + (input.entityCount ?? 0) + (input.entityCount ? CSV_BUNDLE_FIXED_ENTRIES : 0);
  if (zipEntries > AMP_LIMITS.zipEntries) {
    exceeded.push({ limit: 'zipEntries', value: AMP_LIMITS.zipEntries, actual: zipEntries });
  }
  // The writer's own per-entity budget, not the larger limit a package may be
  // read at: the dialog has to refuse what the runner would refuse.
  if (input.largestEntity && input.largestEntity.count > WORKSPACE_EXPORT_ROWS_PER_ENTITY) {
    exceeded.push({
      limit: 'rowsPerEntity',
      value: WORKSPACE_EXPORT_ROWS_PER_ENTITY,
      actual: input.largestEntity.count,
      entity: input.largestEntity.entity,
    });
  }
  if (input.largestStreamedEntity && input.largestStreamedEntity.count > AMP_LIMITS.rowsPerEntity) {
    exceeded.push({
      limit: 'rowsPerEntity',
      value: AMP_LIMITS.rowsPerEntity,
      actual: input.largestStreamedEntity.count,
      entity: input.largestStreamedEntity.entity,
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
  exports: TenantExportJobView[];
  /** The queued or running export of the whole tenant, if any: while one exists no second may start. */
  active: TenantExportJobView | null;
  /** Display names of the users who started or downloaded these exports, by id. */
  userNames: Record<string, string>;
  canManage: boolean;
  /** Who is looking: a list or REST export is offered only to the person who started it. */
  viewerId: string;
}

export interface TenantExportDetails {
  export: TenantExportJobView;
  downloads: TenantExportDownload[];
  userNames: Record<string, string>;
  canManage: boolean;
  viewerId: string;
}
