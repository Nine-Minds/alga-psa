import { mainStreamCommentRefSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import logger from '@alga-psa/core/logger';
import { recurringSchedule, supportedPeriod, tenantBillingDefaultFields, tenantBillingDefaultReferences } from './workspaceBillingSupport';
import { CUSTOM_FIELD_DOCUMENTS, declareUncarriedData } from './workspaceTableCoverage';
import { notCarriedId, statedId } from './transferBlockers';
import { LOOKED_UP_TARGETS, NAMED_IN_TEXTS, composedTexts, jsonReferenceDocuments, mapJsonReferences, packagedText } from './workspaceJsonReferences';
import { RecordTypes, lookedUpColumns } from './lookedUpLinks';
import { ownRows } from './ownRows';
import { exportWorkflowTagSelections } from '@alga-psa/workflows/persistence';
import { creditProvenance } from './workspaceCredit';
import { MARKETPLACE_SOURCE_COLUMNS, MarketplaceRecords } from './marketplaceRecords';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { templateAmountSlotKey } from '@alga-psa/shared/billingClients/templateAmounts';
import { readPricing } from './workspacePricing';
import { packagedTenantSettings } from './workspaceSettings';
import { DOCUMENT_TARGET_TYPES, NATIVE_FOLDER_RULE_KIND_PREFIX, TAG_REFERRER_TYPES, TAG_TARGET_TYPES, TENANT_OWNER_DOCUMENT_TARGET_TYPES, UNCARRIED_DOCUMENT_OWNERS, UNCARRIED_TAG_REFERRERS } from './apply/documentTargetTypes';
export {
  DOCUMENT_TARGET_TYPES,
  NATIVE_FOLDER_RULE_KIND_PREFIX,
  nativeFolderRuleKind,
  folderRuleEntityType,
} from './apply/documentTargetTypes';
import { REVERSAL_REFERENCE_PREFIX } from '@alga-psa/billing/lib/payments/paymentSources';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_211_COLUMNS, AMP_211_TABLES, AMP_212_COLUMNS, AMP_212_TABLES, AMP_28_COLUMNS, AMP_28_TABLES, AMP_29_COLUMNS, AMP_29_TABLES, AMP_BILLING_TABLES, AMP_ENTITY_TABLES, AMP_ENTITY_REFERENCES, AMP_LIMITS, AMP_OPTIONAL_DOMAIN_TABLES, AMP_SOURCE_REFERENCES, AMP_TENANT_OWNER_TABLES, AMP_WORKSPACE_TABLES, ampContentFields, workspaceFields, type AmpEntityType, type AmpLimits, type AmpPackageRows, type WorkspaceField } from '@alga-psa/migration-spec';
// Export materializes each entity on the web process, so it writes under its
// own per-entity budget rather than the (larger) limit a package may be read
// at. Shared with the estimate, which has to refuse what the runner refuses.
import { STREAMED_EXPORT_ENTITIES, WORKSPACE_EXPORT_ROWS_PER_ENTITY } from './types';
import { productArtifactFileIds } from '@alga-psa/storage/productArtifacts';
import { DOCUMENT_AUDIENCE_ENTITIES, packagedAudience } from './apply/documentAudience';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { LAYOUT_CHOICES, builtInLayoutCodes } from './layoutChoices';
import { contentFieldTravels, jsonDepth } from './contentLimits';
import { packageQuoteSnapshots, unpackagedSnapshotReferences } from './quoteSnapshot';

export { contentFieldTravels };

export const workspaceId = (entity: string, id: unknown): string => {
  const prefix: Record<string, string> = { organizations: 'org-', contacts: 'contact-', locations: 'loc-', tickets: 'ticket-', ticket_comments: 'comment-', assets: 'asset-' };
  return `${prefix[entity] ?? `${entity}:`}${id}`;
};

/** Add one row in place. A snapshot can carry hundreds of thousands; copying the list for each is quadratic. */
export function appendRow<T extends keyof AmpPackageRows>(
  rows: AmpPackageRows,
  table: T,
  row: NonNullable<AmpPackageRows[T]>[number]
): void {
  ((rows as Record<string, unknown[]>)[table as string] ??= []).push(row);
}

export type WorkspaceExportProfileName = 'co_managed' | 'tenant_owner';

/**
 * What a workspace export is allowed to carry. The co-managed customer-admin
 * export and a tenant exporting its own data read the same catalog; only the
 * admission boundary differs, so the boundary's exclusions live here rather
 * than hard-coded in the extractors.
 */
export interface WorkspaceExportProfile {
  name: WorkspaceExportProfileName;
  /** Carry private, draft and unclassified documents and their bytes: a tenant owns all of its own. */
  includeRestrictedDocuments: boolean;
  /** Carry a folder rule whose target is not a classified AMP entity instead of dropping it. */
  includeUnclassifiedFolderRules: boolean;
  /** Filter time records through the authoritative per-entry billing-mode reader. */
  excludeCommercialTime: boolean;
  /** Carry contracts, invoices, quotes and the tax/price catalogs they reference. */
  includeBilling: boolean;
  /** Apply the co-managed msp_private redaction policy to conversation attachments. */
  redactPrivateConversationFiles: boolean;
  /** Stage file bytes. A records-only export declares a files-not-requested exclusion instead. */
  includeFiles: boolean;
  /**
   * Refuse the whole run once the staged bytes would outgrow one package, instead
   * of delivering what fits and declaring the remainder. Only a surface that first
   * estimates the package and can offer a records-only run may refuse.
   */
  refuseOverPackageLimit: boolean;
}

/** The co-managed customer-admin export. It withholds what protects the MSP. */
export const CO_MANAGED_EXPORT_PROFILE: WorkspaceExportProfile = Object.freeze({
  name: 'co_managed',
  includeRestrictedDocuments: false,
  includeUnclassifiedFolderRules: false,
  excludeCommercialTime: true,
  includeBilling: false,
  redactPrivateConversationFiles: true,
  includeFiles: true,
  // The customer-admin download has no estimate and no records-only choice, so a
  // tenant holding more than one package of attachments still gets the package it
  // always got, with the remainder declared as an exclusion.
  refuseOverPackageLimit: false,
});

/**
 * A tenant exporting its own book of business. Everything the co-managed
 * boundary withholds to protect the MSP travels — including its contracts,
 * invoices, quotes and billable time. The credential vault never does.
 */
export function tenantOwnerExportProfile(options: { includeFiles: boolean }): WorkspaceExportProfile {
  return Object.freeze({
    name: 'tenant_owner',
    includeRestrictedDocuments: true,
    includeUnclassifiedFolderRules: true,
    // Commercial time travels with its billing fields; a tenant's own billable
    // work is exactly what it would come here to take out.
    excludeCommercialTime: false,
    includeBilling: true,
    redactPrivateConversationFiles: false,
    includeFiles: options.includeFiles,
    // Started from an estimate that names the overage and offers a records-only
    // run, so a package that cannot hold the tenant's files fails loudly.
    refuseOverPackageLimit: true,
  });
}

/**
 * The static snapshot exclusions declare MSP-private conversation stores as
 * withheld, which is true only of a profile that redacts them. A tenant
 * exporting its own data owns the store it reads, so its `organization_private`
 * thread files travel — and the package's own statement of what it withheld has
 * to say so rather than claim otherwise. What is still withheld is anything
 * belonging to another tenant.
 */
export function declareOwnStoreContent(rows: AmpPackageRows, profile: WorkspaceExportProfile): void {
  if (profile.redactPrivateConversationFiles) return;
  rows.exclusions = (rows.exclusions ?? []).map(exclusion =>
    exclusion.package_record_id === 'msp-private-stores-excluded'
      ? {
          package_record_id: 'cross-tenant-stores-excluded',
          reason: 'msp_private',
          detail:
            'Conversation stores, authorizations and provider state belonging to another tenant are excluded. This tenant owns the store it exported, so its own private thread content travels with it.',
        }
      : exclusion
  );
}

