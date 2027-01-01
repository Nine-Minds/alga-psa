import type { AssetTypeFieldKind } from '@alga-psa/types';
import { AMP_ENTITY_REFERENCES, type AmpAuxiliaryTable, type AmpEntityType } from '@alga-psa/migration-spec';
import { translateMigrationMessage } from './migrationMessages';
import {
  MIGRATION_UPLOAD_ERROR_CODES,
  type MigrationUploadErrorCode,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import {
  MIGRATION_FAILURE_CODES,
  type MigrationFailureCode,
} from '@alga-psa/jobs/lib/migrations/migrationFailure';
import type {
  MigrationEntityProgress,
  MigrationFieldOwnership,
  MigrationFieldResolution,
  MigrationJobState,
  MigrationMatchKey,
  MigrationOutcomeClaim,
  MigrationPlannedOutcome,
  MigrationPullSourceDescriptor,
  MigrationSkipProvenance,
  MigrationSourceOrigin,
  MigrationSourceType,
  TenantExportExclusion,
  TenantExportFailureCode,
  TenantExportLimitOverage,
  TenantExportProgress,
  TenantExportState,
  TenantImportBlocker,
  TenantImportFailedRecord,
  TenantImportFailureReason,
  TenantImportStage,
  TenantImportStop,
} from '@/lib/migrations/types';
import { FULL_TRANSFER_MINIMUM_MINOR } from '@/lib/migrations/types';
import type { ExportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { WITHHELD_AUDIT_GROUPS, parseWithheldGroups } from '@alga-psa/jobs/lib/migrations/auditEntryPolicy';
import type { TenantImportErrorCode } from '@/lib/migrations/tenantImportActions';
import type { TenantImportDifference } from '@alga-psa/jobs/lib/migrations/tenantImportAdmission';
import { LEFT_OUT_RECORD_LABELS, STAY_BEHIND_REASONS, UNCARRIED_DETAIL_LABELS, uncarriedArea } from '@alga-psa/jobs/lib/migrations/uncarriedRecords';

/** AMP minor version a full tenant transfer reads, for product copy. */
export const AMP_TRANSFER_VERSION = `2.${FULL_TRANSFER_MINIMUM_MINOR}`;

/** Visual tone + label for every migration job state. */
export interface MigrationStateBadge {
  label: string;
  variant: 'default' | 'default-muted' | 'success' | 'warning' | 'error' | 'info';
}

export const MIGRATION_STATE_BADGES: Record<MigrationJobState, MigrationStateBadge> = {
  connecting: { label: 'Connecting', variant: 'info' },
  pull_review: { label: 'Ready to pull', variant: 'warning' },
  pulling: { label: 'Pulling', variant: 'info' },
  uploaded: { label: 'Uploaded', variant: 'default-muted' },
  converting: { label: 'Converting', variant: 'info' },
  inspecting: { label: 'Inspecting', variant: 'info' },
  transfer_review: { label: 'Ready to review', variant: 'warning' },
  needs_configuration: { label: 'Needs configuration', variant: 'warning' },
  rejected: { label: 'Rejected', variant: 'error' },
  preflighting: { label: 'Preflight running', variant: 'info' },
  ready: { label: 'Ready to run', variant: 'success' },
  blocked: { label: 'Blocked', variant: 'error' },
  queued: { label: 'Queued', variant: 'info' },
  applying: { label: 'Applying', variant: 'info' },
  completed: { label: 'Completed', variant: 'success' },
  completed_with_errors: { label: 'Completed with errors', variant: 'warning' },
  failed: { label: 'Failed', variant: 'error' },
  cancelled: { label: 'Cancelled', variant: 'default-muted' },
};

export function migrationStateBadge(state: MigrationJobState, translate: MigrationTranslate): MigrationStateBadge {
  const badge = Object.hasOwn(MIGRATION_STATE_BADGES, state) ? MIGRATION_STATE_BADGES[state] : undefined;
  return badge ? { ...badge, label: translate(`importExport.migration.states.${state}`, { defaultValue: badge.label }) } : { label: state, variant: 'default' };
}

export interface MigrationProgressTotals {
  planned: number;
  applied: number;
  skipped: number;
  failed: number;
}

export function migrationProgressTotals(
  entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>>
): MigrationProgressTotals {
  const totals: MigrationProgressTotals = { planned: 0, applied: 0, skipped: 0, failed: 0 };
  for (const progress of Object.values(entityCounts)) {
    if (!progress) {
      continue;
    }
    totals.planned += progress.plannedCount;
    totals.applied += progress.appliedCount;
    totals.skipped += progress.skippedCount;
    totals.failed += progress.failedCount;
  }
  return totals;
}

/**
 * A finished job that created nothing but skipped rows — typically a re-import
 * of an identical package. It must not read as a plain successful completion.
 */
export function migrationCreatedNothing(
  state: MigrationJobState,
  entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>>
): boolean {
  const totals = migrationProgressTotals(entityCounts);
  return state === 'completed' && totals.applied === 0 && totals.skipped > 0;
}

const TENANT_IMPORT_BADGES: Record<TenantImportStage, MigrationStateBadge> = {
  checking: { label: 'Checking', variant: 'info' },
  review: { label: 'Ready to review', variant: 'warning' },
  not_fresh: { label: 'Workspace in use', variant: 'warning' },
  blocked: { label: 'Cannot be imported', variant: 'error' },
  failed: { label: 'Failed', variant: 'error' },
  running: { label: 'Importing', variant: 'info' },
  stopped: { label: 'Stopped', variant: 'warning' },
  confirm: { label: 'Waiting for you to confirm', variant: 'warning' },
  partial: { label: 'Imported in part', variant: 'warning' },
  complete: { label: 'Imported', variant: 'success' },
};

/** The badge of a job in the list and on its page. A whole-tenant import has stages of its own. */
export function migrationJobBadge(
  job: { state: MigrationJobState; entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>>; tenantImport?: TenantImportStage },
  translate: MigrationTranslate
): MigrationStateBadge {
  if (!job.tenantImport) return migrationOutcomeBadge(job.state, job.entityCounts, translate);
  const badge = TENANT_IMPORT_BADGES[job.tenantImport];
  return { ...badge, label: translate(`importExport.tenantImport.stages.${job.tenantImport}`, { defaultValue: badge.label }) };
}

/** The badge to show for a finished job, downgrading a create-nothing run. */
export function migrationOutcomeBadge(
  state: MigrationJobState,
  entityCounts: Partial<Record<AmpEntityType, MigrationEntityProgress>>,
  translate: MigrationTranslate
): MigrationStateBadge {
  if (migrationCreatedNothing(state, entityCounts)) {
    return {
      label: translate('importExport.migration.badges.nothingImported', {
        defaultValue: 'Nothing imported',
      }),
      variant: 'warning',
    };
  }
  return migrationStateBadge(state, translate);
}

export type MigrationTranslate = (
  key: string,
  options: { defaultValue: string; [name: string]: unknown }
) => string;

/**
 * How to describe this job's skipped records. Only claims "same package" when
 * the claiming mappings came from this package. Unclaimed rows can include
 * deferred prices, unmapped time and explicit operator skips.
 */
export function migrationSkipSentence(
  provenance: MigrationSkipProvenance | null,
  translate: MigrationTranslate
): string | null {
  if (!provenance || provenance.skippedCount === 0) {
    return null;
  }
  if (provenance.allSamePackage) {
    return translate('importExport.migration.results.skippedSamePackage', {
      defaultValue: 'Skipped records were already migrated by an earlier run of the same package.',
    });
  }
  if (!provenance.entries.length || provenance.entries.some(entry =>
    !entry.migrationJobId || !entry.sourceFileName || entry.samePackage
  )) {
    return translate('importExport.migration.results.skippedDetails', {
      defaultValue: 'Review skipped records in the results table.',
    });
  }
  const packageNames = provenance.entries.map(entry => entry.sourceFileName);
  return translate('importExport.migration.results.skippedOtherPackage', {
    defaultValue:
      'Skipped records were matched to entities created by an earlier migration of a different package: {{packages}}.',
    packages: [...new Set(packageNames)].join(', '),
  });
}

/** The origin label for one skipped record in the outcome table. */
export function migrationClaimLabel(
  claim: MigrationOutcomeClaim | null,
  translate: MigrationTranslate
): string | null {
  if (!claim) {
    return null;
  }
  if (claim.matchReason === 'sku_match') {
    return translate('importExport.migration.results.matchedBySku', {
      defaultValue: 'Matched existing product by SKU',
    });
  }
  if (claim.samePackage) {
    return translate('importExport.migration.results.claimedBySamePackage', {
      defaultValue: 'Already migrated by this package',
    });
  }
  if (claim.sourceFileName) {
    return translate('importExport.migration.results.claimedByOtherPackage', {
      defaultValue: 'Already migrated by {{file}}',
      file: claim.sourceFileName,
    });
  }
  return translate('importExport.migration.results.claimedByExistingEntity', {
    defaultValue: 'Matched to an existing entity',
  });
}

export const MIGRATION_ENTITY_LABELS = {
  organizations: 'Organizations',
  locations: 'Locations',
  contacts: 'Contacts',
  tickets: 'Tickets',
  ticket_comments: 'Ticket comments',
  assets: 'Assets',
  contracts: 'Contracts',
  time_entries: 'Ticket time entries',
  products: 'Products',
  catalog_prices: 'Catalog prices',
  vendor_products: 'Vendor price list',
  checkouts: 'Checkouts',
  licenses: 'Licenses',
  stock_locations: 'Stock locations',
  product_stock: 'Product stock',
  people: 'People',
  work_boards: 'Boards',
  work_statuses: 'Statuses',
  work_priorities: 'Priorities',
  projects: 'Projects',
  project_phases: 'Project phases',
  project_states: 'Project statuses',
  work_items: 'Tasks',
  work_dependencies: 'Task dependencies',
  work_checklists: 'Task checklists',
  work_messages: 'Task comments',
  work_reactions: 'Task reactions',
  time_periods: 'Time periods',
  time_sheets: 'Timesheets',
  time_records: 'Time entries',
  time_comments: 'Timesheet comments',
  calendar_entries: 'Calendar entries',
  interactions: 'Interactions',
  appointments: 'Appointments',
  meetings: 'Meetings',
  document_types: 'Document types',
  documents: 'Documents',
  document_revisions: 'Document revisions',
  document_text: 'Document text',
  document_blocks: 'Document blocks',
  knowledge_articles: 'Knowledge base articles',
  knowledge_article_clients: 'Knowledge base article client restrictions',
  knowledge_relations: 'Knowledge article relations',
  workflow_definitions: 'Workflow definitions',
  workflow_versions: 'Workflow versions',
  workflow_forms: 'Workflow forms',
  workflow_form_schemas: 'Workflow form schemas',
  workflow_task_types: 'Workflow task types',
  workflow_tasks: 'Workflow tasks',
  workflow_history: 'Workflow history',
  teams: 'Teams',
  roles: 'Roles',
  permissions: 'Permissions',
  ticket_checklists: 'Ticket checklists',
  ticket_reactions: 'Ticket reactions',
  business_calendars: 'Business calendars',
  business_hours: 'Business hours',
  holidays: 'Holidays',
  service_policies: 'Service policies',
  service_targets: 'Service targets',
  time_change_requests: 'Time entry change requests',
  availability: 'Availability',
  availability_exceptions: 'Availability exceptions',
  document_folders: 'Document folders',
  knowledge_reviewers: 'Knowledge article reviewers',
  knowledge_templates: 'Knowledge article templates',
  files: 'Files',
  meeting_artifacts: 'Meeting artifacts',
  document_links: 'Document links',
  interaction_kinds: 'Interaction types',
  service_types: 'Service types',
  services: 'Services',
  team_memberships: 'Team memberships',
  person_roles: 'User roles',
  role_grants: 'Role permissions',
  calendar_assignees: 'Calendar assignees',
  working_hours: 'Working hours',
  project_ticket_links: 'Project ticket links',
  conversation_threads: 'Conversation threads',
  conversation_files: 'Conversation files',
  workspaces: 'Workspaces',
  work_categories: 'Categories',
  ticket_assignments: 'Ticket assignments',
  work_assignments: 'Task assignments',
  checklist_templates: 'Checklist templates',
  checklist_template_items: 'Checklist template items',
  checklist_rules: 'Checklist rules',
  time_rules: 'Time period rules',
  asset_kinds: 'Asset types',
  asset_workstations: 'Workstation assets',
  asset_servers: 'Server assets',
  asset_network_devices: 'Network device assets',
  asset_printers: 'Printer assets',
  asset_mobile_devices: 'Mobile device assets',
  software: 'Software',
  software_installations: 'Software installations',
  asset_facts: 'Asset facts',
  asset_changes: 'Asset changes',
  asset_relationships: 'Asset relationships',
  asset_service_records: 'Asset service records',
  asset_maintenance_rules: 'Asset maintenance rules',
  asset_maintenance_records: 'Asset maintenance records',
  asset_maintenance_occurrences: 'Asset maintenance occurrences',
  asset_documents: 'Asset documents',
  asset_tickets: 'Asset tickets',
  contact_phone_labels: 'Contact phone labels',
  contact_email_labels: 'Contact email labels',
  contact_phones: 'Contact phone numbers',
  contact_emails: 'Contact email addresses',
  historical_people: 'Historical people',
  work_severities: 'Severities',
  work_urgencies: 'Urgencies',
  work_impacts: 'Impacts',
  work_activity: 'Ticket activity',
  handoff_activity: 'Handoff activity',
  asset_links: 'Asset links',
  time_period_kinds: 'Time period types',
  service_policy_settings: 'Service policy settings',
  service_policy_alerts: 'Service policy alerts',
  service_categories: 'Service categories',
  document_folder_rules: 'Document folder rules',
  billing_contracts: 'Billing contracts',
  client_contracts: 'Client contracts',
  contract_lines: 'Contract lines',
  contract_line_services: 'Contract line services',
  contract_line_service_configs: 'Contract line service configuration',
  tax_regions: 'Tax regions',
  tax_rates: 'Tax rates',
  tax_rate_components: 'Tax rate components',
  price_books: 'Price books',
  service_prices: 'Service prices',
  client_billing_cycles: 'Client billing cycles',
  client_billing_settings: 'Client billing settings',
  invoices: 'Invoices',
  invoice_charges: 'Invoice charges',
  invoice_charge_details: 'Invoice charge details',
  quotes: 'Quotes',
  quote_items: 'Quote items',
  billing_profiles: 'Billing profiles',
  invoice_payments: 'Invoice payments',
  financial_transactions: 'Financial transactions',
  credits: 'Credits',
  credit_allocations: 'Credit allocations',
  client_tax_settings: 'Client tax settings',
  client_tax_rates: 'Client tax rates',
  recurring_periods: 'Recurring service periods',
  usage_records: 'Usage records',
  invoice_usage_links: 'Invoice usage links',
  invoice_time_links: 'Invoice time links',
  payment_terms: 'Payment terms',
  units_of_measure: 'Units of measure',
  service_mode_prices: 'Service prices by billing mode',
  labor_cost_rates: 'Labor cost rates',
  contract_price_schedules: 'Contract price schedules',
  invoice_charge_fixed_details: 'Fixed-fee invoice details',
  invoice_notes: 'Invoice notes',
  quote_activities: 'Quote activity',
  quote_decisions: 'Quote decisions',
  hour_blocks: 'Prepaid hour blocks',
  hour_block_allocations: 'Prepaid hours used',
  hour_block_services: 'Services covered by prepaid hours',
  hour_block_history: 'Prepaid hour block history',
  project_billing_configs: 'Project billing settings',
  project_billing_entries: 'Project billing milestones',
  project_billing_caps: 'Project billing caps',
  project_phase_rates: 'Project phase rates',
  ticket_fixed_fees: 'Fixed-fee ticket services',
  suppliers: 'Vendors',
  supplier_items: 'Vendor price list entries',
  inventory_locations: 'Stock locations',
  inventory_settings: 'Product stock settings',
  kit_components: 'Kit components',
  inventory_levels: 'Stock levels',
  inventory_units: 'Serialized stock items',
  inventory_movements: 'Stock movements',
  inventory_transfers: 'Stock transfers',
  inventory_transfer_lines: 'Stock transfer lines',
  inventory_counts: 'Stock counts',
  inventory_count_lines: 'Stock count lines',
  returns: 'Vendor returns (RMA)',
  return_events: 'Vendor return history',
  staging_lines: 'Project staging items',
  staging_containers: 'Project staging boxes',
  staging_container_items: 'Contents of staging boxes',
  purchase_orders: 'Purchase orders',
  purchase_order_lines: 'Purchase order lines',
  purchase_order_costs: 'Freight and other purchase costs',
  supplier_bills: 'Vendor bills',
  supplier_bill_lines: 'Vendor bill lines',
  sales_orders: 'Sales orders',
  sales_order_lines: 'Sales order lines',
  ticket_materials: 'Ticket materials',
  project_materials: 'Project materials',
  invoice_layouts: 'Invoice layouts',
  invoice_layout_assignments: 'Default invoice layouts',
  invoice_layout_sections: 'Invoice layout sections',
  invoice_layout_blocks: 'Invoice layout blocks',
  invoice_layout_rules: 'Invoice layout rules',
  quote_layouts: 'Quote layouts',
  quote_layout_assignments: 'Default quote layouts',
  contract_buckets: 'Contract hour buckets',
  contract_bucket_services: 'Services that draw from hour buckets',
  prepaid_block_terms: 'Prepaid block settings',
  prepaid_block_issuances: 'Prepaid block purchases',
  contract_service_defaults: 'Contract line service defaults',
  unit_pricing_revisions: 'Unit quantity and price changes',
  assignment_unit_pricing_revisions: 'Unit quantity and price changes for one client',
  unit_pricing_revision_history: 'History of unit changes',
  unit_adjustments: 'Mid-period unit adjustments',
  unit_adjustment_segments: 'Steps of mid-period unit adjustments',
  service_rate_tiers: 'Service rate tiers',
  usage_period_totals: 'Usage totals by period',
  usage_measurement_revisions: 'Usage measurement changes',
  bucket_usage: 'Hour bucket usage',
  discounts: 'Discounts',
  contract_line_discounts: 'Contract line discounts',
  contract_discount_assignments: 'Contract discounts',
  tax_holidays: 'Tax holidays',
  tax_thresholds: 'Tax thresholds',
  tax_composites: 'Parts of combined tax rates',
  external_tax_imports: 'Imported external tax records',
  billing_profile_contacts: 'Billing profile contacts',
  portal_billing_profile_access: 'Portal access to billing profiles',
  tags: 'Tags',
  tag_links: 'Tagged records',
  tag_display_rules: 'Tag display rules',
  tag_references: 'Settings that use a tag',
  invoice_custom_fields: 'Invoice custom fields',
  attribute_definitions: 'Attribute definitions',
  contract_templates: 'Contract templates',
  contract_template_lines: 'Contract template lines',
  contract_template_line_terms: 'Billing terms of contract template lines',
  contract_template_line_services: 'Contract template line services',
  contract_template_service_configs: 'Contract template service configuration',
  contract_template_service_fixed_configs: 'Fixed-fee settings of contract template services',
  contract_template_service_hourly_configs: 'Hourly settings of contract template services',
  contract_template_service_usage_configs: 'Usage settings of contract template services',
  contract_template_service_bucket_configs: 'Included hours of contract template services',
  contract_template_line_fixed_configs: 'Fixed-fee settings of contract template lines',
  contract_template_buckets: 'Contract template hour buckets',
  contract_template_bucket_services: 'Services that draw from template hour buckets',
  contract_template_prepaid_blocks: 'Contract template prepaid blocks',
  contract_template_service_defaults: 'Contract template service defaults',
  contract_template_legacy_services: 'Services of older contract templates',
  contract_template_price_schedules: 'Contract template price schedules',
  contract_template_price_sets: 'Further currencies of contract templates',
  contract_template_prices: 'Contract template prices in further currencies',
  contract_template_discount_copies: 'Default discounts already added to contracts',
  contract_line_presets: 'Contract line presets',
  contract_line_preset_services: 'Contract line preset services',
  contract_line_preset_fixed_configs: 'Fixed-fee settings of contract line presets',
  contract_line_preset_prepaid_blocks: 'Prepaid blocks of contract line presets',
  marketplace_supplier_offers: 'Marketplace supplier offers',
  marketplace_offer_costs: 'Costs of marketplace supplier offers',
  marketplace_pricing_policies: 'Marketplace pricing policies',
  marketplace_pricing_policy_versions: 'Versions of marketplace pricing policies',
  marketplace_pricing_assignments: 'Marketplace pricing rules of products and contracts',
  marketplace_pricing_decisions: 'Marketplace price calculations',
  marketplace_pricing_publications: 'Published marketplace prices',
  marketplace_quantity_links: 'Marketplace quantity links of contracts',
  marketplace_pricing_review_issues: 'Marketplace pricing issues',
  marketplace_reconciliation_issues: 'Marketplace billing issues',
  marketplace_reconciliation_issue_events: 'History of marketplace billing issues',
  marketplace_invoice_evidence: 'Marketplace costs and margins of invoices',
  marketplace_invoice_evidence_segments: 'Marketplace cost and margin lines of invoices',
  marketplace_renewal_rules: 'Marketplace renewal window rules',
  audit_entries: 'Audit log entries',
} satisfies Record<AmpEntityType, string>;

/**
 * The auxiliary tables of a package are rows too — a declared inventory
 * attribute is the tenant's own data — and an export's record counts name them.
 * Without a label they rendered as raw snake_case beside translated entity
 * names on every screen.
 */
export const MIGRATION_AUXILIARY_LABELS = {
  external_identifiers: 'Source identifiers',
  custom_field_values: 'Custom field values',
  package_diagnostics: 'Package notes',
  attachments: 'Attachments',
  exclusions: 'Exclusions',
  protected_files: 'Files from named conversations',
} satisfies Record<AmpAuxiliaryTable, string>;

export function recordTypeLabel(type: string, t: MigrationTranslate): string {
  return type === 'attachments'
    ? t('importExport.migration.selection.attachments', { defaultValue: 'Attachments' })
    : migrationEntityLabel(type, t);
}

export function migrationEntityLabel(entityType: string, translate: MigrationTranslate): string {
  const label = Object.hasOwn(MIGRATION_ENTITY_LABELS, entityType)
    ? MIGRATION_ENTITY_LABELS[entityType as AmpEntityType]
    : Object.hasOwn(MIGRATION_AUXILIARY_LABELS, entityType)
      ? MIGRATION_AUXILIARY_LABELS[entityType as AmpAuxiliaryTable]
      : undefined;
  return label ? translate(`importExport.migration.entities.${entityType}`, { defaultValue: label }) : entityType;
}

/** Job-lifecycle steps shown in the detail stepper. */
export const MIGRATION_STEPS = ['inspect', 'configure', 'preflight', 'run', 'results'] as const;
export type MigrationStep = (typeof MIGRATION_STEPS)[number];

export const MIGRATION_STEP_LABELS: Record<MigrationStep, string> = {
  inspect: 'Inspect',
  configure: 'Configure',
  preflight: 'Preflight',
  run: 'Run',
  results: 'Results',
};

/**
 * The step a job's state puts it on. `rejected` has no step — the detail view
 * renders a rejection panel instead of the stepper.
 */
export function migrationStepForState(state: MigrationJobState): MigrationStep | null {
  switch (state) {
    // A pull precedes the package the stepper describes: the job page shows the
    // pull section instead, as it does for a rejection.
    case 'connecting':
    case 'pull_review':
    case 'pulling':
    case 'transfer_review':
      return null;
    case 'uploaded':
    case 'converting':
    case 'inspecting':
      return 'inspect';
    case 'needs_configuration':
      return 'configure';
    case 'preflighting':
    case 'blocked':
    case 'ready':
      return 'preflight';
    case 'queued':
    case 'applying':
      return 'run';
    case 'completed':
    case 'completed_with_errors':
    case 'failed':
    case 'cancelled':
      return 'results';
    case 'rejected':
      return null;
  }
}

/** Steps the operator may open for a job in the given state. */
export function migrationStepsAvailable(state: MigrationJobState): MigrationStep[] {
  switch (state) {
    case 'connecting':
    case 'pull_review':
    case 'pulling':
    case 'transfer_review':
      return [];
    case 'uploaded':
    case 'converting':
    case 'inspecting':
      return ['inspect'];
    case 'needs_configuration':
    case 'preflighting':
    case 'blocked':
    case 'ready':
      return ['configure', 'preflight'];
    case 'queued':
    case 'applying':
      return ['run'];
    case 'failed':
      return ['configure', 'preflight', 'results'];
    case 'completed':
    case 'completed_with_errors':
    case 'cancelled':
      return ['results'];
    case 'rejected':
      return [];
  }
}

/**
 * Does the job page belong to the pull rather than to the package?
 *
 * The three states before `uploaded` are the pull's, and so is a pull that
 * failed or was cancelled *before it finished* — the cause and **Try again**
 * are what the operator came for. What decides the last case is the pull's own
 * phase and not the job's state: the pull leaves its record behind for good, so
 * a conversion that failed afterwards is `failed` with a pull record too, and
 * belongs to the panels that can explain it.
 */
export function isMigrationPullStage(details: {
  sourceOrigin?: MigrationSourceOrigin | null;
  state: MigrationJobState;
  pullProgress?: { phase?: string } | null;
}): boolean {
  if (details.sourceOrigin !== 'pull') return false;
  if (['connecting', 'pull_review', 'pulling'].includes(details.state)) return true;
  if (details.state !== 'failed' && details.state !== 'cancelled') return false;
  return Boolean(details.pullProgress) && details.pullProgress?.phase !== 'stored';
}

/** States that change on their own and therefore warrant polling. */
export function isMigrationStateTransient(state: MigrationJobState): boolean {
  // `pull_review` is not here: it waits for the operator, like
  // `needs_configuration`, and polling it would refresh a form being filled in.
  return ['connecting', 'pulling', 'uploaded', 'converting', 'inspecting', 'preflighting', 'queued', 'applying'].includes(state);
}

/** Trigger a browser download of in-memory text (CSV/JSON report exports). */
export function downloadTextFile(fileName: string, contents: string, mimeType: string): void {
  const blob = new Blob([contents], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function migrationIntlLocale(locale: string): string {
  return ({ es: 'es-419', pt: 'pt-BR', xx: 'en', yy: 'en' } as Record<string, string>)[locale] ?? locale;
}

export function formatMigrationTimestamp(value: string | null | undefined, locale: string): string {
  if (!value) {
    return '—';
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleString(migrationIntlLocale(locale));
}

const DATE_ONLY_SINCE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A `since` option is either the calendar date the operator picked in the date
 * input or a timestamp (the CLI accepts one). A calendar date is shown as that
 * date and nothing else: `new Date('2025-01-01')` is UTC midnight, so handing
 * it to `formatMigrationTimestamp` in a browser behind UTC names the day
 * before — the review step's input said January 1 and the summary of the very
 * same pull said December 31, 7:00 PM. The date is read back in UTC, which is
 * the zone it was written in, so the summary repeats the operator's choice.
 */
export function formatMigrationSince(value: string | null | undefined, locale: string): string {
  if (!value) {
    return '—';
  }
  if (!DATE_ONLY_SINCE.test(value)) {
    return formatMigrationTimestamp(value, locale);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleDateString(migrationIntlLocale(locale), { timeZone: 'UTC' });
}

/** File sizes use the same binary scale as storage limits, with localized units. */
export function formatMigrationBytes(bytes: number, locale: string): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'];
  const exponent = bytes === 0 ? 0 : Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024))));
  return new Intl.NumberFormat(migrationIntlLocale(locale), {
    style: 'unit', unit: units[exponent], unitDisplay: 'short', maximumFractionDigits: 2,
  }).format(bytes / 1024 ** exponent);
}

/** A count as the reader's locale groups it: 1,200,000 rather than 1200000. */
export function formatMigrationCount(value: number, locale: string): string {
  const intlLocale = ({ es: 'es-419', pt: 'pt-BR', xx: 'en', yy: 'en' } as Record<string, string>)[locale] ?? locale;
  return value.toLocaleString(intlLocale);
}

const MIGRATION_ACTION_ERRORS: Record<string, { key: string; defaultValue: string }> = {
  'No authenticated user found': {
    key: 'importExport.migration.errors.notAuthenticated',
    defaultValue: 'No authenticated user found.',
  },
  'Permission denied for imports & exports': {
    key: 'importExport.migration.errors.permissionDenied',
    defaultValue: 'You do not have permission to import or export data.',
  },
  'Permission denied: service:create is required for new catalog items.': {
    key: 'importExport.migration.errors.catalogCreatePermissionDenied',
    defaultValue: 'You need permission to create catalog items to run this import.',
  },
  'Permission denied: billing:read is required to download prices.': {
    key: 'importExport.migration.errors.pricesPermissionDenied',
    defaultValue: 'You need permission to view billing to download prices.',
  },
  'Missing attachment exclusion report page.': {
    key: 'importExport.migration.preflight.errors.downloadExclusions',
    defaultValue: 'Failed to download the excluded files CSV.',
  },
  'No tenant found': {
    key: 'importExport.migration.errors.noTenant',
    defaultValue: 'No tenant found.',
  },
  'Migration job not found': {
    key: 'importExport.migration.errors.jobNotFound',
    defaultValue: 'Migration job not found.',
  },
  'Only a job with a clean preflight can run. Preflight it first.': {
    key: 'importExport.migration.errors.cleanPreflightRequired',
    defaultValue: 'Only a job with a clean preflight can run. Preflight it first.',
  },
  'Migration job scheduling completed without returning a job id.': {
    key: 'importExport.migration.errors.schedulingFailed',
    defaultValue: 'Migration job scheduling completed without returning a job id.',
  },
  'All reconciliation conflicts must be resolved before running the migration.': {
    key: 'importExport.migration.errors.unresolvedConflicts',
    defaultValue: 'All reconciliation conflicts must be resolved before running the migration.',
  },
  'Staged migration record not found': {
    key: 'importExport.migration.errors.stagedRecordNotFound',
    defaultValue: 'Staged migration record not found.',
  },
  'Invalid conflict resolution.': {
    key: 'importExport.migration.errors.invalidConflictResolution',
    defaultValue: 'Invalid conflict resolution.',
  },
  'Export not found': {
    key: 'importExport.export.errors.notFound',
    defaultValue: 'Export not found.',
  },
  'An export is already running for this tenant. Wait for it to finish, or cancel it first.': {
    key: 'importExport.export.errors.slotTaken',
    defaultValue: 'An export is already running for this tenant. Wait for it to finish, or cancel it first.',
  },
  'Choose at least one export format.': {
    key: 'importExport.export.errors.noFormat',
    defaultValue: 'Choose at least one export format.',
  },
  'Export scheduling completed without returning a job id.': {
    key: 'importExport.export.errors.schedulingFailed',
    defaultValue: 'Export scheduling completed without returning a job id.',
  },
};

/** Keep error state untranslated so existing errors follow locale changes. */
export interface MigrationDisplayError {
  error?: unknown;
  key: string;
  defaultValue: string;
  values?: Record<string, unknown>;
}

export function migrationDisplayErrorMessage(error: MigrationDisplayError, translate: MigrationTranslate): string {
  const fallback = translate(error.key, { defaultValue: error.defaultValue, ...error.values });
  const reportDownload = error.key === 'importExport.migration.preflight.errors.downloadPrices'
    || error.key === 'importExport.migration.preflight.errors.downloadExclusions';
  // Export surfaces never show unknown exception text either.
  const exportSurface = error.key.startsWith('importExport.export.');
  return migrationErrorMessage(error.error, fallback, translate, !reportDownload && !exportSurface);
}

const MASKED_SERVER_ERROR = /^(Minified React error #\d+|An error occurred in the Server Components render)/;

/**
 * Production builds replace a thrown server error with a placeholder and a
 * digest. The digest is the only useful part: it finds the server log line.
 */
function maskedServerErrorReference(error: Error): string | null | undefined {
  const digest = (error as { digest?: unknown }).digest;
  if (typeof digest === 'string' && digest.length > 0) return digest;
  return MASKED_SERVER_ERROR.test(error.message) ? null : undefined;
}

/** Preserve unknown diagnostics by default. Report downloads and exports can surface raw errors. */
export function migrationErrorMessage(error: unknown, fallback: string, translate: MigrationTranslate, showUnknown = true): string {
  if (!(error instanceof Error) || !error.message) return fallback;
  const reference = maskedServerErrorReference(error);
  if (reference !== undefined) {
    const detail = reference
      ? translate('importExport.migration.errors.serverNoDetailsReference', {
          defaultValue: 'The server could not complete the request and returned no details. Try again in a moment. If it keeps happening, give support the reference {{reference}}.',
          reference,
        })
      : translate('importExport.migration.errors.serverNoDetails', {
          defaultValue: 'The server could not complete the request and returned no details. Try again in a moment.',
        });
    return `${fallback} ${detail}`;
  }
  if (error.message.startsWith('AMP_PERMISSION_DENIED:')) return translateMigrationMessage(error.message, translate);
  const copy = Object.hasOwn(MIGRATION_ACTION_ERRORS, error.message) ? MIGRATION_ACTION_ERRORS[error.message] : undefined;
  if (copy) return translate(copy.key, { defaultValue: copy.defaultValue });
  const stateErrors = [
    { pattern: /^Configuration cannot change while the job is (\w+)\.$/, key: 'configurationState', defaultValue: 'Configuration cannot change while the job is {{state}}.' },
    { pattern: /^Job in state (\w+) cannot be preflighted\.$/, key: 'preflightState', defaultValue: 'A job in state {{state}} cannot be preflighted.' },
    { pattern: /^Job in state (\w+) cannot be cancelled\.$/, key: 'cancelState', defaultValue: 'A job in state {{state}} cannot be cancelled.' },
    { pattern: /^Conflict resolutions cannot change while the job is (\w+)\.$/, key: 'conflictResolutionState', defaultValue: 'Conflict resolutions cannot change while the job is {{state}}.' },
    { pattern: /^Field overrides cannot change while the job is (\w+)\.$/, key: 'fieldOverrideState', defaultValue: 'Field overrides cannot change while the job is {{state}}.' },
  ];
  for (const entry of stateErrors) {
    const match = error.message.match(entry.pattern);
    if (match && Object.hasOwn(MIGRATION_STATE_BADGES, match[1])) {
      return translate(`importExport.migration.errors.${entry.key}`, { defaultValue: entry.defaultValue, state: migrationStateBadge(match[1] as MigrationJobState, translate).label });
    }
  }
  const exportState = error.message.match(/^An export that is (\w+) cannot be cancelled\.$/);
  if (exportState && Object.hasOwn(TENANT_EXPORT_STATE_BADGES, exportState[1])) {
    return translate('importExport.export.errors.cancelState', {
      defaultValue: 'An export that is {{state}} cannot be cancelled.',
      state: exportStateBadge(exportState[1] as TenantExportState, translate).label,
    });
  }
  return showUnknown ? error.message : fallback;
}

const BUILTIN_ASSET_TYPE_NAMES: Record<string, string> = {
  workstation: 'Workstation',
  network_device: 'Network Device',
  server: 'Server',
  mobile_device: 'Mobile Device',
  printer: 'Printer',
  unknown: 'Unknown',
};

/** Reuse msp/assets copy only for unchanged seeded names, preserving tenant names. */
export function migrationAssetTypeLabel(
  assetType: { slug: string; name: string; isBuiltin: boolean },
  translate: MigrationTranslate
): string {
  if (!assetType.isBuiltin || !Object.hasOwn(BUILTIN_ASSET_TYPE_NAMES, assetType.slug)
    || assetType.name !== BUILTIN_ASSET_TYPE_NAMES[assetType.slug]) return assetType.name;
  return translate(`quickAddAsset.assetTypes.${assetType.slug}`, { defaultValue: assetType.name });
}

export interface MigrationUploadErrorCopy {
  /** i18n key in the `msp/settings` namespace. */
  key: string;
  /** English default, used when the key is missing. */
  defaultValue: string;
}

/**
 * i18n copy for every code the migration upload routes may return. Kept next to
 * the closed code set so a new code cannot be added without user-facing copy.
 */
const MIGRATION_UPLOAD_ERROR_COPY: Record<MigrationUploadErrorCode, MigrationUploadErrorCopy> = {
  AMP_CW_FILES_INVALID: {
    key: 'importExport.migration.errors.cwFilesInvalid',
    defaultValue: 'Select the ConnectWise CSV files for the selected record types. Use the documented filenames and check that no file is empty.',
  },
  AMP_CW_FEED_MISSING: {
    key: 'importExport.migration.errors.mspFeedMissing',
    defaultValue: 'Missing feeds: {{files}}. Add these files and select the complete set again.',
  },
  AMP_CW_FEED_DUPLICATE: {
    key: 'importExport.migration.errors.mspFeedDuplicate',
    defaultValue: 'Duplicate feeds: {{files}}. Select only one file per feed, even when formats differ.',
  },
  AMP_CW_FEED_UNKNOWN: {
    key: 'importExport.migration.errors.cwFeedUnknown',
    defaultValue: 'Unrecognized files: {{files}}. Use only the listed ConnectWise CSV filenames.',
  },
  AMP_HALO_FILES_INVALID: {
    key: 'importExport.migration.errors.haloFilesInvalid',
    defaultValue: 'Select the non-empty CSV files of one HaloPSA pull together, with their original filenames.',
  },
  AMP_HALO_FEED_MISSING: {
    key: 'importExport.migration.errors.mspFeedMissing',
    defaultValue: 'Missing feeds: {{files}}. Add these files and select the complete set again.',
  },
  AMP_HALO_FEED_DUPLICATE: {
    key: 'importExport.migration.errors.mspFeedDuplicate',
    defaultValue: 'Duplicate feeds: {{files}}. Select only one file per feed, even when formats differ.',
  },
  AMP_HALO_FEED_UNKNOWN: {
    key: 'importExport.migration.errors.haloFeedUnknown',
    defaultValue: 'Unrecognized files: {{files}}. Use only the CSV files a HaloPSA pull writes.',
  },
  AMP_MSP_ACCOUNT_INVALID: {
    key: 'importExport.migration.errors.mspAccountInvalid',
    defaultValue: 'Use 1–80 letters, digits, dots, underscores or hyphens, starting with a letter or digit.',
  },
  AMP_MSP_FILES_INVALID: {
    key: 'importExport.migration.errors.mspFilesInvalid',
    defaultValue: 'Select non-empty MSP Manager files with their original names for the selected record types, or one XLSX workbook with the required sheets.',
  },
  AMP_MSP_FEED_MISSING: {
    key: 'importExport.migration.errors.mspFeedMissing',
    defaultValue: "Missing feeds: {{files}}. Add these files and select the complete set again.",
  },
  AMP_MSP_FEED_DUPLICATE: {
    key: 'importExport.migration.errors.mspFeedDuplicate',
    defaultValue: "Duplicate feeds: {{files}}. Select only one file per feed, even when formats differ.",
  },
  AMP_MSP_FEED_UNKNOWN: {
    key: 'importExport.migration.errors.mspFeedUnknown',
    defaultValue: "Unrecognized files: {{files}}. Use only the listed feeds with their original filenames.",
  },
  AMP_SNIPEIT_FILES_INVALID: {
    key: 'importExport.migration.errors.snipeItFilesInvalid',
    defaultValue: 'Select non-empty Snipe-IT JSON export files (including hardware.json).',
  },
  AMP_SNIPEIT_FEED_MISSING: {
    key: 'importExport.migration.errors.snipeItFeedMissing',
    defaultValue: 'Missing required Snipe-IT feed(s): {{files}}.',
  },
  AMP_SNIPEIT_FEED_DUPLICATE: {
    key: 'importExport.migration.errors.snipeItFeedDuplicate',
    defaultValue: 'Duplicate Snipe-IT feeds: {{files}}. Select only one file per feed.',
  },
  AMP_SNIPEIT_FEED_UNKNOWN: {
    key: 'importExport.migration.errors.snipeItFeedUnknown',
    defaultValue: 'Unrecognized Snipe-IT files: {{files}}. Use only the documented Snipe-IT JSON filenames.',
  },
  AMP_SNIPEIT_URL_INVALID: {
    key: 'importExport.migration.errors.snipeItUrlInvalid',
    defaultValue: 'Enter a valid Snipe-IT http:// or https:// base URL without embedded credentials.',
  },
  AMP_SNIPEIT_URL_UNSAFE: {
    key: 'importExport.migration.errors.snipeItUrlUnsafe',
    defaultValue: 'That Snipe-IT URL is not publicly reachable or attempted a redirect. Use the canonical public Snipe-IT URL.',
  },
  AMP_SNIPEIT_TOKEN_MISSING: {
    key: 'importExport.migration.errors.snipeItTokenMissing',
    defaultValue: 'Enter a Snipe-IT API token to pull data.',
  },
  AMP_SNIPEIT_AUTH_FAILED: {
    key: 'importExport.migration.errors.snipeItAuthFailed',
    defaultValue: 'Snipe-IT rejected the API token. Verify the token and its read permissions.',
  },
  AMP_SNIPEIT_RATE_LIMITED: {
    key: 'importExport.migration.errors.snipeItRateLimited',
    defaultValue: 'Snipe-IT rate-limited the pull request. Wait a moment and try again.',
  },
  AMP_SNIPEIT_PULL_FAILED: {
    key: 'importExport.migration.errors.snipeItPullFailed',
    defaultValue: 'Could not pull data from Snipe-IT. Check the base URL, connectivity, and API token.',
  },

  IMPORT_EXPORT_PERMISSION_DENIED: {
    key: 'importExport.migration.errors.permissionDenied',
    defaultValue: 'You do not have permission to import or export data.',
  },
  AMP_SPREADSHEET_INVALID: {
    key: 'importExport.migration.errors.invalidSpreadsheet',
    defaultValue: 'That spreadsheet could not be read. Check that it is a valid CSV or XLSX file and try again.',
  },
  AMP_SPREADSHEET_MAPPING_INVALID: {
    key: 'importExport.migration.errors.spreadsheetMappingInvalid',
    defaultValue: 'The columns could not be matched to fields. Check that every required field has a column, then upload the file again.',
  },
  PRICE_BOOK_INVALID: {
    key: 'importExport.migration.errors.priceBookInvalid',
    defaultValue: 'The price book could not be created. Check its name, that its effective date is today or later, and that the name is not already used with another date.',
  },
  PRICE_BOOK_PERMISSION_DENIED: {
    key: 'importExport.migration.errors.priceBookPermissionDenied',
    defaultValue: 'You need permission to view billing to import a price book.',
  },
  TENANT_IMPORT_ACTIVE: {
    key: 'importExport.migration.errors.tenantImportActive',
    defaultValue: 'A full import into this workspace is not finished. Open it under Settings > Import/export > Imports to resume or confirm it, then start another import.',
  },
  AMP_NOT_SQLITE: {
    key: 'importExport.migration.errors.notAmpPackage',
    defaultValue: 'That file is not an AMP package. Upload a .amp file.',
  },
  AMP_UNSUPPORTED_FORMAT: {
    key: 'importExport.migration.errors.unsupportedAmpFormat',
    defaultValue: 'This package uses an older AMP format (a bare SQLite file, AMP 1.x), which is no longer supported. Export it again as an AMP 2 package.',
  },
  // The caller supplies {{megabytes}}.
  AMP_LIMIT_EXCEEDED: {
    key: 'importExport.migration.errors.tooLarge',
    defaultValue: 'Migration packages must be {{megabytes}} MB or smaller.',
  },
  // The caller supplies {{files}}.
  AMP_SOURCE_FILES_UNKNOWN: {
    key: 'importExport.migration.errors.sourceFilesUnknown',
    defaultValue: 'Some uploaded files are no longer available: {{files}}. Select the files again and retry the upload.',
  },
  AMP_UPLOAD_SIZE_MISMATCH: {
    key: 'importExport.migration.errors.sizeMismatch',
    defaultValue: 'The upload did not complete. Please try again.',
  },
  AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS: {
    key: 'importExport.migration.errors.noRecognizedHeaders',
    defaultValue: 'None of the columns in that spreadsheet were recognized. Check the header row and try again.',
  },
  AMP_CSV_EMPTY: {
    key: 'importExport.migration.errors.csvEmpty',
    defaultValue: 'This file is empty or has no rows below its header row.',
  },
  AMP_CSV_NO_HEADER: {
    key: 'importExport.migration.errors.csvNoHeader',
    defaultValue: 'This file has no header row. The first row must hold the column names.',
  },
  AMP_CSV_COLUMN_COUNT: {
    key: 'importExport.migration.errors.csvColumnCount',
    defaultValue: 'Row {{row}} has the wrong number of columns: {{found}} instead of {{expected}}.',
  },
  AMP_CSV_UNCLOSED_QUOTE: {
    key: 'importExport.migration.errors.csvUnclosedQuote',
    defaultValue: 'A quotation mark in row {{row}} is not closed correctly.',
  },
  AMP_CSV_ENCODING: {
    key: 'importExport.migration.errors.csvEncoding',
    defaultValue: 'The text encoding of this file could not be read. Save it as "CSV UTF-8" and try again.',
  },
  // Shown as the heading above the returned diagnostics.
  AMP_PACKAGE_REJECTED: {
    key: 'importExport.migration.errors.packageRejected',
    defaultValue: 'The package was rejected and nothing was staged. Fix these problems in the source package and upload it again:',
  },
  AMP_PACKAGE_NO_IMPORTABLE_RECORDS: {
    key: 'importExport.migration.errors.noImportableRecords',
    defaultValue: 'This package contained no importable records.',
  },
  AMP_STORAGE_REJECTED: {
    key: 'importExport.migration.errors.storageRejected',
    defaultValue: 'The server rejected this upload. Ask your administrator to check the storage file-type configuration.',
  },
  AMP_SPREADSHEET_ROW_WIDTH: {
    key: 'importExport.migration.errors.spreadsheetRowWidth',
    defaultValue: 'Row {{row}} has {{actual}} columns but the header row has {{expected}}. Check for a missing or extra separator.',
  },
  AMP_SPREADSHEET_MALFORMED_QUOTES: {
    key: 'importExport.migration.errors.spreadsheetMalformedQuotes',
    defaultValue: 'Check the quotation marks in row {{row}}. Use two quotation marks for a literal quotation mark inside a quoted field.',
  },
  AMP_SPREADSHEET_NO_HEADER: {
    key: 'importExport.migration.errors.spreadsheetNoHeader',
    defaultValue: 'The spreadsheet has no header row. Put the column names in the first row.',
  },
  AMP_SPREADSHEET_UNDETECTABLE_DELIMITER: {
    key: 'importExport.migration.errors.spreadsheetUndetectableDelimiter',
    defaultValue: 'The column separator could not be determined. Save the file with commas, semicolons or tabs between columns.',
  },
  AMP_SPREADSHEET_UNREADABLE_WORKBOOK: {
    key: 'importExport.migration.errors.spreadsheetUnreadableWorkbook',
    defaultValue: 'The workbook could not be opened. Save a new, unprotected XLSX copy and upload it again.',
  },
  AMP_SPREADSHEET_NO_WORKSHEET: {
    key: 'importExport.migration.errors.spreadsheetNoWorksheet',
    defaultValue: 'The workbook has no worksheet. Add a worksheet with column names in the first row.',
  },
  AMP_SPREADSHEET_FAILED: {
    key: 'importExport.migration.errors.spreadsheetFailed',
    defaultValue: 'The spreadsheet could not be imported. Please try again.',
  },
  AMP_UPLOAD_FAILED: {
    key: 'importExport.migration.errors.uploadFailed',
    defaultValue: 'The package could not be uploaded. Please try again.',
  },
  AMP_SOURCE_TYPE_NOT_ALLOWED: {
    key: 'importExport.migration.errors.sourceTypeNotAllowed',
    defaultValue: 'That file type cannot be used as a migration source. Upload CSV, XLSX, OData JSON or .amp files.',
  },
  AMP_UPLOAD_INTERRUPTED: {
    key: 'importExport.migration.errors.uploadInterrupted',
    defaultValue: 'The upload was interrupted before it finished. Select the files again and retry.',
  },
  AMP_PULL_SOURCE_UNSUPPORTED: {
    key: 'importExport.migration.errors.pullSourceUnsupported',
    defaultValue: 'This source cannot be connected to yet. Export its data and upload the files instead.',
  },
  AMP_PULL_CONNECTION_INVALID: {
    key: 'importExport.migration.errors.pullConnectionInvalid',
    defaultValue: 'Check the connection details: something is missing or not in the form this source expects.',
  },
  AMP_PULL_CONNECTION_WITH_FILES: {
    key: 'importExport.migration.errors.pullConnectionWithFiles',
    defaultValue: 'An import starts either from uploaded files or from a connection, not both.',
  },
  AMP_PULL_CONNECTION_UNKNOWN: {
    key: 'importExport.migration.errors.pullConnectionUnknown',
    defaultValue: 'That saved connection no longer exists. Save the connection again.',
  },
  AMP_PULL_CONNECTION_IN_USE: {
    key: 'importExport.migration.errors.pullConnectionInUse',
    defaultValue: 'This connection is being used by an import that is still running. Wait for it to finish or cancel it, then remove the connection.',
  },
  AMP_PULL_CONNECTION_LIMIT: {
    key: 'importExport.migration.errors.pullConnectionLimit',
    defaultValue: 'This account already keeps as many saved connections as it may. Remove one you no longer need.',
  },
  AMP_PULL_RECORD_TYPE_INVALID: {
    key: 'importExport.migration.errors.recordTypeInvalid',
    defaultValue: 'Choose record types available for this source.',
  },
  AMP_PULL_RECORD_TYPE_REQUIRED: {
    key: 'importExport.migration.errors.recordTypeRequired',
    defaultValue: 'A required record type cannot be excluded.',
  },
  AMP_PULL_OPTION_UNSUPPORTED: {
    key: 'importExport.migration.errors.pullOptionUnsupported',
    defaultValue: 'This source cannot narrow the data that way. Choose different options.',
  },
  AMP_PULL_STATE_INVALID: {
    key: 'importExport.migration.errors.pullStateInvalid',
    defaultValue: 'This import has moved on, so that action no longer applies. Refresh the page.',
  },
  AMP_PULL_OVER_LIMIT: {
    key: 'importExport.migration.errors.pullOverLimit',
    defaultValue: 'The selection is larger than one import can convert. Narrow it with a later date or by leaving boards out.',
  },
  AMP_PULL_ALREADY_RUNNING: {
    key: 'importExport.migration.errors.pullAlreadyRunning',
    defaultValue: 'Another import for this account is already pulling. It will start when that one finishes.',
  },
};

const MIGRATION_UPLOAD_ERROR_FALLBACK: MigrationUploadErrorCopy = {
  key: 'importExport.migration.errors.unknown',
  defaultValue: 'The upload failed. Please try again.',
};

/**
 * Resolve a raw route error payload to i18n copy. An unknown code (or the
 * storage layer's message) falls back to generic upload copy, so no internal
 * string is ever rendered verbatim.
 */
export function migrationUploadErrorCopy(code: string): MigrationUploadErrorCopy {
  return MIGRATION_UPLOAD_ERROR_COPY[code as MigrationUploadErrorCode] ?? MIGRATION_UPLOAD_ERROR_FALLBACK;
}

/** Every code the routes emit, exposed so a test can assert copy coverage. */
export const MIGRATION_UPLOAD_CODES: readonly MigrationUploadErrorCode[] = MIGRATION_UPLOAD_ERROR_CODES;

/**
 * Why preparing a job failed, in the operator's language (F032). The job row
 * carries a code; this is the only place it becomes a sentence.
 */
const MIGRATION_FAILURE_COPY: Record<MigrationFailureCode, MigrationUploadErrorCopy> = {
  memory_limit: {
    key: 'importExport.migration.failures.memoryLimit',
    defaultValue: 'This import needed more memory than one conversion may use. Split the export into smaller files and try again.',
  },
  conversion_timeout: {
    key: 'importExport.migration.failures.conversionTimeout',
    defaultValue: 'Converting this import took too long and was stopped. Split the export into smaller files and try again.',
  },
  conversion_failed: {
    key: 'importExport.migration.failures.conversionFailed',
    defaultValue: 'This import could not be converted. Check the export files and try again.',
  },
  conversion_worker_unavailable: {
    key: 'importExport.migration.failures.workerUnavailable',
    defaultValue: 'This deployment cannot run migration conversion. Ask your administrator to check the background worker.',
  },
  scheduling_failed: {
    key: 'importExport.migration.failures.schedulingFailed',
    defaultValue: 'Preparation could not be started. Upload the files again, and ask your administrator to check the background worker.',
  },
  preparation_abandoned: {
    key: 'importExport.migration.failures.preparationAbandoned',
    defaultValue: 'Preparing this import stopped before it finished, usually because the background worker restarted. Upload the files again.',
  },
  package_rejected: {
    key: 'importExport.migration.failures.packageRejected',
    defaultValue: 'The converted package did not pass validation. Nothing was staged.',
  },
  package_too_large: {
    key: 'importExport.migration.failures.packageTooLarge',
    defaultValue: 'The converted package is larger than this deployment accepts. Split the export into smaller imports.',
  },
  source_unreadable: {
    key: 'importExport.migration.failures.sourceUnreadable',
    defaultValue: 'One of the uploaded files could not be read. Export it again and retry.',
  },
  source_missing: {
    key: 'importExport.migration.failures.sourceMissing',
    defaultValue: 'The uploaded files are no longer available. Upload them again.',
  },
  spreadsheet_unrecognized: {
    key: 'importExport.migration.failures.spreadsheetUnrecognized',
    defaultValue: 'None of the columns in that spreadsheet were recognized. Check the header row and upload it again.',
  },
  spreadsheet_unreadable_workbook: {
    key: 'importExport.migration.failures.spreadsheetUnreadableWorkbook',
    defaultValue: MIGRATION_UPLOAD_ERROR_COPY.AMP_SPREADSHEET_UNREADABLE_WORKBOOK.defaultValue,
  },
  spreadsheet_no_worksheet: {
    key: 'importExport.migration.failures.spreadsheetNoWorksheet',
    defaultValue: MIGRATION_UPLOAD_ERROR_COPY.AMP_SPREADSHEET_NO_WORKSHEET.defaultValue,
  },
  spreadsheet_undetectable_delimiter: {
    key: 'importExport.migration.failures.spreadsheetUndetectableDelimiter',
    defaultValue: MIGRATION_UPLOAD_ERROR_COPY.AMP_SPREADSHEET_UNDETECTABLE_DELIMITER.defaultValue,
  },
  csv_empty: {
    key: 'importExport.migration.failures.csvEmpty',
    defaultValue: 'This file is empty or has no rows below its header row.',
  },
  csv_no_header: {
    key: 'importExport.migration.failures.csvNoHeader',
    defaultValue: 'This file has no header row. The first row must hold the column names.',
  },
  csv_column_count: {
    key: 'importExport.migration.failures.csvColumnCount',
    defaultValue: 'Row {{row}} has the wrong number of columns: {{found}} instead of {{expected}}.',
  },
  csv_unclosed_quote: {
    key: 'importExport.migration.failures.csvUnclosedQuote',
    defaultValue: 'A quotation mark in row {{row}} is not closed correctly.',
  },
  csv_encoding: {
    key: 'importExport.migration.failures.csvEncoding',
    defaultValue: 'The text encoding of this file could not be read. Save it as "CSV UTF-8" and try again.',
  },
  unsupported_format: {
    key: 'importExport.migration.failures.unsupportedFormat',
    defaultValue: 'This package uses an older AMP format (a bare SQLite file, AMP 1.x), which is no longer supported. Export it again as an AMP 2 package.',
  },
  no_importable_records: {
    key: 'importExport.migration.failures.noImportableRecords',
    defaultValue: 'This import contained no records that could be staged.',
  },
  checksum_mismatch: {
    key: 'importExport.migration.failures.checksumMismatch',
    defaultValue: 'The stored package changed after it was validated, so nothing was staged. Upload it again.',
  },
  transfer_handoff: {
    key: 'importExport.migration.failures.transferHandoff',
    defaultValue: 'This package holds a whole workspace and was uploaded before such packages could be imported here. Upload it again to review and import it. This workspace was left unchanged.',
  },
  staging_failed: {
    key: 'importExport.migration.failures.stagingFailed',
    defaultValue: 'The validated package could not be staged. Please try again.',
  },
  // Pulling from the source system. Each one names the thing to change: the
  // credential, the source account's permission, the firewall, the connection.
  source_auth_failed: {
    key: 'importExport.migration.failures.sourceAuthFailed',
    defaultValue: 'The source system refused these credentials. Check them in the source, then save the connection again.',
  },
  source_permission_missing: {
    key: 'importExport.migration.failures.sourcePermissionMissing',
    defaultValue: 'The source accepted the credentials but will not return data. Give that account permission to read the data through the API, then try again.',
  },
  source_unreachable: {
    key: 'importExport.migration.failures.sourceUnreachable',
    defaultValue: 'The source system did not answer. Check the address and that it accepts connections from this installation, then try again.',
  },
  source_address_refused: {
    key: 'importExport.migration.failures.sourceAddressRefused',
    defaultValue: 'That address is not one a migration may connect to. A pull reaches public addresses only; a source on a private network needs your administrator to allow it.',
  },
  source_tls_failed: {
    key: 'importExport.migration.failures.sourceTlsFailed',
    defaultValue: 'The encrypted connection to the source could not be established. Check the certificate, or allow an untrusted certificate on the connection.',
  },
  source_feed_missing: {
    key: 'importExport.migration.failures.sourceFeedMissing',
    defaultValue: 'Part of the data this import needs is not available in the source. The pull section lists what could not be read.',
  },
  source_connection_removed: {
    key: 'importExport.migration.failures.sourceConnectionRemoved',
    defaultValue: 'The saved connection this import pulls from was removed. Save it again to continue.',
  },
  source_pull_stalled: {
    key: 'importExport.migration.failures.sourcePullStalled',
    defaultValue: 'The source stopped sending data, so the pull was stopped. Try again: it continues from where it left off.',
  },
  source_pull_failed: {
    key: 'importExport.migration.failures.sourcePullFailed',
    defaultValue: 'The pull could not be completed. Try again: it continues from where it left off.',
  },
  source_pull_incomplete: {
    key: 'importExport.migration.failures.sourcePullIncomplete',
    defaultValue: 'Part of the copied data could no longer be found, so it was not imported. Try again to copy it from the start.',
  },
  pull_proxy_unavailable: {
    key: 'importExport.migration.failures.pullProxyUnavailable',
    defaultValue: 'This installation sends migration traffic through a proxy that could not be reached. Ask your administrator to check it; the source system is not at fault.',
  },
  pull_proxy_refused: {
    key: 'importExport.migration.failures.pullProxyRefused',
    defaultValue: 'This installation\'s outbound proxy refused the connection. Ask your administrator to check its credentials and the destinations it allows; the source credentials were not rejected.',
  },
};

/** These failures have a complete localized explanation without a row finding. */
export function hasSpreadsheetFormatFailure(code: string | null): boolean {
  return code === 'spreadsheet_unreadable_workbook'
    || code === 'spreadsheet_no_worksheet'
    || code === 'spreadsheet_undetectable_delimiter';
}

/** Where a CSV file could not be read. */
export interface CsvReadFinding {
  file?: string;
  row?: number;
  found?: number;
  expected?: number;
}

/** The finding behind a `csv_*` failure; the failure message already says all of it. */
export function csvReadFinding(details: { failureCode: string | null; failureDiagnostics: readonly object[] }): CsvReadFinding | null {
  return details.failureCode?.startsWith('csv_') ? (details.failureDiagnostics[0] as CsvReadFinding | undefined) ?? null : null;
}

/** The translated reason a job failed, or null when it carries no code. */
export function migrationFailureMessage(
  code: string | null | undefined,
  translate: MigrationTranslate,
  finding?: CsvReadFinding,
): string | null {
  if (!code || !Object.hasOwn(MIGRATION_FAILURE_COPY, code)) return null;
  const copy = MIGRATION_FAILURE_COPY[code as MigrationFailureCode];
  return translate(copy.key, { defaultValue: copy.defaultValue, ...finding });
}

/** Every failure code, exposed so a test can assert copy coverage. */
export const MIGRATION_FAILURE_CODE_LIST: readonly MigrationFailureCode[] = MIGRATION_FAILURE_CODES;

/**
 * The sources the migration dialog offers, in the order it offers them, with
 * the name each goes by.
 *
 * These are product names and not copy, so they are not translated — and they
 * live here rather than inside the dialog because the saved-connections list
 * has to call the same source by the same name. A new source is one entry.
 */
export const MIGRATION_SOURCE_PICKER: ReadonlyArray<{
  sourceType: MigrationSourceType;
  /** null means "there is no brand name"; the copy below supplies one. */
  brand: string | null;
}> = [
  { sourceType: 'generic', brand: null },
  { sourceType: 'snipeit', brand: 'Snipe-IT' },
  { sourceType: 'mspmanager-odata', brand: 'N-able MSP Manager' },
  { sourceType: 'connectwise-psa-csv', brand: 'ConnectWise PSA (Manage)' },
  { sourceType: 'halopsa-rest', brand: 'HaloPSA' },
];

/** What to call a source on screen; its own name, or the generic label. */
export function migrationSourceTypeLabel(sourceType: string, translate: MigrationTranslate): string {
  const entry = MIGRATION_SOURCE_PICKER.find((candidate) => candidate.sourceType === sourceType);
  if (entry?.brand) return entry.brand;
  if (entry?.sourceType === 'generic') {
    return translate('importExport.migration.mspManager.generic', { defaultValue: 'AMP package or generic CSV/XLSX' });
  }
  // A source whose entry is gone is still named, by the only name there is.
  return sourceType;
}

/**
 * A saved connection's non-secret summary, in the operator's own language.
 *
 * The stored summary is keyed by the puller's field names — `baseUrl`,
 * `trustServerCertificate` — which are code, not copy. The descriptors that
 * built the form carry the label for each one, and a select's choices carry
 * theirs, so the same words appear in the list as in the form that made it.
 * A field no descriptor knows (a source whose puller is gone) falls back to its
 * own name rather than disappearing.
 */
export function migrationConnectionSummary(
  connection: { sourceType: string; summary: Record<string, string | number | boolean> },
  sources: readonly MigrationPullSourceDescriptor[],
  translate: MigrationTranslate,
): string {
  const fields = sources.find((source) => source.sourceType === connection.sourceType)?.fields ?? [];
  const described = new Map(fields.map((field) => [field.name, field] as const));
  return Object.entries(connection.summary ?? {})
    .map(([name, value]) => {
      const field = described.get(name);
      const label = field ? translate(field.labelKey, { defaultValue: name }) : name;
      if (typeof value === 'boolean') {
        return `${label}: ${translate(
          `importExport.migration.pull.connections.${value ? 'on' : 'off'}`,
          { defaultValue: value ? 'On' : 'Off' },
        )}`;
      }
      const choice = field?.choices?.find((candidate) => candidate.value === String(value));
      return `${label}: ${choice ? translate(choice.labelKey, { defaultValue: choice.value }) : String(value)}`;
    })
    .join(' · ');
}

/** Native target names differ from AMP entity names. Only translate display labels. */
export const MIGRATION_TARGET_ENTITIES = {
  contract: 'contracts',
  time_entry: 'time_entries',
  users: 'people',
  boards: 'work_boards',
  statuses: 'work_statuses',
  priorities: 'work_priorities',
  projects: 'projects',
  project_phases: 'project_phases',
  project_status_mappings: 'project_states',
  project_tasks: 'work_items',
  project_task_dependencies: 'work_dependencies',
  task_checklist_items: 'work_checklists',
  project_task_comments: 'work_messages',
  project_task_comment_reactions: 'work_reactions',
  time_periods: 'time_periods',
  time_sheets: 'time_sheets',
  time_entries: 'time_records',
  time_sheet_comments: 'time_comments',
  schedule_entries: 'calendar_entries',
  interactions: 'interactions',
  appointment_requests: 'appointments',
  online_meetings: 'meetings',
  document_types: 'document_types',
  documents: 'documents',
  document_versions: 'document_revisions',
  document_content: 'document_text',
  document_block_content: 'document_blocks',
  kb_articles: 'knowledge_articles',
  kb_article_clients: 'knowledge_article_clients',
  kb_article_relations: 'knowledge_relations',
  workflow_definitions: 'workflow_definitions',
  workflow_definition_versions: 'workflow_versions',
  workflow_form_definitions: 'workflow_forms',
  workflow_form_schemas: 'workflow_form_schemas',
  workflow_task_definitions: 'workflow_task_types',
  workflow_tasks: 'workflow_tasks',
  workflow_task_history: 'workflow_history',
  teams: 'teams',
  roles: 'roles',
  permissions: 'permissions',
  ticket_checklist_items: 'ticket_checklists',
  comment_reactions: 'ticket_reactions',
  business_hours_schedules: 'business_calendars',
  business_hours_entries: 'business_hours',
  holidays: 'holidays',
  sla_policies: 'service_policies',
  sla_policy_targets: 'service_targets',
  time_entry_change_requests: 'time_change_requests',
  availability_settings: 'availability',
  availability_exceptions: 'availability_exceptions',
  document_folders: 'document_folders',
  kb_article_reviewers: 'knowledge_reviewers',
  kb_article_templates: 'knowledge_templates',
  external_files: 'files',
  online_meeting_artifacts: 'meeting_artifacts',
  document_associations: 'document_links',
  interaction_types: 'interaction_kinds',
  service_types: 'service_types',
  service_catalog: 'services',
  team_members: 'team_memberships',
  user_roles: 'person_roles',
  role_permissions: 'role_grants',
  schedule_entry_assignees: 'calendar_assignees',
  user_work_schedules: 'working_hours',
  project_ticket_links: 'project_ticket_links',
  comment_threads: 'conversation_threads',
  ticket_comment_attachments: 'conversation_files',
  tenants: 'workspaces',
  categories: 'work_categories',
  ticket_resources: 'ticket_assignments',
  task_resources: 'work_assignments',
  checklist_templates: 'checklist_templates',
  checklist_template_items: 'checklist_template_items',
  checklist_template_apply_rules: 'checklist_rules',
  time_period_settings: 'time_rules',
  asset_type_registry: 'asset_kinds',
  workstation_assets: 'asset_workstations',
  server_assets: 'asset_servers',
  network_device_assets: 'asset_network_devices',
  printer_assets: 'asset_printers',
  mobile_device_assets: 'asset_mobile_devices',
  software_catalog: 'software',
  asset_software: 'software_installations',
  asset_facts: 'asset_facts',
  asset_history: 'asset_changes',
  asset_relationships: 'asset_relationships',
  asset_service_history: 'asset_service_records',
  asset_maintenance_schedules: 'asset_maintenance_rules',
  asset_maintenance_history: 'asset_maintenance_records',
  asset_maintenance_occurrences: 'asset_maintenance_occurrences',
  asset_document_associations: 'asset_documents',
  asset_ticket_associations: 'asset_tickets',
  contact_phone_type_definitions: 'contact_phone_labels',
  contact_email_type_definitions: 'contact_email_labels',
  contact_phone_numbers: 'contact_phones',
  contact_additional_email_addresses: 'contact_emails',
  collaboration_actor_references: 'historical_people',
  severities: 'work_severities',
  urgencies: 'work_urgencies',
  impacts: 'work_impacts',
  ticket_audit_logs: 'work_activity',
  audit_logs: 'audit_entries',
  handoff_history: 'handoff_activity',
  asset_associations: 'asset_links',
  time_period_types: 'time_period_kinds',
  sla_settings: 'service_policy_settings',
  sla_notification_thresholds: 'service_policy_alerts',
  service_categories: 'service_categories',
  document_default_folders: 'document_folder_rules',
  contracts: 'billing_contracts',
  client_contracts: 'client_contracts',
  contract_lines: 'contract_lines',
  contract_line_services: 'contract_line_services',
  contract_line_service_configuration: 'contract_line_service_configs',
  tax_regions: 'tax_regions',
  tax_rates: 'tax_rates',
  tax_components: 'tax_rate_components',
  client_tax_settings: 'client_tax_settings',
  client_tax_rates: 'client_tax_rates',
  catalog_price_books: 'price_books',
  service_prices: 'service_prices',
  client_billing_cycles: 'client_billing_cycles',
  client_billing_settings: 'client_billing_settings',
  invoices: 'invoices',
  invoice_charges: 'invoice_charges',
  invoice_charge_details: 'invoice_charge_details',
  quotes: 'quotes',
  quote_items: 'quote_items',
  client_billing_profiles: 'billing_profiles',
  invoice_payments: 'invoice_payments',
  transactions: 'financial_transactions',
  credit_tracking: 'credits',
  credit_allocations: 'credit_allocations',
  invoice_usage_records: 'invoice_usage_links',
  recurring_service_periods: 'recurring_periods',
  usage_tracking: 'usage_records',
  invoice_time_entries: 'invoice_time_links',
  tenant_payment_terms: 'payment_terms',
  tenant_units_of_measure: 'units_of_measure',
  service_catalog_mode_defaults: 'service_mode_prices',
  user_cost_rates: 'labor_cost_rates',
  contract_pricing_schedules: 'contract_price_schedules',
  invoice_charge_fixed_details: 'invoice_charge_fixed_details',
  invoice_annotations: 'invoice_notes',
  quote_activities: 'quote_activities',
  quote_decisions: 'quote_decisions',
  hour_blocks: 'hour_blocks',
  hour_block_time_allocations: 'hour_block_allocations',
  hour_block_service_scopes: 'hour_block_services',
  hour_block_audit: 'hour_block_history',
  project_billing_configs: 'project_billing_configs',
  project_billing_schedule_entries: 'project_billing_entries',
  project_billing_cap_usage: 'project_billing_caps',
  project_phase_rate_overrides: 'project_phase_rates',
  ticket_fixed_fee_services: 'ticket_fixed_fees',
  vendors: 'suppliers',
  vendor_products: 'supplier_items',
  stock_locations: 'inventory_locations',
  product_inventory_settings: 'inventory_settings',
  kit_components: 'kit_components',
  stock_levels: 'inventory_levels',
  stock_units: 'inventory_units',
  stock_movements: 'inventory_movements',
  stock_transfers: 'inventory_transfers',
  stock_transfer_lines: 'inventory_transfer_lines',
  count_sessions: 'inventory_counts',
  count_lines: 'inventory_count_lines',
  rma_cases: 'returns',
  rma_events: 'return_events',
  project_staging_lines: 'staging_lines',
  staging_containers: 'staging_containers',
  staging_container_members: 'staging_container_items',
  purchase_orders: 'purchase_orders',
  purchase_order_lines: 'purchase_order_lines',
  po_landed_costs: 'purchase_order_costs',
  vendor_bills: 'supplier_bills',
  vendor_bill_lines: 'supplier_bill_lines',
  sales_orders: 'sales_orders',
  sales_order_lines: 'sales_order_lines',
  ticket_materials: 'ticket_materials',
  project_materials: 'project_materials',
  invoice_templates: 'invoice_layouts',
  invoice_template_assignments: 'invoice_layout_assignments',
  template_sections: 'invoice_layout_sections',
  layout_blocks: 'invoice_layout_blocks',
  conditional_display_rules: 'invoice_layout_rules',
  quote_document_templates: 'quote_layouts',
  quote_document_template_assignments: 'quote_layout_assignments',
  contract_line_buckets: 'contract_buckets',
  contract_line_bucket_services: 'contract_bucket_services',
  contract_line_prepaid_blocks: 'prepaid_block_terms',
  contract_line_block_issuances: 'prepaid_block_issuances',
  contract_line_service_defaults: 'contract_service_defaults',
  contract_line_unit_pricing_revisions: 'unit_pricing_revisions',
  contract_assignment_unit_pricing_revisions: 'assignment_unit_pricing_revisions',
  contract_line_unit_pricing_revision_history: 'unit_pricing_revision_history',
  contract_recurring_unit_adjustments: 'unit_adjustments',
  contract_recurring_unit_adjustment_segments: 'unit_adjustment_segments',
  service_rate_tiers: 'service_rate_tiers',
  usage_period_totals: 'usage_period_totals',
  usage_measurement_revisions: 'usage_measurement_revisions',
  bucket_usage: 'bucket_usage',
  discounts: 'discounts',
  contract_line_discounts: 'contract_line_discounts',
  contract_discount_assignments: 'contract_discount_assignments',
  tax_holidays: 'tax_holidays',
  tax_rate_thresholds: 'tax_thresholds',
  composite_tax_mappings: 'tax_composites',
  external_tax_imports: 'external_tax_imports',
  billing_profile_contacts: 'billing_profile_contacts',
  client_portal_user_billing_profiles: 'portal_billing_profile_access',
  tag_definitions: 'tags',
  tag_mappings: 'tag_links',
  tag_display_rules: 'tag_display_rules',
  tag_references: 'tag_references',
  custom_fields: 'invoice_custom_fields',
  attribute_definitions: 'attribute_definitions',
  contract_templates: 'contract_templates',
  contract_template_lines: 'contract_template_lines',
  contract_template_line_terms: 'contract_template_line_terms',
  contract_template_line_services: 'contract_template_line_services',
  contract_template_line_service_configuration: 'contract_template_service_configs',
  contract_template_line_service_fixed_config: 'contract_template_service_fixed_configs',
  contract_template_line_service_hourly_config: 'contract_template_service_hourly_configs',
  contract_template_line_service_usage_config: 'contract_template_service_usage_configs',
  contract_template_line_service_bucket_config: 'contract_template_service_bucket_configs',
  contract_template_line_fixed_config: 'contract_template_line_fixed_configs',
  contract_template_line_buckets: 'contract_template_buckets',
  contract_template_line_bucket_services: 'contract_template_bucket_services',
  contract_template_line_prepaid_blocks: 'contract_template_prepaid_blocks',
  contract_template_line_defaults: 'contract_template_service_defaults',
  contract_template_services: 'contract_template_legacy_services',
  contract_template_pricing_schedules: 'contract_template_price_schedules',
  contract_template_price_sets: 'contract_template_price_sets',
  contract_template_prices: 'contract_template_prices',
  contract_template_discount_copies: 'contract_template_discount_copies',
  contract_line_presets: 'contract_line_presets',
  contract_line_preset_services: 'contract_line_preset_services',
  contract_line_preset_fixed_config: 'contract_line_preset_fixed_configs',
  contract_line_preset_prepaid_blocks: 'contract_line_preset_prepaid_blocks',
  marketplace_supplier_offers: 'marketplace_supplier_offers',
  marketplace_offer_costs: 'marketplace_offer_costs',
  marketplace_pricing_policies: 'marketplace_pricing_policies',
  marketplace_pricing_policy_versions: 'marketplace_pricing_policy_versions',
  marketplace_pricing_policy_assignments: 'marketplace_pricing_assignments',
  marketplace_pricing_decisions: 'marketplace_pricing_decisions',
  marketplace_pricing_publications: 'marketplace_pricing_publications',
  marketplace_contract_item_bindings: 'marketplace_quantity_links',
  marketplace_pricing_review_issues: 'marketplace_pricing_review_issues',
  marketplace_reconciliation_issues: 'marketplace_reconciliation_issues',
  marketplace_reconciliation_issue_history: 'marketplace_reconciliation_issue_events',
  marketplace_invoice_evidence_snapshots: 'marketplace_invoice_evidence',
  marketplace_invoice_evidence_snapshot_segments: 'marketplace_invoice_evidence_segments',
  marketplace_renewal_window_rules: 'marketplace_renewal_rules',
  clients: 'organizations',
  client_locations: 'locations',
  contacts: 'contacts',
  tickets: 'tickets',
  comments: 'ticket_comments',
  assets: 'assets',
} satisfies Record<string, AmpEntityType>;
const MIGRATION_TARGET_LABELS = {
  client: 'Client',
  client_location: 'Client location',
  contact: 'Contact',
  ticket: 'Ticket',
  comment: 'Comment',
  asset: 'Asset',
  product: 'Product',
  vendor: 'Vendor',
};

export function migrationTargetEntityLabel(entityType: string, translate: MigrationTranslate): string {
  if (Object.hasOwn(MIGRATION_TARGET_LABELS, entityType)) {
    return translate(`importExport.migration.targetEntities.${entityType}`, { defaultValue: MIGRATION_TARGET_LABELS[entityType as keyof typeof MIGRATION_TARGET_LABELS] });
  }
  const entity = Object.hasOwn(MIGRATION_TARGET_ENTITIES, entityType) ? MIGRATION_TARGET_ENTITIES[entityType as keyof typeof MIGRATION_TARGET_ENTITIES] : undefined;
  return entity ? migrationEntityLabel(entity, translate) : entityType;
}

export function migrationStepLabel(step: MigrationStep, translate: MigrationTranslate): string {
  return translate(`importExport.migration.steps.${step}`, { defaultValue: MIGRATION_STEP_LABELS[step] });
}

/** A per-entity phase's badge: the job states' tones, plus a neutral one for a phase not started. */
export function migrationProgressStateBadge(state: string, translate: MigrationTranslate): MigrationStateBadge {
  if (state === 'pending') {
    return { label: translate('importExport.migration.states.pending', { defaultValue: 'Pending' }), variant: 'default-muted' };
  }
  return migrationStateBadge(state as MigrationJobState, translate);
}

export function migrationProgressStateLabel(state: string, translate: MigrationTranslate): string {
  return migrationProgressStateBadge(state, translate).label;
}

export const MIGRATION_FIELD_KINDS = {
  text: 'Text',
  number: 'Number',
  boolean: 'Boolean',
  date: 'Date',
  select: 'Select',
  url: 'URL',
} satisfies Record<AssetTypeFieldKind, string>;

export function migrationFieldKindLabel(kind: AssetTypeFieldKind, translate: MigrationTranslate): string {
  return translate(`importExport.migration.customFields.kinds.${kind}`, { defaultValue: MIGRATION_FIELD_KINDS[kind] });
}

const MIGRATION_DIAGNOSTIC_COPY = {
  AMP_23_REQUIRED: 'This table requires AMP 2.3.0 or later.',
  AMP_27_REQUIRED: 'This table requires AMP 2.7.0 or later.',
  AMP_28_REQUIRED: 'This table requires AMP 2.8.0 or later.',
  AMP_29_REQUIRED: 'This table requires AMP 2.9.0 or later.',
  AMP_210_REQUIRED: 'This table requires AMP 2.10.0 or later.',
  AMP_211_REQUIRED: 'This table requires AMP 2.11.0 or later.',
  AMP_212_REQUIRED: 'This table requires AMP 2.12.0 or later.',
  AMP_213_REQUIRED: 'This table requires AMP 2.13.0 or later.',
  AMP_214_REQUIRED: 'This table requires AMP 2.14.0 or later.',
  CONTRACT_DATE_INVALID: 'Use valid contract dates in YYYY-MM-DD format.',
  CONTRACT_DATE_ORDER: 'The contract ends before it starts.',
  TIME_ENTRY_DURATION_INVALID: 'The time entry duration must be a whole number of minutes from 0 to 2147483647.',
  TIME_ENTRY_INTERVAL_INVALID: 'Use valid UTC timestamps for the time entry. The end cannot precede the start.',
  CONTRACT_OWNER_UNAVAILABLE: 'Resolve the organization for each contract before applying the import.',
  TIME_ENTRY_TICKET_UNAVAILABLE: 'Resolve the ticket for each time entry before applying the import.',
  CATALOG_PRICES_DEFERRED: 'Download the staged prices and import them through Price books to review their effective date. This job skips price changes.',
  PROTECTED_FILES_HELD_BACK: 'Files from named ticket conversations are held back. Their conversations are not part of the package, so they are not imported.',
  ATTACHMENT_FILES_EXCLUDED: 'Ticket attachment files are unavailable. Download the exclusion list for file names, sizes and tickets.',
  TIME_ENTRY_TECHNICIAN_UNMAPPED: 'Time entries without a mapped active MSP user will be skipped.',
  CONTRACTS_IMPORTED_AS_DRAFTS: 'Contracts arrive as inactive drafts and require manual activation.',
  CONFIG_TICKETS_MISSING: 'Tickets are staged but no ticket configuration (board, status and priority mappings, default requester client) has been provided.',
  CONFIG_BOARD_NOT_FOUND: 'The configured target board does not exist in this tenant.',
  CONFIG_DEFAULT_REQUESTER_NOT_FOUND: 'The configured default requester client does not exist in this tenant.',
  CONFIG_DEFAULT_ASSIGNEE_NOT_FOUND: 'The configured default assignee does not exist in this tenant.',
  CONFIG_ASSETS_MISSING: 'Assets are staged but no asset type mapping has been provided.',
  CONFIG_ASSET_FIELD_MAPPING_INVALID: 'Custom field mappings must target fields on a custom type that is mapped from at least one source type, without duplicate target keys.',
  CONFIG_PRODUCT_SERVICE_TYPE_NOT_FOUND: 'The configured product service type does not exist or is inactive in this tenant.',
  CONFIG_TENANT_CURRENCY_MISSING: 'Some product amounts have no currency and this tenant has no default billing currency; set one in billing settings or add a currency column.',
  CONFIG_DEFAULT_CLIENT_NOT_FOUND: 'The configured default client does not exist in this tenant.',
  PRODUCT_SKU_MATCHES_EXISTING: 'Products matching an existing SKU: {{count}}. They will be matched and left unchanged, not created.',
  PRODUCT_INVENTORY_SETTINGS_CHANGE: "Existing products that will become stock-tracked with the Snipe-IT role: {{count}}. Their on-hand stock at the matched location is set to Snipe-IT's quantity.",
  VENDOR_PRODUCT_UNRESOLVED: 'Vendor price-list rows with no existing or staged product matching their SKU: {{count}}.',
  ORPHAN_NO_DEFAULT_CLIENT: 'Records without an organization ({{entity}}): {{count}}. Configure a default client for them.',
  LOCATION_REQUIRED_ADDRESS_MISSING: 'Locations left out because they have no address line, city or two-letter country: {{count}}. Their clients, contacts, tickets and assets are still imported.',
  ASSET_CUSTOM_FIELD_REQUIRED_MISSING: 'Asset records missing required custom fields: {{count}}. Complete these fields when editing the assets.',
  RECONCILIATION_CONFLICT: 'Records with reconciliation conflicts ({{entity}}): {{count}}. Resolve them below before applying.',
  ASSET_TAG_CONFLICT: 'Records with conflicting asset tags ({{entity}}): {{count}}. Resolve them below before applying.',
  AMP_UNKNOWN_TABLE: 'Table "{{table}}" is not a recognized AMP table.',
  BILLING_CARRIED_NOT_APPLIED: 'Billing records carried for reference and not created: {{count}}. This is a partial import, not a complete tenant transfer. Keep the source installation available; use a destination with billing restoration support before transferring the tenant.',
  DETAILS_CARRIED_NOT_APPLIED: 'Records with details that only a full workspace import applies ({{entity}}): {{count}}. The records are imported without them, for example without due dates, notes or SLA times.',
};
/** The diagnostic codes with copy of their own, for contract tests. */
export const MIGRATION_DIAGNOSTIC_COPY_CODES = Object.keys(MIGRATION_DIAGNOSTIC_COPY);

export const MIGRATION_MATCH_KEY_LABELS: Record<MigrationMatchKey, string> = {
  identity_mapping: 'Already migrated',
  serial: 'Serial number',
  mac: 'MAC address',
  asset_tag: 'Asset tag',
  hostname_or_name: 'Hostname / name',
  email: 'Email',
  name: 'Name',
  name_and_address: 'Name & address',
  sku: 'SKU',
};

export function migrationMatchKeyLabel(
  matchKey: MigrationMatchKey | null | undefined,
  translate: MigrationTranslate
): string | null {
  if (!matchKey || !Object.hasOwn(MIGRATION_MATCH_KEY_LABELS, matchKey)) return null;
  return translate(`importExport.migration.preflight.matchKeys.${matchKey}`, {
    defaultValue: MIGRATION_MATCH_KEY_LABELS[matchKey],
  });
}

export const MIGRATION_OUTCOME_LABELS: Record<MigrationPlannedOutcome, string> = {
  conflict: 'Conflicts',
  matched: 'Matched',
  new: 'New',
  skipped: 'Skipped',
};

export function migrationOutcomeLabel(
  outcome: MigrationPlannedOutcome,
  translate: MigrationTranslate
): string {
  return translate(`importExport.migration.preflight.outcomes.${outcome}`, {
    defaultValue: MIGRATION_OUTCOME_LABELS[outcome],
  });
}

export const MIGRATION_FIELD_OWNERSHIP_LABELS: Record<MigrationFieldOwnership, string> = {
  rmm_owned: 'RMM-owned',
  importer_owned: 'Importer-owned',
  fill_empty: 'Fill empty',
};

export function migrationFieldOwnershipLabel(
  ownership: MigrationFieldOwnership,
  translate: MigrationTranslate
): string {
  return translate(`importExport.migration.preflight.fieldOwnership.${ownership}`, {
    defaultValue: MIGRATION_FIELD_OWNERSHIP_LABELS[ownership],
  });
}

export const MIGRATION_FIELD_RESOLUTION_LABELS: Record<MigrationFieldResolution, string> = {
  keep_existing: 'Keep existing',
  apply_incoming: 'Use incoming',
};

export function migrationFieldResolutionLabel(
  resolution: MigrationFieldResolution,
  translate: MigrationTranslate
): string {
  return translate(`importExport.migration.preflight.fieldResolution.${resolution}`, {
    defaultValue: MIGRATION_FIELD_RESOLUTION_LABELS[resolution],
  });
}

const MIGRATION_DIFF_FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  serial_number: 'Serial number',
  manufacturer: 'Manufacturer',
  model: 'Model',
  asset_tag: 'Asset tag',
  purchase_date: 'Purchase date',
  warranty_end_date: 'Warranty end date',
  purchase_cost: 'Purchase cost',
  purchase_cost_currency: 'Purchase currency',
  order_number: 'Order number',
  vendor_id: 'Vendor',
  notes_document_id: 'Notes document',
  location_id: 'Location',
  contact_name_id: 'Assigned contact',
  status: 'Status',
  url: 'Website',
  phone: 'Phone',
  client_since: 'Client since',
  address_line2: 'Address line 2',
  state_province: 'State / province',
  postal_code: 'Postal code',
  role: 'Role / title',
  work_phone: 'Work phone',
  mobile_phone: 'Mobile phone',
};

export function migrationDiffFieldLabel(field: string, translate: MigrationTranslate): string {
  if (Object.hasOwn(MIGRATION_DIFF_FIELD_LABELS, field)) {
    return translate(`importExport.migration.preflight.fields.${field}`, {
      defaultValue: MIGRATION_DIFF_FIELD_LABELS[field],
    });
  }
  if (field.startsWith('attributes.')) {
    const key = field.slice('attributes.'.length).replace(/_/g, ' ').trim();
    const formatted = key ? key.charAt(0).toUpperCase() + key.slice(1) : field;
    return translate('importExport.migration.preflight.fields.customAttribute', {
      defaultValue: 'Custom field: {{name}}',
      name: formatted,
    });
  }
  return field;
}

const COUNTED_DIAGNOSTICS = new Set([
  'PRODUCT_SKU_MATCHES_EXISTING',
  'PRODUCT_INVENTORY_SETTINGS_CHANGE',
  'VENDOR_PRODUCT_UNRESOLVED',
  'ORPHAN_NO_DEFAULT_CLIENT',
  'LOCATION_REQUIRED_ADDRESS_MISSING',
  'ASSET_CUSTOM_FIELD_REQUIRED_MISSING',
  'RECONCILIATION_CONFLICT',
  'ASSET_TAG_CONFLICT',
  'BILLING_CARRIED_NOT_APPLIED',
  'DETAILS_CARRIED_NOT_APPLIED',
]);

/** Translate only diagnostics whose code and fields retain the full meaning. */
export function migrationDiagnosticMessage(
  diagnostic: { code: string; messageCode?: string; message: string; recordCount?: number; entityType?: string; table?: string },
  translate: MigrationTranslate
): string {
  const code = diagnostic.messageCode ?? diagnostic.code;
  if (!Object.hasOwn(MIGRATION_DIAGNOSTIC_COPY, code) ||
      (COUNTED_DIAGNOSTICS.has(code) && diagnostic.recordCount === undefined) ||
      ((code === 'ORPHAN_NO_DEFAULT_CLIENT' || code === 'RECONCILIATION_CONFLICT' || code === 'ASSET_TAG_CONFLICT' || code === 'DETAILS_CARRIED_NOT_APPLIED') && !diagnostic.entityType) ||
      (code === 'AMP_UNKNOWN_TABLE' && !diagnostic.table)) {
    // A diagnostic without copy of its own may still carry a message code of
    // its own (CONFIG_TICKET_BOARD_MISMATCH carries BOARD_STATUS_INVALID and
    // friends); anything else is prose and passes through unchanged.
    return translateMigrationMessage(diagnostic.message, translate);
  }
  return translate(`importExport.migration.diagnostics.${code}`, {
    defaultValue: MIGRATION_DIAGNOSTIC_COPY[code as keyof typeof MIGRATION_DIAGNOSTIC_COPY],
    count: diagnostic.recordCount,
    entity: diagnostic.entityType ? migrationEntityLabel(diagnostic.entityType, translate) : undefined,
    table: diagnostic.table,
  });
}

/** The AMP reference the Imports and Exports empty states both link to. */
export const AMP_DOCS_URL = 'https://github.com/nine-minds/alga-psa/tree/main/docs/reference/amp';

export const TENANT_EXPORT_STATE_BADGES: Record<TenantExportState, MigrationStateBadge> = {
  queued: { label: 'Queued', variant: 'info' },
  running: { label: 'Running', variant: 'info' },
  completed: { label: 'Completed', variant: 'success' },
  failed: { label: 'Failed', variant: 'error' },
  cancelled: { label: 'Cancelled', variant: 'default-muted' },
  expired: { label: 'Expired', variant: 'default-muted' },
};

export function exportStateBadge(state: TenantExportState, translate: MigrationTranslate): MigrationStateBadge {
  const badge = Object.hasOwn(TENANT_EXPORT_STATE_BADGES, state) ? TENANT_EXPORT_STATE_BADGES[state] : undefined;
  return badge
    ? { ...badge, label: translate(`importExport.export.states.${state}`, { defaultValue: badge.label }) }
    : { label: state, variant: 'default' };
}

/**
 * Whether an export's artifact list describes what it produced. A failed or
 * cancelled export may still name bytes its worker could not delete, which
 * retention sweeps on its next pass: those are not an inventory to show, and
 * nothing offers them for download.
 */
export function exportArtifactsAreContent(record: {
  state: TenantExportState;
  artifacts: readonly unknown[];
}): boolean {
  return record.artifacts.length > 0 && (record.state === 'completed' || record.state === 'expired');
}

/** Retention changes stored state later; expiry already forbids downloads. */
export function exportDisplayState(record: { state: TenantExportState; expiresAt: string | null }, now = Date.now()): TenantExportState {
  return record.state === 'completed' && record.expiresAt && new Date(record.expiresAt).getTime() <= now
    ? 'expired' : record.state;
}

export function exportDownloadError(code: string): MigrationDisplayError {
  switch (code) {
    case 'EXPORT_EXPIRED':
      return { key: 'importExport.export.errors.downloadExpired', defaultValue: 'This export has expired. Run a new export to download your data.' };
    case 'IMPORT_EXPORT_PERMISSION_DENIED':
      return { key: 'importExport.export.errors.downloadPermission', defaultValue: 'You no longer have permission to download this export. Sign in with an authorized account.' };
    case 'EXPORT_REQUIRES_SAME_ORIGIN':
      return { key: 'importExport.export.errors.downloadSameOrigin', defaultValue: 'Download this export from Settings on this installation.' };
    case 'EXPORT_NOT_FINISHED':
      return { key: 'importExport.export.errors.downloadNotReady', defaultValue: 'This export is not ready. Wait for it to finish, then try again.' };
    case 'EXPORT_NOT_FOUND':
    case 'EXPORT_ARTIFACT_UNKNOWN':
    case 'EXPORT_ARTIFACT_NOT_FOUND':
    case 'EXPORT_ARTIFACT_UNAVAILABLE':
    case 'EXPORT_CANCELLED':
    case 'EXPORT_FAILED':
      return { key: 'importExport.export.errors.downloadUnavailable', defaultValue: 'This download is no longer available. Run a new export.' };
    default:
      return { key: 'importExport.export.errors.downloadFailed', defaultValue: 'The download could not start. Try again. If it keeps failing, contact your administrator.' };
  }
}

export function exportArtifactLabel(kind: string, translate: MigrationTranslate): string {
  if (kind === 'amp') return translate('importExport.export.formats.amp', { defaultValue: 'AMP package' });
  if (kind === 'csv') return translate('importExport.export.formats.csv', { defaultValue: 'CSV bundle' });
  if (kind === 'records_csv') return translate('importExport.export.formats.recordsCsv', { defaultValue: 'CSV file' });
  if (kind === 'records_json') return translate('importExport.export.formats.recordsJson', { defaultValue: 'JSON file' });
  return kind;
}

/** What a list or REST export holds, by its `exportKind`. */
const RECORDS_EXPORT_LABELS: Record<string, string> = {
  clients: 'Clients list',
  contacts: 'Contacts list',
  tickets: 'Tickets list',
  project_tasks: 'Project tasks',
  co_managed_tickets: 'Co-managed tickets',
  'api.contacts': 'Contacts (API)',
  'api.projects': 'Projects (API)',
  'api.time_entries': 'Time entries (API)',
  'api.time_sheets': 'Time sheets (API)',
  'api.assets': 'Assets (API)',
  'api.invoices': 'Invoices (API)',
};

/** `subjectName` is the project or client whose list it is. */
export function recordsExportLabel(kind: string, translate: MigrationTranslate, subjectName?: string | null): string {
  const defaultValue = Object.hasOwn(RECORDS_EXPORT_LABELS, kind) ? RECORDS_EXPORT_LABELS[kind] : undefined;
  const label = defaultValue ? translate(`importExport.export.lists.${kind}`, { defaultValue }) : kind;
  return subjectName ? `${label} – ${subjectName}` : label;
}

/** Why something was left out, in the tenant's words rather than the spec's code. */
export function exportExclusionReasonLabel(reason: string, translate: MigrationTranslate): string {
  const labels: Record<string, string> = {
    secret: 'Secrets, never exported',
    commercial: 'Commercial and billing-generated content',
    msp_private: 'Private to the managing MSP',
    deferred: 'Not part of this export',
    attachment_unreadable: 'File could not be read',
  };
  const label = Object.hasOwn(labels, reason) ? labels[reason] : undefined;
  return label ? translate(`importExport.export.exclusionReasons.${reason}`, { defaultValue: label }) : reason;
}

/**
 * What an export left out, as a sentence rather than the English prose the
 * package carries. A statement whose code is unknown here (an older export row,
 * or a producer-only exclusion) keeps that prose.
 */
export const EXPORT_EXCLUSION_COPY = {
  CREDENTIALS: 'Credential vault material and connection secrets are never exported.',
  PRODUCT_CATALOG: 'The product catalog and vendor price lists are not part of this export.',
  PROVIDER_STATE: 'Provider credentials, bindings and provider-only recordings are never exported; connections have to be authorized again.',
  MSP_PRIVATE_STORES: 'Private conversation stores and authorizations that belong to the managing MSP are not part of this export.',
  CROSS_TENANT_STORES: 'Conversation stores, authorizations and provider state that belong to another tenant are not part of this export; this tenant’s own private thread content travels with it.',
  FILES_NOT_REQUESTED: 'This export was records only, so no file content travels with it.',
  FILE_UNREADABLE: 'A file could not be read, had changed, or was over a size limit.',
  CONVERSATION_FILE_PRIVATE: 'A conversation attachment private to the managing MSP was left out.',
  CONVERSATION_FILE_UNLINKED: 'A conversation attachment whose message is not in this export was left out.',
  CONVERSATION_FILE_UNREADABLE: 'A conversation attachment could not be read or was over a size limit.',
  PROTECTED_FILES_HELD_BACK: '{{count}} file(s) from named ticket conversations: the package carries them, and an import holds them back because their conversations do not travel.',
  DOMAIN_NOT_PROVISIONED: '{{entity}}: this installation does not have this record type.',
  FINANCIAL_HISTORY_UNSUPPORTED: '{{entity}}: the format does not carry these billing records. They stay in the exported workspace.',
  BILLING_DETAILS_NOT_CARRIED: '{{entity}}: the records travel, but some of their billing details do not. Those details stay in the exported workspace.',
  FIELDS_NOT_PROVISIONED: '{{entity}}: this installation does not store some details of this record type, so they were left out.',
  COMMERCIAL_TIME: '{{count}} commercial time record(s) were left out.',
  ASSET_ATTRIBUTE_UNDECLARED: 'An inventory attribute with no declared field was left out.',
  DOCUMENTS_COMMERCIAL: '{{count}} billing-generated or commercially linked document(s), and the content that depends on them, were left out.',
  DOCUMENTS_RESTRICTED: '{{count}} private, draft, commercial or unclassified document(s), and the content that depends on them, were left out.',
  CREDIT_HISTORY_MISSING: 'Credit allocation history is missing. Repair it at the source and export again.',
  USAGE_HISTORY_UNSUPPORTED: '{{entity}}: the format does not carry this usage or recurring billing history. It stays in the exported workspace.',
  RECORDS_NOT_CARRIED: '{{entity}}: not part of this export. These records stay in the exported workspace.',
  DETAILS_NOT_CARRIED: '{{entity}}: the records travel without these details: {{fields}}.',
  PART_NOT_CARRIED: '{{entity}} ({{count}}): these stay in the exported workspace: {{fields}}.',
  ARRIVES_UNSCHEDULED: '{{entity}} ({{count}}): they arrive cancelled, and repeating ones no longer repeat.',
  ARRIVES_CANCELLED: '{{entity}} ({{count}}): they arrive cancelled.',
  ARRIVES_ENDED: '{{entity}} ({{count}}): they arrive as ended and cannot be joined.',
  ARRIVES_OFF: '{{entity}} ({{count}}): they arrive switched off.',
  ARRIVES_PAUSED: '{{entity}} ({{count}}): their SLA clock arrives paused.',
  ARRIVES_AS_HISTORY: '{{entity}} ({{count}}): they are kept in the audit log only and do not appear as tasks.',
  ARRIVES_AS_AUDIT_HISTORY: '{{entity}} ({{count}}): they are kept as history of the exported workspace, not as changes made in this one.',
  AUDIT_SECURITY_WITHHELD: 'Audit log entries left out for security, which are never exported ({{count}}): {{fields}}.',
  AUDIT_ENTRIES_NOT_CARRIED: 'Audit log entries that stay in the exported workspace ({{count}}): {{fields}}.',
  AUDIT_DETAILS_WITHHELD: 'Audit log entries that travel without some of their details ({{count}}): technical references, replaced invoice lines and fields named like a secret stay behind.',
  INVOICE_PDFS_RENDERED: 'Finalized invoices and credit notes for which no stored PDF could be confirmed as the issued one ({{count}}): the export holds one that was made for it and may differ from what the client received.',
  INVOICE_PDF_MISSING: 'A finalized invoice or credit note travels without a PDF: no stored PDF could be confirmed as the issued one, and none could be made.',
  FOLDER_OWNER_UNAVAILABLE: '{{count}} document folder(s) of records that are deleted or not in this export were left out.',
  PRODUCT_ARTIFACTS: 'Excluded {{count}} export or migration files.',
  MANAGED_ROLES: '{{count}} role(s) managed by the system were left out. The destination creates them when the feature that uses them is set up.',
  FOLDER_RULE_UNCLASSIFIED: 'A filing rule for commercial or unclassified content was left out.',
  THREAD_WITHOUT_ROOT: 'Conversation details with no exported first message were left out; the messages themselves travel.',
  CONTENT_TOO_LARGE: '{{entity}}: {{count}} content field(s) over the transferable size were left out. The records themselves travel.',
  TEXT_SHORTENED: '{{entity}}: {{count}} value(s) were longer than the format allows and were shortened. The records themselves travel.',
  PARENT_UNAVAILABLE: '{{entity}}: records whose required parent is not in this export were left out.',
  REFERENCE_CLEARED: '{{entity}}: the link to “{{target}}” was cleared because its target is not in this export. The records themselves travel.',
};

const ARRIVAL_CODES = ['ARRIVES_UNSCHEDULED', 'ARRIVES_CANCELLED', 'ARRIVES_ENDED', 'ARRIVES_OFF', 'ARRIVES_PAUSED', 'ARRIVES_AS_HISTORY', 'ARRIVES_AS_AUDIT_HISTORY'];
const AUDIT_GROUP_CODES: ReadonlySet<string> = new Set(['AUDIT_SECURITY_WITHHELD', 'AUDIT_ENTRIES_NOT_CARRIED']);
const COUNTED_EXCLUSIONS = new Set(['PROTECTED_FILES_HELD_BACK', 'COMMERCIAL_TIME', 'DOCUMENTS_COMMERCIAL', 'DOCUMENTS_RESTRICTED', 'PRODUCT_ARTIFACTS', 'MANAGED_ROLES', 'FOLDER_OWNER_UNAVAILABLE', 'CONTENT_TOO_LARGE', 'TEXT_SHORTENED', 'PART_NOT_CARRIED', 'AUDIT_DETAILS_WITHHELD', 'INVOICE_PDFS_RENDERED', ...AUDIT_GROUP_CODES, ...ARRIVAL_CODES]);
const ENTITY_EXCLUSIONS = new Set(['FINANCIAL_HISTORY_UNSUPPORTED', 'BILLING_DETAILS_NOT_CARRIED', 'USAGE_HISTORY_UNSUPPORTED', 'RECORDS_NOT_CARRIED', 'DETAILS_NOT_CARRIED', 'PART_NOT_CARRIED', 'DOMAIN_NOT_PROVISIONED', 'FIELDS_NOT_PROVISIONED', 'PARENT_UNAVAILABLE', 'REFERENCE_CLEARED', 'CONTENT_TOO_LARGE', 'TEXT_SHORTENED', ...ARRIVAL_CODES]);

/** The statements that name a business area. An older export names some by a word that is a record type today. */
const AREA_STATEMENTS: ReadonlySet<string> = new Set(['FINANCIAL_HISTORY_UNSUPPORTED', 'USAGE_HISTORY_UNSUPPORTED', 'RECORDS_NOT_CARRIED']);

/** An exclusion names a record type or, for records AMP has no entity for, a business area. */
function exclusionSubject(name: string, translate: MigrationTranslate, code?: string): string {
  const area = AREA_STATEMENTS.has(code ?? '') || !Object.hasOwn(MIGRATION_ENTITY_LABELS, name) ? uncarriedArea(name) : undefined;
  return area ? translate(`importExport.export.uncarriedAreas.${area.key}`, { defaultValue: area.label }) : migrationEntityLabel(name, translate);
}

/** The same name on the import's screens: a record type, or an area the format has no record type for. */
export const tenantImportAreaLabel = (name: string, translate: MigrationTranslate): string => exclusionSubject(name, translate);

/** Why a whole workspace cannot be imported, and what to do about it. */
export const TENANT_IMPORT_BLOCKER_COPY = {
  TENANT_SUSPENDED: 'This workspace is on hold, or another full import into it is not finished. Open that import in the list to resume or confirm it.',
  SOURCE_ALREADY_IMPORTED: 'This workspace already received records from the same source in an earlier import. A second import from it cannot be completed here, even if those records were deleted. Create another new workspace and import the package there.',
  TENANT_PRODUCT_UNSUPPORTED: 'This workspace uses AlgaDesk. A full import needs a workspace with AlgaPSA.',
  TRANSFER_SOURCE_UNSUPPORTED: 'The package was not made by the export of an Alga workspace. Export the workspace again under Settings > Import/export > Exports.',
  TRANSFER_SOURCE_EQUALS_TARGET: 'The package was exported from this same workspace. Sign in to the new workspace and upload it there.',
  TRANSFER_CAPABILITY_MISSING: 'The package was made by an older version and lacks what a full import needs. Update the exported installation, then export again.',
  TRANSFER_DEFAULTS_MISSING: 'Billing settings of clients, locations or contacts are missing or damaged in the package. Export the workspace again.',
  TRANSFER_PRINCIPAL_UNSUPPORTED: 'A person in the package has no supported user type, no active or inactive state, or no contact for their portal account. Correct that user in the exported workspace, then export again.',
  TRANSFER_TAX_OWNER: 'A tax setting belongs to a billing profile or a location of another client. Correct the tax settings in the exported workspace, then export again.',
  TRANSFER_PERIOD_INVOICE: 'Recurring billing periods and the invoices they point to do not agree. Correct them in the exported workspace, then export again.',
  TRANSFER_PERIOD_UNSUPPORTED: 'A recurring billing period has a form this version cannot read. Update both installations to the same version, then export again.',
  TRANSFER_USAGE_QUANTITY: 'A usage record has no valid quantity. Correct it in the exported workspace, then export again.',
  TRANSFER_SNAPSHOT_INVALID: 'A signed quote record does not match what was signed. Upload the export exactly as it was produced. If it still fails, the record is damaged in the exported workspace.',
  TRANSFER_CREDIT_HISTORY: 'Credits and the invoices they were applied to do not add up. Correct the credit history in the exported workspace, then export again.',
  TRANSFER_PRICING_MISSING: 'Prices of services on a contract are missing or damaged in the package. Export the workspace again.',
  TRANSFER_OWNER_MISSING: '{{entity}}: some records have no client, and here every one needs one. Assign them to a client in the exported workspace, then export again.',
  TRANSFER_ROLE_RESERVED: 'A role in the package uses a name that is reserved for the system. Rename it in the exported workspace, then export again.',
  TRANSFER_ENTITY_UNSUPPORTED: '{{entity}}: a full import cannot take these records. Export the workspace again with this version.',
  TRANSFER_DOMAIN_MISSING: '{{entity}}: this installation does not have this record type. Import into an installation of the same edition and version.',
  TRANSFER_FIELDS_MISSING: 'This installation is older than the package. Update it, then check again.',
  TRANSFER_LAYOUT_MISSING: '{{entity}}: some use a standard document layout that this installation does not have. Update this installation, or choose another layout in the exported workspace and export again.',
  TRANSFER_STATEMENTS_UNREADABLE: 'The package was changed after it was exported. Upload it exactly as it was downloaded.',
};

export function tenantImportBlockerMessage(blocker: TenantImportBlocker, translate: MigrationTranslate): string {
  // One cause, two findings: an old package is also one whose billing cannot be restored.
  const code = blocker.code === 'TRANSFER_BILLING_NOT_APPLIED' ? 'TRANSFER_CAPABILITY_MISSING' : blocker.code;
  if (!Object.hasOwn(TENANT_IMPORT_BLOCKER_COPY, code)) {
    return translate('importExport.tenantImport.blockers.unknown', {
      defaultValue: 'The package does not fit this workspace ({{code}}). Export the workspace again, and contact support if this stays.', code,
    });
  }
  return translate(`importExport.tenantImport.blockers.${code}`, {
    defaultValue: TENANT_IMPORT_BLOCKER_COPY[code as keyof typeof TENANT_IMPORT_BLOCKER_COPY],
    entity: blocker.entity ? exclusionSubject(blocker.entity, translate) : undefined,
  });
}

export const TENANT_IMPORT_ERROR_COPY: Record<TenantImportErrorCode, string> = {
  PERMISSION_DENIED: 'You need permission to manage imports, users, roles and security settings to import a whole workspace.',
  NOT_FOUND: 'This import was not found.',
  CHANGED: 'The review changed since you opened it. Read it again, then start the import.',
  NOT_ACCEPTED: 'Accept what will not come across, and what is replaced here, before you start the import.',
  NOT_FRESH: 'Records were made in this workspace since the review. They are listed below.',
  ON_HOLD: 'Nothing was started, because this workspace is on hold or another full import into it is not finished. Finish that import first, then check this package again.',
  NOT_READY: 'The import moved on in the meantime. Its current state is shown below.',
  NOT_RECONCILED: 'Imported records no longer match the package, so the import cannot be confirmed. Undo the changes made to imported records since the import, then confirm again.',
  FAILED: 'Something went wrong. Check the state shown below, then try again.',
};

export function tenantImportErrorMessage({ code, difference }: { code: TenantImportErrorCode; difference?: TenantImportDifference }, translate: MigrationTranslate): string {
  return withDifference(translate(`importExport.tenantImport.errors.${code}`, { defaultValue: TENANT_IMPORT_ERROR_COPY[code] }), difference, translate);
}

function withDifference(message: string, difference: TenantImportDifference | undefined, translate: MigrationTranslate): string {
  if (!difference) return message;
  const area = exclusionSubject(difference.entity, translate);
  return `${message} ${translate('importExport.tenantImport.errors.firstDifference', {
    defaultValue: 'The first one that differs: {{record}}.', record: difference.name ? `${area} – ${difference.name}` : area,
  })}`;
}

export const TENANT_IMPORT_STOP_COPY: Record<Exclude<TenantImportStop['code'], 'PERMISSION_DENIED' | null>, string> = {
  RECORDS_FAILED: 'Some records could not be imported. They are listed below with the reason.',
  NOT_RECONCILED: 'What was imported does not match the package.',
  BLOCKED: 'The last check before the import found that the package cannot be imported here:',
  INTERRUPTED: 'The import lost its background worker, for example because the server was restarted.',
  OTHER: 'An unexpected error stopped the import. If it stops again after you resume it, send the technical details below to support.',
};

/** Why a started import stands still, or null when it was only paused. */
export function tenantImportStopMessage({ code, difference }: TenantImportStop, translate: MigrationTranslate): string | null {
  if (!code) return null;
  if (code === 'PERMISSION_DENIED') return tenantImportErrorMessage({ code }, translate);
  return withDifference(translate(`importExport.tenantImport.stop.${code}`, { defaultValue: TENANT_IMPORT_STOP_COPY[code] }), difference, translate);
}

export const TENANT_IMPORT_FAILURE_COPY: Record<TenantImportFailureReason, string> = {
  DEPENDENCY: 'a record it belongs to was not imported',
  DUPLICATE: 'a record with the same number, name or other unique value is already here',
  MISSING_VALUE: 'a value that is required here is missing',
  INVALID_VALUE: 'a value in it is not accepted here',
  FILE: 'the file could not be read or stored',
  OTHER: 'an unexpected error occurred; see the technical details',
};

export function tenantImportFailureMessage({ reason, detail }: TenantImportFailedRecord, translate: MigrationTranslate): string {
  // Some failures carry a code with copy of its own, which says more than the kind of failure does.
  const own = translateMigrationMessage(detail, translate);
  return own !== detail ? own : translate(`importExport.tenantImport.failures.${reason}`, { defaultValue: TENANT_IMPORT_FAILURE_COPY[reason] });
}

function detailNames(fields: string, translate: MigrationTranslate): string {
  return fields.split(',').map(field => Object.hasOwn(UNCARRIED_DETAIL_LABELS, field)
    ? translate(`importExport.export.uncarriedDetails.${field}`, { defaultValue: UNCARRIED_DETAIL_LABELS[field as keyof typeof UNCARRIED_DETAIL_LABELS] })
    : field).join(', ');
}

/** The kinds of audit entries an export held back, each with its number. */
const withheldAuditGroupNames = (fields: string | undefined, translate: MigrationTranslate): string => parseWithheldGroups(fields)
  .map(({ group, count }) => `${translate(`importExport.export.withheldAuditGroups.${group}`, { defaultValue: WITHHELD_AUDIT_GROUPS[group].label })} (${count})`)
  .join('; ');

/** What a cleared link pointed at; the column itself means nothing to a reader. */
function clearedLinkTarget(exclusion: TenantExportExclusion): AmpEntityType | undefined {
  const entity = exclusion.entity as AmpEntityType;
  return Object.hasOwn(AMP_ENTITY_REFERENCES, entity)
    ? AMP_ENTITY_REFERENCES[entity].find(edge => edge.column === exclusion.fields)?.targetTable : undefined;
}

/**
 * A billing record type that the format carries arrives; only details of it, or some of its records, stay behind.
 * Exports made before the details were named can only say that much.
 */
function exclusionCopyCode({ code, entity, fields }: TenantExportExclusion): string | undefined {
  if (code !== 'FINANCIAL_HISTORY_UNSUPPORTED' || !entity || !Object.hasOwn(AMP_ENTITY_REFERENCES, entity)) return code;
  if (fields) return Object.hasOwn(LEFT_OUT_RECORD_LABELS, fields) ? 'PART_NOT_CARRIED' : 'DETAILS_NOT_CARRIED';
  return uncarriedArea(entity) ? code : 'BILLING_DETAILS_NOT_CARRIED';
}

export function exportExclusionDetailMessage(exclusion: TenantExportExclusion, translate: MigrationTranslate): string {
  const code = exclusionCopyCode(exclusion);
  const known = code != null && Object.hasOwn(EXPORT_EXCLUSION_COPY, code);
  const target = code === 'REFERENCE_CLEARED' ? clearedLinkTarget(exclusion) : undefined;
  const auditGroups = AUDIT_GROUP_CODES.has(code ?? '') ? withheldAuditGroupNames(exclusion.fields, translate) : undefined;
  const complete =
    known &&
    (!COUNTED_EXCLUSIONS.has(code!) || exclusion.count != null) &&
    (!ENTITY_EXCLUSIONS.has(code!) || Boolean(exclusion.entity)) &&
    (code !== 'REFERENCE_CLEARED' || target != null) &&
    auditGroups !== '' &&
    (code !== 'DETAILS_NOT_CARRIED' || Boolean(exclusion.fields));
  // An unknown or incomplete code would otherwise render the package's own
  // English prose to a reader in another language. Say what is known instead,
  // and keep the producer's statement alongside it rather than as the message.
  if (!complete) {
    return translate('importExport.export.exclusionDetails.unknown', {
      defaultValue: 'This package reports an exclusion this version does not describe: {{detail}}',
      detail: exclusion.detail,
    });
  }
  const message = translate(`importExport.export.exclusionDetails.${code}`, {
    defaultValue: EXPORT_EXCLUSION_COPY[code as keyof typeof EXPORT_EXCLUSION_COPY],
    count: exclusion.count,
    entity: exclusion.entity ? exclusionSubject(exclusion.entity, translate, code) : undefined,
    fields: code === 'DETAILS_NOT_CARRIED' || code === 'PART_NOT_CARRIED' ? detailNames(exclusion.fields!, translate) : auditGroups,
    target: target ? migrationEntityLabel(target, translate) : undefined,
  });
  const stays = code === 'RECORDS_NOT_CARRIED' && Object.hasOwn(STAY_BEHIND_REASONS, exclusion.entity!) ? exclusion.entity as keyof typeof STAY_BEHIND_REASONS : undefined;
  if (stays) return `${message} ${translate(`importExport.export.stayBehindReasons.${stays}`, { defaultValue: STAY_BEHIND_REASONS[stays] })}`;
  // A bare count needs no copy of its own: the statement already reads as one line. Only an import knows how many
  // records a missing record type leaves in the package.
  const number = code === 'DOMAIN_NOT_PROVISIONED' ? exclusion.count : (exclusion.occurrences ?? 1) > 1 ? exclusion.occurrences : undefined;
  return number ? `${message} (${number})` : message;
}

/** What a running export is doing right now, for the list and for its own page. */
export function exportProgressMessage(progress: TenantExportProgress | null, translate: MigrationTranslate, locale: string, records = false): string | null {
  if (!progress?.entity) return null;
  if (progress.pdfs && progress.pdfs.done < progress.pdfs.total) {
    return translate('importExport.export.home.progressPdfs', {
      defaultValue: 'Making invoice PDFs: {{done}} of {{total}}',
      done: formatMigrationCount(progress.pdfs.done, locale),
      total: formatMigrationCount(progress.pdfs.total, locale),
    });
  }
  // A list export counts rows only: it has one kind of record and no files.
  if (records) {
    return translate('importExport.export.home.progressRows', {
      defaultValue: '{{rows}} rows', rows: formatMigrationCount(progress.rows, locale),
    });
  }
  return translate('importExport.export.home.progress', {
    defaultValue: '{{entity}} · {{rows}} records · {{files}} files',
    entity: migrationEntityLabel(progress.entity, translate),
    rows: formatMigrationCount(progress.rows, locale),
    files: formatMigrationCount(progress.files, locale),
  });
}

/** Whether a finished export can be imported into another workspace, stated before anyone relies on it. */
export function exportRestoreBadge(verdict: ExportRestoreVerdict['verdict'], translate: MigrationTranslate): MigrationStateBadge {
  if (verdict === 'full') return { label: translate('importExport.export.restore.full', { defaultValue: 'Can be restored' }), variant: 'success' };
  if (verdict === 'partial') return { label: translate('importExport.export.restore.partial', { defaultValue: 'Can be restored in part' }), variant: 'warning' };
  return { label: translate('importExport.export.restore.none', { defaultValue: 'Cannot be restored' }), variant: 'default-muted' };
}

/** Which AMP limit an export would exceed, as a sentence the admin can act on. */
export function exportLimitMessage(overage: TenantExportLimitOverage, translate: MigrationTranslate, locale = 'en'): string {
  const keys: Record<TenantExportLimitOverage['limit'], { key: string; defaultValue: string }> = {
    packageBytes: { key: 'importExport.export.limits.packageBytes', defaultValue: 'The files in this tenant total {{actual}} bytes, more than the {{value}} bytes one package may hold.' },
    attachmentBytes: { key: 'importExport.export.limits.attachmentBytes', defaultValue: '{{actual}} file(s) are larger than the {{value}}-byte per-file limit and will be listed as exclusions.' },
    zipEntries: { key: 'importExport.export.limits.zipEntries', defaultValue: 'This tenant has {{actual}} files, more than the {{value}} a single package may hold.' },
    rowsPerEntity: { key: 'importExport.export.limits.rowsPerEntity', defaultValue: '{{entity}} has {{actual}} records, more than the {{value}} one entity may hold in a package.' },
    rowsPerPackage: { key: 'importExport.export.limits.rowsPerPackage', defaultValue: 'This tenant has {{actual}} records, more than the {{value}} a single package may hold.' },
  };
  const copy = keys[overage.limit];
  return translate(copy.key, {
    defaultValue: copy.defaultValue,
    actual: formatMigrationCount(overage.actual, locale),
    value: formatMigrationCount(overage.value, locale),
    entity: overage.entity ? migrationEntityLabel(overage.entity, translate) : '',
  });
}

/**
 * Why an export failed, as the admin's own language rather than the sentence
 * the worker wrote. A row that carries no code, or one whose values are
 * incomplete, falls back to the generic sentence and keeps the server's words
 * as technical detail — the convention the migration results panel follows.
 */
export const EXPORT_FAILURE_COPY = {
  limitRecords: '{{entity}} has more records than the {{value}} a single package may hold, so this export was stopped.',
  limitBytes: 'The files of this export passed the {{value}} a single package may hold. Export records only and try again.',
  limitFiles: 'This export has more files than the {{value}} a single package may hold.',
  artifactTooLarge: 'The {{format}} of this export came to {{size}}, more than the {{limit}} this installation stores in one file. Export records only, or ask your administrator to raise the storage file-size limit.',
  tooLarge: 'This export needs about {{required}} of memory, more than the {{available}} this installation gives to exports. {{entity}} is the largest part. Ask your administrator to raise the export memory limit.',
  runnerLost: 'The worker running this export reported a failure. Nothing was stored; run the export again.',
  noProgress: 'This export stopped reporting progress for more than {{minutes}} minutes and was marked failed. Run it again.',
  tenantImportActive: 'A full import into this workspace is not finished, so no export can run. Resume or confirm that import under Settings > Import/export > Imports, then start the export again.',
  unknown: 'The export failed before it could be written. Try again; if it keeps failing, contact support.',
  listLimit: 'This list has more than the {{value}} rows one export may hold. Narrow the filters and export again.',
  listTooLarge: 'The file came to {{size}}, more than the {{limit}} this installation stores in one file. Narrow the filters and export again.',
  requesterUnavailable: 'The person who started this export is no longer active.',
  permissionDenied: 'The person who started this export no longer has permission to read these records.',
  sessionEnded: 'The person who started this export signed out before it was finished.',
};

/** Which failure sentence each AMP limit reads as; byte limits are shown as sizes. */
const EXPORT_LIMIT_FAILURE_KEYS: Record<TenantExportLimitOverage['limit'], keyof typeof EXPORT_FAILURE_COPY> = {
  rowsPerEntity: 'limitRecords',
  rowsPerPackage: 'limitRecords',
  packageBytes: 'limitBytes',
  attachmentBytes: 'limitBytes',
  zipEntries: 'limitFiles',
};

export interface ExportFailureCopy {
  message: string;
  /** The server's own sentence, kept only when it is not what `message` says. */
  detail?: string;
}

export function exportFailureMessage(
  record: {
    exportKind?: string | null;
    error: string | null;
    errorCode?: TenantExportFailureCode | null;
    errorValues?: Record<string, string | number> | null;
  },
  translate: MigrationTranslate,
  locale = 'en'
): ExportFailureCopy | null {
  if (!record.error && !record.errorCode) return null;
  const values = record.errorValues ?? {};
  const copy = (key: keyof typeof EXPORT_FAILURE_COPY, parameters: Record<string, unknown>) =>
    translate(`importExport.export.failures.${key}`, { defaultValue: EXPORT_FAILURE_COPY[key], ...parameters });

  if (record.exportKind && record.errorCode === 'LIMIT' && values.value != null) {
    return { message: copy('listLimit', { value: formatMigrationCount(Number(values.value), locale) }) };
  }
  if (record.exportKind && record.errorCode === 'ARTIFACT_TOO_LARGE' && values.size != null && values.limit != null) {
    return {
      message: copy('listTooLarge', {
        size: formatMigrationBytes(Number(values.size), locale), limit: formatMigrationBytes(Number(values.limit), locale),
      }),
    };
  }
  if (record.errorCode === 'REQUESTER_UNAVAILABLE') return { message: copy('requesterUnavailable', {}) };
  if (record.errorCode === 'PERMISSION_DENIED') return { message: copy('permissionDenied', {}) };
  if (record.errorCode === 'SESSION_ENDED') return { message: copy('sessionEnded', {}) };
  if (record.errorCode === 'LIMIT' && values.value != null) {
    const limit = String(values.limit) as TenantExportLimitOverage['limit'];
    if (Object.hasOwn(EXPORT_LIMIT_FAILURE_KEYS, limit)) {
      const key = EXPORT_LIMIT_FAILURE_KEYS[limit];
      return {
        message: copy(key, {
          value: key === 'limitBytes' ? formatMigrationBytes(Number(values.value), locale) : formatMigrationCount(Number(values.value), locale),
          entity: values.entity ? migrationEntityLabel(String(values.entity), translate) : '',
        }),
      };
    }
  }
  if (record.errorCode === 'ARTIFACT_TOO_LARGE' && values.size != null && values.limit != null) {
    return {
      message: copy('artifactTooLarge', {
        format: exportArtifactLabel(String(values.kind), translate),
        size: formatMigrationBytes(Number(values.size), locale),
        limit: formatMigrationBytes(Number(values.limit), locale),
      }),
    };
  }
  if (record.errorCode === 'TOO_LARGE' && values.required != null && values.available != null) {
    return {
      message: copy('tooLarge', {
        required: formatMigrationBytes(Number(values.required) * 1024 * 1024, locale),
        available: formatMigrationBytes(Number(values.available) * 1024 * 1024, locale),
        entity: values.entity ? migrationEntityLabel(String(values.entity), translate) : '',
      }),
    };
  }
  if (record.errorCode === 'RUNNER_LOST') return { message: copy('runnerLost', {}) };
  if (record.errorCode === 'NO_PROGRESS' && values.minutes != null) {
    return { message: copy('noProgress', { minutes: formatMigrationCount(Number(values.minutes), locale) }) };
  }
  if (record.errorCode === 'TENANT_IMPORT_ACTIVE') return { message: copy('tenantImportActive', {}) };
  // Older jobs may contain arbitrary provider/SQL messages. Never render those
  // diagnostics, even when their stored code is absent or unrecognized.
  return { message: copy('unknown', {}) };
}