/**
 * The packages a previous export of this tenant produced are file-store rows
 * with no `documents` row — the same shape as tenant content, and exactly what
 * the `files` entity reads. They are product output: carried as files, every
 * export would embed the ones before it and compound until the package limit
 * refused the run. They are withheld and declared, so the omission is stated
 * rather than silent.
 */
export function withholdProductArtifacts(
  rows: AmpPackageRows,
  artifactFileIds: ReadonlySet<string>,
  exclude: WorkspaceExclude
): number {
  if (artifactFileIds.size === 0) return 0;
  const output = rows as Record<string, Record<string, unknown>[]>;
  const carried = (output.files ?? []).filter(row => artifactFileIds.has(String(row.source_record_id)));
  if (carried.length === 0) return 0;
  output.files = (output.files ?? []).filter(row => !artifactFileIds.has(String(row.source_record_id)));
  exclude(
    'deferred',
    `${carried.length} export or migration artifact(s) were not carried as tenant files.`,
    { code: 'PRODUCT_ARTIFACTS', count: carried.length }
  );
  return carried.length;
}

/**
 * A role a capability owns (`roles.managed_by`) is the platform's, not the
 * tenant's: its owner writes it, its grants and its members when an arrangement
 * is admitted, and the destination refuses anyone else creating it. The
 * arrangements it serves belong to another tenant's relationship and do not
 * travel either.
 */
export function withholdManagedRoles(rows: AmpPackageRows, roleIds: readonly string[], exclude: WorkspaceExclude): void {
  if (roleIds.length === 0) return;
  const output = rows as Record<string, Record<string, unknown>[]>;
  const withheld = new Set<unknown>(roleIds.map(id => workspaceId('roles', id)));
  output.roles = (output.roles ?? []).filter(row => !withheld.has(row.package_record_id));
  for (const entity of ['role_grants', 'person_roles']) {
    output[entity] = (output[entity] ?? []).filter(row => !withheld.has(row.role_package_record_id));
  }
  exclude('deferred', `${roleIds.length} role(s) managed by the system, with their permissions and assignments, were not carried; the destination creates them when the feature that uses them is set up.`,
    { code: 'MANAGED_ROLES', count: roleIds.length });
}

/** Partial progress; the caller merges updates into whatever it persists. */
export interface WorkspaceExportProgressUpdate {
  entity: string | null;
  entitiesDone?: number;
  entitiesTotal?: number;
  rows?: number;
  files?: number;
  /** Invoice PDFs made for this export so far, of those that had none. */
  pdfs?: { done: number; total: number };
}

/**
 * What an exclusion says, in a form a screen can translate. The package itself
 * keeps the English prose (`exclusions.detail` is package content and must not
 * move); a caller that wants to show the same statement in the reader's
 * language resolves the code instead.
 */
export interface WorkspaceExclusionNote {
  packageRecordId: string;
  reason: string;
  detail: string;
  code: WorkspaceExclusionCode;
  entity?: string;
  count?: number;
  fields?: string;
  /** What the records it is about are called, such as an invoice number. */
  names?: string[];
}

export type WorkspaceExclusionCode =
  | 'DOMAIN_NOT_PROVISIONED'
  | 'FINANCIAL_HISTORY_UNSUPPORTED'
  | 'CREDIT_HISTORY_MISSING'
  | 'USAGE_HISTORY_UNSUPPORTED'
  | 'FIELDS_NOT_PROVISIONED'
  | 'COMMERCIAL_TIME'
  | 'ASSET_ATTRIBUTE_UNDECLARED'
  | 'DOCUMENTS_COMMERCIAL'
  | 'DOCUMENTS_RESTRICTED'
  | 'PRODUCT_ARTIFACTS'
  | 'MANAGED_ROLES'
  | 'FOLDER_RULE_UNCLASSIFIED'
  | 'THREAD_WITHOUT_ROOT'
  /** The record travels; one authored content field was over the content limit. */
  | 'CONTENT_TOO_LARGE'
  /** The record travels; one text value was cut at the format's limit. */
  | 'TEXT_SHORTENED'
  /** Folders of a record that is gone or that is not in the export. */
  | 'FOLDER_OWNER_UNAVAILABLE'
  /** A business area AMP has no entity for; `entity` names the area. */
  | 'RECORDS_NOT_CARRIED'
  /** The records travel; `fields` lists the kinds of detail they travel without. */
  | 'DETAILS_NOT_CARRIED'
  /** The record itself was dropped: a required parent was not available. */
  | 'PARENT_UNAVAILABLE'
  /** The record travels; one optional reference on it was cleared. */
  | 'REFERENCE_CLEARED'
  /** Audit entries about credentials, sign-in and the like; `fields` lists the groups with their counts. */
  | 'AUDIT_SECURITY_WITHHELD'
  /** Audit entries of the remaining kinds, listed the same way. */
  | 'AUDIT_ENTRIES_NOT_CARRIED'
  /** The entries travel, each without some of its fields. */
  | 'AUDIT_DETAILS_WITHHELD'
  /** For `count` invoices no stored PDF could be confirmed as the issued one; the package holds one made for the export, at the moment in `fields`. */
  | 'INVOICE_PDFS_RENDERED'
  /** One finalized invoice or credit note travels without a PDF. */
  | 'INVOICE_PDF_MISSING';

/** Progress reporting and cancellation, checked at entity and file boundaries. */
export interface WorkspaceExportSignals {
  onProgress?: (update: WorkspaceExportProgressUpdate) => void | Promise<void>;
  /** Throws (WorkspaceExportCancelledError) when the caller's export was cancelled. */
  assertNotCancelled?: () => void | Promise<void>;
  /** Ends a file that is being copied, which has no boundary to check at. */
  abortSignal?: AbortSignal;
  /** Structured copy of each exclusion this snapshot declares. */
  onExclusion?: (note: WorkspaceExclusionNote) => void;
}

/**
 * Fields only a tenant's own export carries. The co-managed boundary leaves billing
 * attributes of operational records behind, and so all of `AMP_210_COLUMNS`. Who may read a
 * document or folder is not listed: both exports carry it, so a restore does not lose it.
 */
const TENANT_OWNER_FIELDS: Readonly<Record<string, readonly string[]>> = {
  people: ['principal_type', 'contact_package_record_id', 'inactive'],
  services: ['billing_method', 'default_rate', 'tax_rate_package_record_id', 'category_package_record_id',
    'available_from_package_record_id', 'available_from', 'available_requested_active', 'sku', 'unit_code', 'cost_minor', 'cost_currency_code',
    ...AMP_28_COLUMNS.services, 'provider_tax_code'],
  // The work-item kinds a transfer needs stay behind too.
  time_records: ['billing_mode', 'invoiced', 'contract_line_source', 'work_item_kind', 'calendar_entry_package_record_id',
    'interaction_package_record_id', 'unresolved_reason', 'acknowledged_at', 'acknowledged_by_package_record_id'],
  projects: ['billing_profile_package_record_id', 'service_package_record_id'],
  project_phases: ['service_package_record_id'],
  work_items: ['service_package_record_id'],
  project_ticket_links: ['bill_under_project'],
  document_folders: ['target_type', 'target_id'],
};

export class WorkspaceExportCancelledError extends Error {
  constructor() {
    super('The export was cancelled before it finished.');
    this.name = 'WorkspaceExportCancelledError';
  }
}

/** A hard AMP limit was reached. Names the limit and the entity so the failure is actionable. */
export class WorkspaceExportLimitError extends Error {
  constructor(
    readonly limit: keyof AmpLimits,
    readonly entity: string,
    readonly value: number
  ) {
    super(`The AMP ${limit} limit of ${value} was exceeded while exporting ${entity}.`);
    this.name = 'WorkspaceExportLimitError';
  }
}

/** Declare an exclusion: the package prose, plus the structured note a screen translates. */
export type WorkspaceExclude = (
  reason: 'deferred' | 'msp_private' | 'commercial' | 'secret',
  detail: string,
  note: { code: WorkspaceExclusionCode; entity?: string; count?: number; fields?: string }
) => void;

/** Native financial readers use minor units even for legacy numeric columns.
 * Reject loss of precision instead of publishing a different financial amount.
 */
export function exactMinorUnits(value: unknown, entity: string, column: string): number {
  const text = typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string'
    ? String(value) : '';
  if (!/^-?\d+(?:\.0+)?$/.test(text)) throw new Error(`Non-integral minor units: ${entity}.${column}`);
  const integer = BigInt(text.split('.')[0]);
  if (integer < BigInt(Number.MIN_SAFE_INTEGER) || integer > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Unsafe minor units: ${entity}.${column}`);
  }
  return Number(integer);
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One native value as the format writes it. `name` is `entity.field`: what an exact amount is refused by. */
export function exportedValue(field: WorkspaceField, value: unknown, columnType: string | undefined, name: string): string | number | null {
  if (value == null) return null;
  const [entity, column] = name.split('.') as [AmpEntityType, string];
  // A document can be nothing but a text. Fields of earlier minors are written as they were.
  if (columnType === 'jsonb' && typeof value === 'string' && ((AMP_210_TABLES as readonly string[]).includes(entity) || AMP_210_COLUMNS[entity]?.includes(column))) return JSON.stringify(value);
  if (field.kind === 'reference') return workspaceId(field.target!, value);
  if (field.kind === 'json') return typeof value === 'string' ? value : JSON.stringify(value);
  if (field.kind === 'flag') return value ? 1 : 0;
  if (field.kind === 'number' || field.kind === 'integer') return Number(value);
  if (field.kind === 'money') return exactMinorUnits(value, entity, column);
  if (field.kind === 'currency') return String(value).toUpperCase();
  if (field.kind === 'timestamp' || field.kind === 'date') return exportedDate(value, columnType, field.kind);
  return String(value);
}

/** One explicit extractor map; every query shares the caller's tenant and MVCC snapshot. */
export async function exportWorkspaceRecords(
  trx: Knex.Transaction,
  tenant: string,
  rows: AmpPackageRows,
  profile: WorkspaceExportProfile = CO_MANAGED_EXPORT_PROFILE,
  signals?: WorkspaceExportSignals
): Promise<void> {
  const own = tenantDb(trx, tenant);
  const output = rows as Record<string, Record<string, unknown>[]>;
  // Never derived from the list's length: a statement can be withdrawn below, and these are primary keys.
  let nextExclusion = rows.exclusions?.length ?? 0;
  const exclude: WorkspaceExclude = (reason, detail, note) => {
    const position = nextExclusion++;
    const packageRecordId = note.code === 'PRODUCT_ARTIFACTS' ? 'product-artifacts-excluded'
      : note.code === 'MANAGED_ROLES' ? 'managed-roles-excluded'
      : note.code === 'FOLDER_OWNER_UNAVAILABLE' ? notCarriedId('records', 'document_folders')
      : note.code === 'RECORDS_NOT_CARRIED' ? notCarriedId('records', note.entity!)
      : note.code === 'DETAILS_NOT_CARRIED' ? notCarriedId('details', note.entity!)
      // The co-managed package keeps the ids it has always had.
      : profile.includeBilling ? statedId(note, position) : `workspace-exclusion-${position}`;
    appendRow(rows, 'exclusions', { package_record_id: packageRecordId, reason, detail });
    signals?.onExclusion?.({ packageRecordId, reason, detail, ...note });
  };
  const countRows = () => Object.values(output).reduce((total, records) => total + (records?.length ?? 0), 0);
  if (profile.includeBilling) {
    // Nothing of the tenant's own business data may go missing unsaid, least of all a balance.
    await declareUncarriedData(trx, tenant, exclude);
  }
  const recordTypes = new RecordTypes(own);
  // Documents attached in named conversations. One attachment per document, so none is also a main-stream one.
  const conversationOnly = new Set<string>();
  const unmatchedPrices = new Set<string>();
  const marketplace = new MarketplaceRecords(own, exclude);
  for (const [position, entity] of AMP_WORKSPACE_TABLES.entries()) {
    await signals?.assertNotCancelled?.();
    await signals?.onProgress?.({ entity, entitiesDone: position, entitiesTotal: AMP_WORKSPACE_TABLES.length, rows: countRows() });
    // A profile that withholds the billing domain simply does not read it. No
    // exclusion is recorded: the co-managed package's declared exclusions are
    // the boundary it has always declared, and `exclusions` is package content.
    if (!profile.includeBilling && [...AMP_BILLING_TABLES, ...AMP_TENANT_OWNER_TABLES].includes(entity)) continue;
    // `streamAuditEntries` reads these once every other record is known.
    if (STREAMED_EXPORT_ENTITIES.has(entity)) continue;
    const mapping = WORKSPACE_MAPPING[entity];
    if (!await trx.schema.hasTable(mapping.table)) {
      if (profile.includeBilling && (entity === 'handoff_activity' || AMP_OPTIONAL_DOMAIN_TABLES.includes(entity))) continue; // optional EE source domain
      exclude('deferred', `${entity}: this installation does not provision the domain.`, { code: 'DOMAIN_NOT_PROVISIONED', entity });
      continue;
    }
    const fields = workspaceFields(entity);
    const identity = 'identity' in mapping ? mapping.identity : [mapping.key];
    const columns = new Set<string>([...identity, ...Object.values(mapping.columns)]);
    if (entity === 'time_records' || entity === 'calendar_entries') columns.add('work_item_type');
    if (entity === 'recurring_periods') columns.add('schedule_key');
    if (entity === 'contract_template_prices') columns.add('slot_key');
    if (entity === 'financial_transactions' || entity === 'invoice_payments') columns.add('metadata');
    if (entity === 'project_states') columns.add('standard_status_id');
    for (const column of MARKETPLACE_SOURCE_COLUMNS[entity] ?? []) columns.add(column);
    if (entity === 'work_categories' && profile.includeBilling) columns.add('standard_category_id');
    // Only declared columns are admitted; created/updated timestamps are optional on native catalogs.
    const info = await trx(mapping.table).columnInfo();
    for (const timestamp of ['created_at', 'updated_at']) if (info[timestamp]) columns.add(timestamp);
    const missing = [...columns].filter(column => !info[column]);
    if (missing.length) {
      // Column names are for the operator's log; the package and the Exports
      // screen are read by customers.
      logger.warn('[tenant_export] mapped columns are missing from this schema', { entity, table: mapping.table, columns: missing });
      exclude('deferred', `${entity}: this installation does not store some details of this record type, so they were left out.`, { code: 'FIELDS_NOT_PROVISIONED', entity });
    }
    for (const column of missing) columns.delete(column);
    let query = ownRows(own, mapping.table).select([...columns]).orderBy([...identity]).limit(WORKSPACE_EXPORT_ROWS_PER_ENTITY + 1);
    if (entity === 'files') query = query.where({ is_deleted: false });
    if (entity === 'work_messages') {
      query = query.whereNull('deleted_at');
    }
    // AMP carries no conversation, so nothing of a named one travels: neither its threads nor what hangs off its comments.
    if (entity === 'conversation_threads') query = query.whereRaw('?', [mainStreamThreadSql(trx, mapping.table)]);
    if (entity === 'ticket_reactions') query = query.whereRaw('?', [mainStreamCommentRefSql(trx, mapping.table)]);
    // Attachments are all read, marked: a named one's document has to be withheld below.
    if (entity === 'conversation_files') query = query.select({ main_stream: mainStreamCommentRefSql(trx, mapping.table) });
    if (entity === 'workflow_versions' && info.legacy_tag_bindings) query = query.select('legacy_tag_bindings');
    let native = await query;
    // A tag has another identity in another tenant, so a workflow names its tags in the package, as a workflow bundle does.
    const steps = entity === 'workflow_definitions' ? 'draft_definition' : entity === 'workflow_versions' ? 'definition_json' : undefined;
    if (steps) {
      for (const row of native) {
        if (row[steps]) row[steps] = await exportWorkflowTagSelections(trx, tenant, row[steps], row.legacy_tag_bindings?.by_literal);
      }
    }
    if (native.length > WORKSPACE_EXPORT_ROWS_PER_ENTITY) throw new WorkspaceExportLimitError('rowsPerEntity', entity, WORKSPACE_EXPORT_ROWS_PER_ENTITY);
    if (entity === 'conversation_files') {
      for (const row of native) if (row.main_stream === false) conversationOnly.add(String(row.document_id));
      native = native.filter(row => row.main_stream !== false);
    }
    if (entity === 'recurring_periods') {
      const supported = native.filter(row => supportedPeriod(row.period_key, row.timing_metadata) && row.schedule_key === recurringSchedule(tenant, row));
      if (supported.length !== native.length) {
        exclude('deferred', 'Unsupported recurring schedule or timing metadata.', { code: 'USAGE_HISTORY_UNSUPPORTED', entity });
      }
      native = supported;
    }
    if (AMP_212_TABLES.includes(entity)) native = await marketplace.keep(entity, native);
    if (entity === 'contract_template_prices') {
      for (const row of native) if (!namesItsAmount(row)) unmatchedPrices.add(workspaceId(entity, row.price_id));
    }
    if (entity === 'time_records' && profile.excludeCommercialTime) {
      const operational = native.filter(row => row.billing_mode === 'operational');
      if (operational.length !== native.length) exclude('commercial', `${native.length - operational.length} commercial time record(s) excluded by the authoritative per-entry billing-mode reader.`, { code: 'COMMERCIAL_TIME', entity, count: native.length - operational.length });
      native = operational;
    }
    if (native.length > WORKSPACE_EXPORT_ROWS_PER_ENTITY) throw new WorkspaceExportLimitError('rowsPerEntity', entity, WORKSPACE_EXPORT_ROWS_PER_ENTITY);
    const standardNames = new Map<string, string>();
    if (entity === 'project_states') {
      const referenced = [...new Set(native.map(row => row.standard_status_id).filter(Boolean))];
      if (referenced.length) {
        const standards = await own.unscoped('standard_statuses', 'AMP resolves only global status names referenced by this tenant project graph').whereIn('standard_status_id', referenced).select('standard_status_id', 'name');
        for (const row of standards) standardNames.set(row.standard_status_id, row.name);
      }
    }
    const contentColumns = ampContentFields(entity);
    let oversizedContent = 0;
    const documents = jsonReferenceDocuments(entity);
    const origin = AMP_SOURCE_REFERENCES[entity], originColumns = new Set(Object.values(origin?.columns ?? {}));
    let unplacedReferences = 0;
    const lookedUp = lookedUpColumns(entity), linksToNothing = new Map<string, number>();
    await recordTypes.load([...lookedUp.values()].flatMap(link => link.targets));
    if (documents.length) await recordTypes.load(Object.values(LOOKED_UP_TARGETS).flat());
    const texts = composedTexts(entity);
    if (texts.length) await recordTypes.load(NAMED_IN_TEXTS);
    output[entity] = native.map(source => {
      const sourceIdentity = identity.map(column => info[column]?.type === 'date' ? calendarDateFromSqlDate(source[column]) : String(source[column])).join(':');
      const row: Record<string, unknown> = {
        package_record_id: workspaceId(entity, sourceIdentity), source_record_id: sourceIdentity,
        external_identifier_namespace: `alga:${tenant}`,
        created_at: timestamp(source.created_at), updated_at: timestamp(source.updated_at),
      };
      if (entity === 'invoice_payments') {
        // Both reversal writers key their row differently: one stamps row
        // metadata, the other only a `reversal:<payment row>` reference marker.
        // Either way the identity is a payment row, and it travels as one.
        const metadata = typeof source.metadata === 'string' ? JSON.parse(source.metadata) : source.metadata;
        const reference = String(source.reference_number ?? '');
        const reversed = metadata?.reversed_payment_id
          ?? (reference.startsWith(REVERSAL_REFERENCE_PREFIX) ? reference.slice(REVERSAL_REFERENCE_PREFIX.length) : null);
        row.reversed_payment_package_record_id = reversed ? workspaceId('invoice_payments', reversed) : null;
      }
      if (entity === 'financial_transactions') {
        const metadata = creditProvenance(source.metadata, workspaceId);
        row.extension_json = JSON.stringify(metadata);
        if (source.type === 'credit_application' && !metadata.applied_credits) {
          exclude('deferred', 'Missing credit application provenance.', { code: 'CREDIT_HISTORY_MISSING', entity });
        }
      }
      for (const [column, nativeColumn] of Object.entries(mapping.columns)) {
        // Set from the metadata document above; it is not a plain column read.
        if (entity === 'invoice_payments' && column === 'reversed_payment_package_record_id') continue;
        const field = fields[column];
        let value = source[nativeColumn];
        if (column === 'audience' && DOCUMENT_AUDIENCE_ENTITIES.has(entity)) value = packagedAudience(source);
        if (!profile.includeBilling && (TENANT_OWNER_FIELDS[entity]?.includes(column) || AMP_210_COLUMNS[entity]?.includes(column))) value = null;
        if (entity === 'conversation_threads' && nativeColumn === 'root_comment_id' && (field.target === 'ticket_comments' && source.project_task_id || field.target === 'work_messages' && !source.project_task_id)) value = null;
        if ((entity === 'time_records' || entity === 'calendar_entries') && nativeColumn === 'work_item_id') {
          // One native polymorphic edge becomes several typed, mutually exclusive AMP edges.
          const type = String(source.work_item_type).toLowerCase();
          const edge = field.target === 'tickets' ? type === 'ticket'
            : field.target === 'work_items' ? ['project_task', 'project task'].includes(type)
            : field.target === 'calendar_entries' ? type === 'ad_hoc'
            : field.target === 'interactions' ? type === 'interaction'
            : false;
          if (!edge) value = null;
        }
        if (originColumns.has(column) && origin!.columns[String(source[mapping.columns[origin!.kindColumn as keyof typeof mapping.columns]])] !== column) value = null;
        const link = lookedUp.get(nativeColumn);
        if (link && value != null) {
          const type = recordTypes.of(link.targets, String(value));
          // A manual adjustment gives a reference of its own; any other names one of our records, which may have been deleted.
          const named = !type && link.name && (entity !== 'invoice_charges' || !['discount', 'contract_change'].includes(source.adjustment_source_kind))
            && (entity !== 'marketplace_pricing_review_issues' || !UUID.test(String(value)));
          if (!type && !named && column === link.first) linksToNothing.set(nativeColumn, (linksToNothing.get(nativeColumn) ?? 0) + 1);
          if (field.kind === 'reference' ? field.target !== type : !named) value = null;
        }
        if (value != null && documents.includes(column)) {
          row[column] = JSON.stringify(mapJsonReferences(column, typeof value === 'string' ? JSON.parse(value) : value, workspaceId, () => { unplacedReferences += 1; }, recordTypes.of));
        } else if (value != null && texts.includes(column)) row[column] = packagedText(String(value), workspaceId, recordTypes.of);
        else row[column] = exportedValue(field, value, info[nativeColumn]?.type, `${entity}.${column}`);
      }
      if (AMP_212_TABLES.includes(entity)) Object.assign(row, marketplace.linksOf(entity, source));
      // An authored value the format cannot carry is dropped from its record,
      // which otherwise travels whole; the count is declared below. A required
      // one is kept: a record whose only body cannot travel is not a record
      // this export may quietly publish empty.
      for (const column of contentColumns) {
        const value = row[column];
        if (typeof value !== 'string' || fields[column]?.required) continue;
        // The signed content leaves only with its hash and version; packageQuoteSnapshots applies the same limit to all four.
        if (entity === 'quote_decisions' && column === 'snapshot_content') continue;
        if (contentFieldTravels(value, fields[column]?.kind === 'json')) continue;
        row[column] = null;
        oversizedContent += 1;
      }
      if (entity === 'project_states' && !row.name && source.standard_status_id) row.name = standardNames.get(source.standard_status_id) ?? null;
      return row;
    });
    if (entity === 'quote_decisions') {
      const withheld = await packageQuoteSnapshots(own, output[entity]);
      if (withheld > 0) {
        exclude('deferred', `${entity}: ${withheld} signed quote record(s) are damaged or exceed the content limit and cannot be carried intact.`,
          { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity, count: withheld, fields: 'signed_content' });
      }
    }
    for (const [column, count] of linksToNothing) logger.info('[tenant_export] links to deleted records were dropped', { entity, column, count });
    if (oversizedContent > 0) {
      exclude('deferred', `${oversizedContent} ${entity} content field(s) exceeded the AMP content limit and were left out; the records themselves travel.`,
        { code: 'CONTENT_TOO_LARGE', entity, count: oversizedContent });
    }
    if (unplacedReferences > 0) {
      exclude('deferred', `${unplacedReferences} identities inside ${entity} documents are of a kind this format does not know; they were cleared.`,
        { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity, count: unplacedReferences, fields: 'record_links' });
    }
    if (entity === 'workflow_history') {
      // People precede workflow history in the catalog. The name stays readable
      // to a consumer that does not import the author as a user.
      const names = new Map((output.people ?? []).map(row => [row.package_record_id,
        [row.first_name, row.last_name].filter(Boolean).join(' ') || row.username]));
      for (const row of output[entity]) row.author_name = names.get(row.author_package_record_id) ?? null;
    }
    if (entity === 'contract_line_service_configs') {
      for (const row of output[entity]) row.extension_json = await readPricing(trx, tenant, String(row.source_record_id));
    }
    if (profile.includeBilling && entity === 'work_categories') {
      const standards = await own.unscoped('standard_categories', 'AMP names a global standard category this tenant copied').select('id', 'category_name');
      const names = new Map(standards.map(row => [String(row.id), row.category_name]));
      native.forEach((row, position) => { output[entity][position].standard_name = names.get(String(row.standard_category_id)) ?? null; });
    }
    if (profile.includeBilling && entity === 'workspaces') {
      Object.assign(output[entity][0] ?? {}, packagedTenantSettings(
        await own.table('tenant_settings').first('settings', 'ticket_display_settings', 'default_tax_provider', 'default_provider_tax_code'), workspaceId));
      const settings = await own.table('default_billing_settings').first('default_currency_code', 'credit_eligible_service_type_ids',
        ...tenantBillingDefaultFields, ...Object.keys(tenantBillingDefaultReferences));
      // Declarative tenant policy only. The tax source a client without an
      // override inherits decides whether its invoices are priced internally or
      // by an external provider, and the number sequences decide whether the
      // first invoice issued after activation collides with restored history.
      const tax = await own.table('tenant_settings').first('default_tax_source', 'allow_external_tax_override', 'default_tax_rate_id');
      const numbering = await own.table('next_number')
        .select('entity_type', 'prefix', 'prefix_date_format', 'padding_length', 'initial_value', 'last_number')
        .orderBy('entity_type');
      for (const row of output[entity]) row.extension_json = JSON.stringify({
        profile: 'tenant_owner', files: profile.includeFiles, currency: settings?.default_currency_code ?? null,
        defaults: settings ? Object.fromEntries(tenantBillingDefaultFields.map(field => [field, settings[field] ?? null])) : null,
        defaultReferences: Object.fromEntries(Object.entries(tenantBillingDefaultReferences)
          .map(([column, target]) => [column, settings?.[column] ? workspaceId(target, settings[column]) : null])),
        creditServiceTypes: settings?.credit_eligible_service_type_ids?.map((id: string) => workspaceId('service_types', id)) ?? null,
        defaultTaxRate: tax?.default_tax_rate_id ? workspaceId('tax_rates', tax.default_tax_rate_id) : null,
        taxSource: tax?.default_tax_source ?? null, allowExternalTaxOverride: tax?.allow_external_tax_override ?? null,
        numbering: numbering.map(sequence => ({
          entity_kind: String(sequence.entity_type), prefix: sequence.prefix ?? null,
          prefix_date_format: sequence.prefix_date_format ?? null,
          padding_length: sequence.padding_length == null ? null : Number(sequence.padding_length),
          initial_value: Number(sequence.initial_value), last_number: Number(sequence.last_number),
        })),
      });
    }
    if (entity === 'interaction_kinds') {
      // interactions.type_id names either a tenant type or a global system type (Call, Email, ...).
      // Carry the referenced system types as kinds too, or every interaction using one would be dropped.
      const tenantKinds = new Set(native.map(row => String(row[mapping.key])));
      const referenced = (await own.table('interactions').distinct('type_id')).map(row => row.type_id).filter(id => id && !tenantKinds.has(String(id)));
      if (referenced.length) {
        const system = await own.unscoped('system_interaction_types', 'AMP resolves only global interaction type names referenced by this tenant').whereIn('type_id', referenced).orderBy('type_id').select('type_id', 'type_name', 'icon');
        for (const kind of system) output[entity].push({ package_record_id: workspaceId(entity, kind.type_id), source_record_id: String(kind.type_id),
          external_identifier_namespace: `alga:${tenant}`, created_at: null, updated_at: null, name: kind.type_name, icon: kind.icon ?? null });
      }
    }
  }
  if (profile.includeBilling) {
    await nameChosenLayouts(own, output);
    // A template line made together with a contract line has its identity, by which the product finds the two again.
    const contractLines = new Set((output.contract_lines ?? []).map(row => String(row.source_record_id)));
    for (const row of output.contract_template_lines ?? []) {
      row.shared_line_package_record_id = contractLines.has(String(row.source_record_id)) ? workspaceId('contract_lines', row.source_record_id) : null;
    }
    dropLinksToDeletedRecords(output);
    const prices = output.contract_template_prices ?? [];
    output.contract_template_prices = prices.filter(row => !unmatchedPrices.has(String(row.package_record_id)));
    const unmatched = prices.length - output.contract_template_prices.length;
    if (unmatched) {
      exclude('deferred', `${unmatched} contract template price(s) match no amount of their template and were left out.`,
        { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'contract_template_prices', count: unmatched, fields: 'unmatched_prices' });
    }
  }
  if (profile.includeBilling) withholdManagedRoles(rows, await own.table('roles').whereNotNull('managed_by').pluck('role_id'), exclude);
  // Asset attributes are user-defined business fields, not an opaque dump of native storage.
  // Only keys declared by the exported inventory type schema travel in AMP's custom-field form.
  const assetTypes = new Map((output.asset_kinds ?? []).map(row => [row.slug, typeof row.fields === 'string' ? JSON.parse(row.fields) : []]));
  const assetRows = await own.table('assets').select('asset_id', 'asset_type', 'attributes');
  for (const asset of assetRows) {
    const attributes = asset.attributes ?? {}, declared = new Set<string>((assetTypes.get(asset.asset_type) ?? []).map((field: { key: string }) => field.key));
    for (const [name, value] of Object.entries(attributes)) {
      if (['manufacturer', 'model'].includes(name)) continue; // first-class AMP columns
      if (!declared.has(name)) { exclude('deferred', 'An inventory attribute without a declared field schema was excluded.', { code: 'ASSET_ATTRIBUTE_UNDECLARED' }); continue; }
      appendRow(rows, 'custom_field_values', { package_record_id: `asset-field:${rows.custom_field_values?.length ?? 0}`, entity_type: 'assets',
        entity_package_record_id: workspaceId('assets', asset.asset_id), field_name: name, value_json: JSON.stringify(value) });
    }
  }
  if (profile.includeBilling) await exportCustomFieldValues(trx, own, rows, exclude);
  // Imported workflow task history is inert audit evidence, not a live execution. Its canonical
  // fields and resolved native references are retained there so the next AMP export loses nothing.
  const historical = await own.table('audit_logs').where({ operation: 'amp_workflow_history_imported' }).select('audit_id', 'details');
  for (const audit of historical) {
    const details = typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details;
    const entity = details?.amp_entity;
    if (entity !== 'workflow_tasks' && entity !== 'workflow_history') continue;
    const record = details.amp_record;
    if (!record || typeof record !== 'object') continue;
    const restored: Record<string, unknown> = { package_record_id: workspaceId(entity, audit.audit_id), source_record_id: audit.audit_id,
      external_identifier_namespace: `alga:${tenant}`, created_at: record.created_at ?? null, updated_at: record.updated_at ?? null,
      extension_json: JSON.stringify({ 'amp:source_identity': { namespace: record.external_identifier_namespace, source_record_id: record.source_record_id } }) };
    for (const [column, field] of Object.entries(workspaceFields(entity))) {
      const reference = details.amp_references?.[column];
      restored[column] = field.kind === 'reference' ? reference?.id && reference.entityType === field.target ? workspaceId(field.target!, reference.id) : null : record[column] ?? null;
    }
    output[entity] = [...(output[entity] ?? []), restored];
  }
  // The co-managed package only has the sheets and periods its time records need. A tenant's own
  // export has all of them: a period set up ahead, or a sheet without time, is its data too.
  if (!profile.includeBilling) {
    const sheets = new Set((output.time_records ?? []).map(row => row.sheet_package_record_id).filter(Boolean));
    output.time_sheets = (output.time_sheets ?? []).filter(row => sheets.has(row.package_record_id));
    const periods = new Set(output.time_sheets.map(row => row.period_package_record_id));
    output.time_periods = (output.time_periods ?? []).filter(row => periods.has(row.package_record_id));
  }

  // A filed invoice, quote or contract travels with its record. Without the billing
  // domain it stays behind, and so do private, draft and unclassified files.
  const documents = await own.table('documents').select('document_id', 'file_id', 'thumbnail_file_id', 'preview_file_id', 'source_template_id');
  const associations = await own.table('document_associations').select('document_id', 'entity_type', 'entity_id');
  const blocked = new Set(documents.filter(row => !profile.includeBilling && row.source_template_id != null).map(row => String(row.document_id)));
  const commercialKinds = ['billing_plan', ...(profile.includeBilling ? [] : ['product', 'products', 'vendor_product', 'vendor_products', 'invoice', 'contract'])];
  for (const link of associations) {
    const kind = String(link.entity_type);
    if (commercialKinds.includes(kind) || (!DOCUMENT_TARGET_TYPES[kind] && !profile.includeRestrictedDocuments)) blocked.add(String(link.document_id));
  }
  if (!profile.includeRestrictedDocuments && await trx.schema.hasTable('ticket_comment_attachments')) {
    const attachments = await own.table('ticket_comment_attachments').select('document_id', 'comment_id', 'state');
    const comments = new Set((rows.ticket_comments ?? []).map(row => row.source_record_id));
    for (const attachment of attachments) if (attachment.state !== 'attached' || !comments.has(String(attachment.comment_id))) blocked.add(String(attachment.document_id));
  }
  // A document that is only a named conversation's attachment would arrive as an ordinary ticket
  // document, without what kept it private. The conversation itself is declared as not carried.
  // Not counted among the omitted documents below: the named conversation is what is declared.
  for (const id of conversationOnly) blocked.delete(id);
  const withheld = new Set([...blocked, ...conversationOnly]);
  const blockedFiles = new Set(documents.filter(row => withheld.has(String(row.document_id))).flatMap(row => [row.file_id, row.thumbnail_file_id, row.preview_file_id]).filter(Boolean).map(String));
  // A picture kept for a quote outlives its product document, so no document row would block it.
  if (!profile.includeBilling) for (const fileId of await own.table('external_files').whereRaw("metadata->>'kept_for_quotes' = 'true'").pluck('file_id')) blockedFiles.add(String(fileId));
  // A file shared with an admitted document is still legitimate workspace content.
  for (const row of documents) if (!withheld.has(String(row.document_id))) for (const id of [row.file_id, row.thumbnail_file_id, row.preview_file_id]) blockedFiles.delete(String(id));
  output.documents = (output.documents ?? []).filter(row => !withheld.has(String(row.source_record_id)));
  // Its links, versions and text go with it, without a second statement of something missing.
  const conversationDocumentIds = new Set([...conversationOnly].map(id => workspaceId('documents', id)));
  for (const [entity, records] of Object.entries(output)) {
    output[entity] = records.filter(row => !conversationDocumentIds.has(String(row.document_package_record_id)));
  }
  output.files = (output.files ?? []).filter(row => !blockedFiles.has(String(row.source_record_id)));
  withholdProductArtifacts(rows, await productArtifactFileIds(trx, tenant), exclude);
  if (blocked.size) {
    if (profile.includeRestrictedDocuments) exclude('commercial', `${blocked.size} billing-generated or commercially linked document(s), with dependent content, omitted.`, { code: 'DOCUMENTS_COMMERCIAL', count: blocked.size });
    else exclude('msp_private', `${blocked.size} private, draft, commercial or unclassified document(s), with dependent content, omitted.`, { code: 'DOCUMENTS_RESTRICTED', count: blocked.size });
  }
  const included = new Map(Object.entries(output).map(([entity, records]) => [entity, new Set(records.map(row => String(row.package_record_id)))]));
  const linkTargets = profile.includeBilling ? TENANT_OWNER_DOCUMENT_TARGET_TYPES : DOCUMENT_TARGET_TYPES;
  const links: Readonly<Record<string, Readonly<Record<string, AmpEntityType>>>> = { document_links: linkTargets, asset_links: linkTargets, tag_links: TAG_TARGET_TYPES };
  for (const [linkEntity, targets] of Object.entries(links)) {
    let dangling = 0;
    output[linkEntity] = (output[linkEntity] ?? []).flatMap(row => {
      const entity = targets[String(row.target_type)];
      const id = workspaceId(entity, row.target_id);
      if (!entity || !included.get(entity)?.has(id)) {
        // Every record of a known kind is in the output or declared as withheld, so
        // a link without one points at a deleted record: nothing is left to carry.
        if (entity || UNCARRIED_DOCUMENT_OWNERS[String(row.target_type)]) dangling++;
        else if (profile.includeRestrictedDocuments) exclude('deferred', `${linkEntity}: the linked target is unclassified or absent from this export.`, { code: 'PARENT_UNAVAILABLE', entity: linkEntity });
        return [];
      }
      return [{ ...row, target_type: entity, target_id: id }];
    });
    if (dangling) logger.info('[tenant_export] links to deleted or declared records were dropped', { entity: linkEntity, count: dangling });
  }
  // What a tag is kept for: a setting that was deleted, or one whose area is declared, keeps nothing here.
  output.tag_references = (output.tag_references ?? []).flatMap(row => {
    const entity = TAG_REFERRER_TYPES[String(row.target_type)], id = entity && workspaceId(entity, row.target_id);
    if (id && included.get(entity)?.has(id)) return [{ ...row, target_type: entity, target_id: id }];
    if (!entity && !UNCARRIED_TAG_REFERRERS.has(String(row.target_type))) exclude('deferred', 'tag_references: the setting is unclassified.', { code: 'PARENT_UNAVAILABLE', entity: 'tag_references' });
    return [];
  });
  output.document_folder_rules = (output.document_folder_rules ?? []).flatMap(row => {
    const target = DOCUMENT_TARGET_TYPES[String(row.kind)];
    if (!target) {
      // A rule for a native kind AMP does not classify is still this tenant's own
      // filing convention; only the co-managed boundary drops it. It travels
      // namespaced, never as a bare value a reader would mistake for an AMP
      // entity name and an importer would refuse.
      if (profile.includeUnclassifiedFolderRules) return [{ ...row, kind: `${NATIVE_FOLDER_RULE_KIND_PREFIX}${row.kind}` }];
      exclude('commercial', 'A folder rule for commercial or unclassified content was omitted.', { code: 'FOLDER_RULE_UNCLASSIFIED' });
      return [];
    }
    return [{ ...row, kind: target }];
  });
  // Cross-domain references may point at omitted private/deleted rows. Remove children with required
  // missing parents to a fixed point; optional edges become null, never native or cross-tenant IDs.
  reconcileWorkspaceReferences(rows, exclude);
  output.conversation_threads = (output.conversation_threads ?? []).filter(row => {
    const ticket = row.ticket_package_record_id != null, work = row.work_item_package_record_id != null;
    const valid = ticket !== work && (ticket ? row.root_ticket_message_package_record_id && !row.root_work_message_package_record_id : row.root_work_message_package_record_id && !row.root_ticket_message_package_record_id);
    if (!valid) exclude('deferred', 'Conversation thread metadata without an included root message was excluded. Included message bodies are retained.', { code: 'THREAD_WITHOUT_ROOT' });
    return Boolean(valid);
  });
  reconcileWorkspaceReferences(rows, exclude);
  // A record dropped for a missing parent was declared above; its links go with it.
  const remaining = new Map(Object.entries(output).map(([entity, records]) => [entity, new Set(records.map(row => String(row.package_record_id)))]));
  for (const linkEntity of Object.keys(links)) {
    output[linkEntity] = (output[linkEntity] ?? []).filter(row => remaining.get(String(row.target_type))?.has(String(row.target_id)));
  }
  const unpackaged = await unpackagedSnapshotReferences(own, output, workspaceId);
  if (unpackaged > 0) {
    exclude('deferred', `quote_decisions: signed quote content names ${unpackaged} record(s) that are not in this export.`,
      { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'quote_decisions', count: unpackaged, fields: 'record_links' });
  }
  if (profile.includeBilling) nameFolderOwners(output, remaining, exclude);
}

/** The key of a price is made again from what the row names, so only a row that agrees with its key can be restored. */
function namesItsAmount(row: Record<string, any>): boolean {
  try {
    return row.slot_key === templateAmountSlotKey(row.slot_kind, row as Parameters<typeof templateAmountSlotKey>[1]);
  } catch {
    return false;
  }
}

/** Replaces the id of a chosen built-in layout, which only this installation knows, with its code. */
async function nameChosenLayouts(own: ReturnType<typeof tenantDb>, output: Record<string, Record<string, unknown>[]>): Promise<void> {
  const byCode = async (layouts: Parameters<typeof builtInLayoutCodes>[1]) =>
    new Map([...await builtInLayoutCodes(own, layouts)].map(([id, code]) => [workspaceId(layouts, id), code]));
  for (const [entity, layouts] of Object.entries(LAYOUT_CHOICES)) {
    const codes = await byCode(layouts);
    for (const row of output[entity] ?? []) {
      row.standard_layout_code = codes.get(String(row.layout_package_record_id)) ?? null;
      if (row.standard_layout_code) row.layout_package_record_id = null;
    }
  }
  // A client keeps its layout with the rest of its billing defaults.
  const codes = await byCode('invoice_layouts'), layouts = new Set((output.invoice_layouts ?? []).map(row => String(row.package_record_id)));
  for (const client of output.organizations ?? []) {
    const extension = JSON.parse(String(client.extension_json)), chosen = extension.billing.invoice_layout_package_record_id;
    if (!chosen) continue;
    extension.billing.standard_invoice_layout_code = codes.get(chosen) ?? null;
    if (!layouts.has(chosen)) extension.billing.invoice_layout_package_record_id = null;
    client.extension_json = JSON.stringify(extension);
  }
}

/**
 * The product lets a user delete a material whose movements stay, the document a quote took its
 * picture from, or a layout a quote chose, and keeps the id. Every record of the tenant is in the
 * output at this point, so an id without one points at nothing: there is no value to carry or to
 * declare. The kind of a movement's origin still travels. An assignment, such as a client's own
 * layout or the discount of a contract line, is nothing without both its sides: it is left out.
 *
 * Deleting a contract, a line of it or a client's assignment also leaves its dated prices and usage
 * behind. Billing finds them only through what was deleted, so they are left out too. Two stay, to be
 * declared where a missing parent is: one that an invoice here was made from, and an amount that lost
 * only its configuration, which is billed by its line.
 */
function dropLinksToDeletedRecords(output: Record<string, Record<string, unknown>[]>): void {
  // A template bucket keeps the id of a deleted calendar. Its after-hours rate needs one, and has had no effect since.
  const calendars = new Set((output.business_calendars ?? []).map(row => String(row.package_record_id)));
  for (const bucket of output.contract_template_buckets ?? []) {
    if (bucket.calendar_package_record_id != null && !calendars.has(String(bucket.calendar_package_record_id))) bucket.after_hours_multiplier = null;
  }
  const introduced: Array<[AmpEntityType, (column: string) => boolean]> = [
    ...[...AMP_28_TABLES, ...AMP_29_TABLES, ...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES].map((entity): [AmpEntityType, () => boolean] => [entity, () => true]),
    ...[...Object.entries(AMP_28_COLUMNS), ...Object.entries(AMP_29_COLUMNS), ...Object.entries(AMP_210_COLUMNS), ...Object.entries(AMP_211_COLUMNS), ...Object.entries(AMP_212_COLUMNS)].map(([entity, columns]): [AmpEntityType, (column: string) => boolean] => [entity as AmpEntityType, column => columns.includes(column)]),
  ];
  const ids = new Map<string, Set<string>>();
  const known = (entity: string) => {
    if (!ids.has(entity)) ids.set(entity, new Set((output[entity] ?? []).map(row => String(row.package_record_id))));
    return ids.get(entity)!;
  };
  const line = { contract_line_package_record_id: 'contract_lines' } as const, configuration = { configuration_package_record_id: 'contract_line_service_configs' } as const;
  const assignment = { client_contract_package_record_id: 'client_contracts' } as const, client = { organization_package_record_id: 'organizations' } as const;
  const joined: ReadonlyArray<[AmpEntityType, Readonly<Record<string, AmpEntityType>>]> = [
    ['invoice_layout_assignments', { organization_package_record_id: 'organizations' }],
    ['quote_layout_assignments', { organization_package_record_id: 'organizations' }],
    ['contract_line_discounts', { discount_package_record_id: 'discounts', contract_line_package_record_id: 'contract_lines' }],
    ['portal_billing_profile_access', { person_package_record_id: 'people', billing_profile_package_record_id: 'billing_profiles' }],
    ['unit_pricing_revisions', { ...line, ...configuration }],
    ['assignment_unit_pricing_revisions', { ...line, ...assignment, ...configuration }],
    ['unit_pricing_revision_history', { ...line, ...assignment, ...configuration }],
    ['usage_measurement_revisions', configuration],
    ['unit_adjustments', { ...line, ...assignment, ...client }],
    ['unit_adjustment_segments', { ...line, ...assignment, ...client }],
    ['usage_period_totals', { ...line, ...client }],
    ['contract_template_prices', { template_package_record_id: 'contract_templates', template_line_package_record_id: 'contract_template_lines',
      service_package_record_id: 'services', bucket_package_record_id: 'contract_template_buckets' }],
    ['contract_template_discount_copies', { ...assignment, discount_package_record_id: 'discounts' }],
    ['contract_line_preset_services', { preset_package_record_id: 'contract_line_presets', service_package_record_id: 'services' }],
  ];
  const invoiced = (row: Record<string, unknown>) => [row.invoice_package_record_id, row.settled_invoice_package_record_id].some(id => id != null && known('invoices').has(String(id)));
  for (const [entity, sides] of joined) {
    const rows = output[entity] ?? [];
    output[entity] = rows.filter(row => Object.entries(sides).every(([column, side]) => row[column] == null || known(side).has(String(row[column]))) || invoiced(row));
    const count = rows.length - output[entity].length;
    if (count) logger.info('[tenant_export] leftovers of deleted records were left out', { entity, count });
  }
  for (const [entity, applies] of introduced) {
    for (const { column, targetTable, required } of AMP_ENTITY_REFERENCES[entity]) {
      if (required || !applies(column)) continue;
      let count = 0;
      for (const row of output[entity] ?? []) if (row[column] != null && !known(targetTable).has(String(row[column]))) { row[column] = null; count += 1; }
      if (count) logger.info('[tenant_export] links to deleted records were dropped', { entity, column, count });
    }
  }
}

/**
 * The named values a ticket and a client keep in a document of their own. Nothing declares these names: the
 * product, an integration or an API client wrote them, and each travels under its own.
 */
async function exportCustomFieldValues(trx: Knex.Transaction, own: ReturnType<typeof tenantDb>, rows: AmpPackageRows, exclude: WorkspaceExclude): Promise<void> {
  for (const [entity, { table, key, fields }] of Object.entries(CUSTOM_FIELD_DOCUMENTS)) {
    let tooLarge = 0;
    const page = (after?: string) => own.table(table).whereRaw(`jsonb_strip_nulls(${fields}) not in ('{}'::jsonb, 'null'::jsonb)`)
      .modify(query => { if (after) query.where(key, '>', after); }).orderBy(key).limit(1000).select(key, trx.raw(`${fields} as fields`));
    for (let records = await page(); records.length; records = await page(records.at(-1)![key])) for (const record of records) {
      for (const [name, value] of Object.entries(mapJsonReferences('properties', record.fields, workspaceId) as Record<string, unknown>)) {
        if (value === null) continue;
        const text = JSON.stringify(value);
        if (!name || Buffer.byteLength(name, 'utf8') > AMP_LIMITS.textBytes || Buffer.byteLength(text, 'utf8') > AMP_LIMITS.extensionJsonBytes || jsonDepth(value) > AMP_LIMITS.extensionJsonDepth) { tooLarge += 1; continue; }
        appendRow(rows, 'custom_field_values', { package_record_id: `${entity}-field:${rows.custom_field_values?.length ?? 0}`, entity_type: entity as AmpEntityType,
          entity_package_record_id: workspaceId(entity, record[key]), field_name: name, value_json: text });
      }
    }
    if (tooLarge) exclude('deferred', `${tooLarge} additional ${entity} value(s) exceeded the AMP limit and were left out; the records themselves travel.`, { code: 'CONTENT_TOO_LARGE', entity, count: tooLarge });
  }
}

/** A folder belongs to one record, and names it as a document link does. One whose record stays behind has nowhere to go. */
function nameFolderOwners(output: Record<string, Record<string, unknown>[]>, included: ReadonlyMap<string, ReadonlySet<string>>, exclude: WorkspaceExclude): void {
  const folders = output.document_folders ?? [];
  const kept = folders.flatMap((row): Record<string, unknown>[] => {
    if (row.target_id == null) return [{ ...row, target_type: null }];
    const target = TENANT_OWNER_DOCUMENT_TARGET_TYPES[String(row.target_type)];
    const id = target && workspaceId(target, row.target_id);
    return id && included.get(target)?.has(id) ? [{ ...row, target_type: target, target_id: id }] : [];
  });
  const left = folders.length - kept.length;
  if (left) exclude('deferred', `${left} document folder(s) of records that are not in this export were left out.`, { code: 'FOLDER_OWNER_UNAVAILABLE', count: left });
  const ids = new Set(kept.map(row => row.package_record_id));
  output.document_folders = kept.map(row => ids.has(row.parent_package_record_id) ? row : { ...row, parent_package_record_id: null });
}

export function reconcileWorkspaceReferences(rows: AmpPackageRows, exclude: WorkspaceExclude): void {
  const output = rows as Record<string, Record<string, unknown>[]>;
  for (;;) {
    const ids = new Map(Object.entries(output).map(([entity, records]) => [entity, new Set(records.map(row => String(row.package_record_id)))]));
    let removed = 0;
    for (const entity of AMP_ENTITY_TABLES) {
      output[entity] = (output[entity] ?? []).filter(row => {
        for (const edge of AMP_ENTITY_REFERENCES[entity]) {
          const column = edge.column, field = { required: edge.required, target: edge.targetTable };
          if (row[column] == null || !ids.get(field.target!)?.has(String(row[column]))) {
            if (field.required) { removed++; exclude('deferred', `${entity}: a required parent was excluded or unavailable.`, { code: 'PARENT_UNAVAILABLE', entity }); return false; }
            const financial = (AMP_BILLING_TABLES as readonly string[]).includes(entity)
              || (output.workspaces?.[0]?.extension_json && (entity === 'time_records' || entity === 'services' || field.target === 'services'));
            if (row[column] != null && (financial || field.target === 'files' || entity === 'people')) {
              exclude('deferred', `${entity}.${column}: a ${financial ? 'financial' : 'workspace'} reference was cleared; the record itself travels.`,
                { code: 'REFERENCE_CLEARED', entity, fields: column });
            }
            row[column] = null;
          }
        }
        return true;
      });
    }
    if (!removed) break;
  }
}

/**
 * The driver parses a SQL DATE at local midnight and a timestamp as an instant,
 * so which clock names its calendar day depends on the column, not on the AMP
 * field: local for a DATE, UTC for a timestamp.
 */
function exportedDate(value: unknown, columnType: string | undefined, kind: 'timestamp' | 'date'): string | null {
  if (columnType === 'date') {
    const day = calendarDateFromSqlDate(value);
    return kind === 'date' ? day : `${day}T00:00:00.000Z`;
  }
  return kind === 'date' ? timestamp(value)?.slice(0, 10) ?? null : timestamp(value);
}

function timestamp(value: unknown): string | null {
  return value == null ? null : (value instanceof Date ? value : new Date(String(value))).toISOString();
}
