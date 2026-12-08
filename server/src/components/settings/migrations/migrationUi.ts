import type { AssetTypeFieldKind } from '@alga-psa/types';
import type { AmpAuxiliaryTable, AmpEntityType } from '@alga-psa/migration-spec';
import { translateMigrationMessage } from './migrationMessages';
import {
  MIGRATION_UPLOAD_ERROR_CODES,
  type MigrationUploadErrorCode,
} from '@/lib/migrations/migrationUploadErrors';
import { formatBytes } from '@alga-psa/core/formatters';
import type {
  MigrationEntityProgress,
  MigrationJobState,
  MigrationOutcomeClaim,
  MigrationSkipProvenance,
  TenantExportExclusion,
  TenantExportFailureCode,
  TenantExportLimitOverage,
  TenantExportState,
} from '@/lib/migrations/types';

/** Visual tone + label for every migration job state. */
export interface MigrationStateBadge {
  label: string;
  variant: 'default' | 'default-muted' | 'success' | 'warning' | 'error' | 'info';
}

export const MIGRATION_STATE_BADGES: Record<MigrationJobState, MigrationStateBadge> = {
  uploaded: { label: 'Uploaded', variant: 'default-muted' },
  inspecting: { label: 'Inspecting', variant: 'info' },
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

type MigrationTranslate = (
  key: string,
  options: { defaultValue: string; [name: string]: unknown }
) => string;

/**
 * How to describe this job's skipped records. Only claims "same package" when
 * the claiming mappings actually came from this package; otherwise names the
 * prior migration (or says the rows matched existing entities). Returns null
 * when there are no skips or provenance is not yet loaded.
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
  const packageNames = provenance.entries
    .map((entry) => entry.sourceFileName)
    .filter((name): name is string => Boolean(name));
  if (packageNames.length === 0) {
    return translate('importExport.migration.results.skippedExistingEntity', {
      defaultValue: 'Skipped records were matched to existing entities.',
    });
  }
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
  products: 'Products',
  vendor_products: 'Vendor price list',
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
  contracts: 'Contracts',
  client_contracts: 'Client contracts',
  contract_lines: 'Contract lines',
  contract_line_services: 'Contract line services',
  contract_line_service_configs: 'Contract line service configuration',
  tax_regions: 'Tax regions',
  tax_rates: 'Tax rates',
  tax_rate_components: 'Tax rate components',
  service_prices: 'Service prices',
  invoices: 'Invoices',
  invoice_charges: 'Invoice charges',
  quotes: 'Quotes',
  quote_items: 'Quote items',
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
} satisfies Record<AmpAuxiliaryTable, string>;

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
    case 'uploaded':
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
    case 'uploaded':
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

/** States that change on their own and therefore warrant polling. */
export function isMigrationStateTransient(state: MigrationJobState): boolean {
  return ['uploaded', 'inspecting', 'preflighting', 'queued', 'applying'].includes(state);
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

export function formatMigrationTimestamp(value: string | null | undefined, locale: string): string {
  if (!value) {
    return '—';
  }
  const parsed = new Date(value);
  const intlLocale = ({ es: 'es-419', pt: 'pt-BR', xx: 'en', yy: 'en' } as Record<string, string>)[locale] ?? locale;
  return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleString(intlLocale);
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
  return migrationErrorMessage(error.error, translate(error.key, { defaultValue: error.defaultValue, ...error.values }), translate);
}

/** Known action failures are localized; unknown server diagnostics stay intact. */
export function migrationErrorMessage(error: unknown, fallback: string, translate: MigrationTranslate): string {
  if (!(error instanceof Error) || !error.message) return fallback;
  const copy = Object.hasOwn(MIGRATION_ACTION_ERRORS, error.message) ? MIGRATION_ACTION_ERRORS[error.message] : undefined;
  if (copy) return translate(copy.key, { defaultValue: copy.defaultValue });
  const stateErrors = [
    { pattern: /^Configuration cannot change while the job is (\w+)\.$/, key: 'configurationState', defaultValue: 'Configuration cannot change while the job is {{state}}.' },
    { pattern: /^Job in state (\w+) cannot be preflighted\.$/, key: 'preflightState', defaultValue: 'A job in state {{state}} cannot be preflighted.' },
    { pattern: /^Job in state (\w+) cannot be cancelled\.$/, key: 'cancelState', defaultValue: 'A job in state {{state}} cannot be cancelled.' },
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
  return error.message;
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
    defaultValue: 'Select all six non-empty ConnectWise CSV files with their documented filenames.',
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
    defaultValue: 'Unrecognized files: {{files}}. Use only the six listed ConnectWise CSV filenames.',
  },
  AMP_MSP_ACCOUNT_INVALID: {
    key: 'importExport.migration.errors.mspAccountInvalid',
    defaultValue: 'Use 1–80 letters, digits, dots, underscores or hyphens for the source account key, starting with a letter or digit.',
  },
  AMP_MSP_FILES_INVALID: {
    key: 'importExport.migration.errors.mspFilesInvalid',
    defaultValue: "Select the eight non-empty feed files with their original filenames.",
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
    defaultValue: "Unrecognized files: {{files}}. Use only the eight listed feeds with their original filenames.",
  },

  IMPORT_EXPORT_PERMISSION_DENIED: {
    key: 'importExport.migration.errors.permissionDenied',
    defaultValue: 'You do not have permission to import or export data.',
  },
  AMP_SPREADSHEET_INVALID: {
    key: 'importExport.migration.errors.invalidSpreadsheet',
    defaultValue: 'That spreadsheet could not be read. Check that it is a valid CSV or XLSX file and try again.',
  },
  AMP_NOT_SQLITE: {
    key: 'importExport.migration.errors.notAmpPackage',
    defaultValue: 'That file is not an AMP package. Upload a .amp file.',
  },
  AMP_UNSUPPORTED_FORMAT: {
    key: 'importExport.migration.errors.unsupportedAmpFormat',
    defaultValue: 'This package uses an older AMP format (a bare SQLite file, AMP 1.x), which is no longer supported. Export it again as an AMP 2 package.',
  },
  AMP_LIMIT_EXCEEDED: {
    key: 'importExport.migration.errors.tooLarge',
    defaultValue: 'This upload is larger than the maximum allowed size.',
  },
  AMP_UPLOAD_SIZE_MISMATCH: {
    key: 'importExport.migration.errors.sizeMismatch',
    defaultValue: 'The upload did not complete. Please try again.',
  },
  AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS: {
    key: 'importExport.migration.errors.noRecognizedHeaders',
    defaultValue: 'None of the columns in that spreadsheet were recognized. Check the header row and try again.',
  },
  AMP_PACKAGE_NO_IMPORTABLE_RECORDS: {
    key: 'importExport.migration.errors.noImportableRecords',
    defaultValue: 'This package contained no importable records.',
  },
  AMP_STORAGE_REJECTED: {
    key: 'importExport.migration.errors.storageRejected',
    defaultValue: 'The server rejected this upload. Ask your administrator to check the storage file-type configuration.',
  },
  AMP_SPREADSHEET_FAILED: {
    key: 'importExport.migration.errors.spreadsheetFailed',
    defaultValue: 'The spreadsheet could not be imported. Please try again.',
  },
  AMP_UPLOAD_FAILED: {
    key: 'importExport.migration.errors.uploadFailed',
    defaultValue: 'The package could not be uploaded. Please try again.',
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

/** Native target names differ from AMP entity names. Only translate display labels. */
export const MIGRATION_TARGET_ENTITIES = {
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
  handoff_history: 'handoff_activity',
  asset_associations: 'asset_links',
  time_period_types: 'time_period_kinds',
  sla_settings: 'service_policy_settings',
  sla_notification_thresholds: 'service_policy_alerts',
  service_categories: 'service_categories',
  document_default_folders: 'document_folder_rules',
  contracts: 'contracts',
  client_contracts: 'client_contracts',
  contract_lines: 'contract_lines',
  contract_line_services: 'contract_line_services',
  contract_line_service_configuration: 'contract_line_service_configs',
  tax_regions: 'tax_regions',
  tax_rates: 'tax_rates',
  tax_components: 'tax_rate_components',
  service_prices: 'service_prices',
  invoices: 'invoices',
  invoice_charges: 'invoice_charges',
  quotes: 'quotes',
  quote_items: 'quote_items',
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
  audit_logs: 'Audit logs',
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

export function migrationProgressStateLabel(state: string, translate: MigrationTranslate): string {
  if (state === 'pending') return translate('importExport.migration.states.pending', { defaultValue: 'Pending' });
  return migrationStateBadge(state as MigrationJobState, translate).label;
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
  VENDOR_PRODUCT_UNRESOLVED: 'Vendor price-list rows with no existing or staged product matching their SKU: {{count}}.',
  ORPHAN_NO_DEFAULT_CLIENT: 'Records without an organization ({{entity}}): {{count}}. Configure a default client for them.',
  LOCATION_REQUIRED_ADDRESS_MISSING: 'Location records missing required address fields: {{count}}.',
  ASSET_CUSTOM_FIELD_REQUIRED_MISSING: 'Asset records missing required custom fields: {{count}}. Complete these fields when editing the assets.',
  AMP_UNKNOWN_TABLE: 'Table "{{table}}" is not part of AMP 2.0.',
  BILLING_CARRIED_NOT_APPLIED: 'Billing records carried for reference and not created: {{count}}. Contracts, invoices, quotes and their catalogs travel in the package so an export is complete; this importer does not create them.',
};
/** The diagnostic codes with copy of their own, for contract tests. */
export const MIGRATION_DIAGNOSTIC_COPY_CODES = Object.keys(MIGRATION_DIAGNOSTIC_COPY);

const COUNTED_DIAGNOSTICS = new Set([
  'PRODUCT_SKU_MATCHES_EXISTING',
  'VENDOR_PRODUCT_UNRESOLVED',
  'ORPHAN_NO_DEFAULT_CLIENT',
  'LOCATION_REQUIRED_ADDRESS_MISSING',
  'ASSET_CUSTOM_FIELD_REQUIRED_MISSING',
  'BILLING_CARRIED_NOT_APPLIED'
]);

/** Translate only diagnostics whose code and fields retain the full meaning. */
export function migrationDiagnosticMessage(
  diagnostic: { code: string; message: string; recordCount?: number; entityType?: string; table?: string },
  translate: MigrationTranslate
): string {
  if (!Object.hasOwn(MIGRATION_DIAGNOSTIC_COPY, diagnostic.code) ||
      (COUNTED_DIAGNOSTICS.has(diagnostic.code) && diagnostic.recordCount === undefined) ||
      (diagnostic.code === 'ORPHAN_NO_DEFAULT_CLIENT' && !diagnostic.entityType) ||
      (diagnostic.code === 'AMP_UNKNOWN_TABLE' && !diagnostic.table)) {
    // A diagnostic without copy of its own may still carry a message code of
    // its own (CONFIG_TICKET_BOARD_MISMATCH carries BOARD_STATUS_INVALID and
    // friends); anything else is prose and passes through unchanged.
    return translateMigrationMessage(diagnostic.message, translate);
  }
  return translate(`importExport.migration.diagnostics.${diagnostic.code}`, {
    defaultValue: MIGRATION_DIAGNOSTIC_COPY[diagnostic.code as keyof typeof MIGRATION_DIAGNOSTIC_COPY],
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

export function exportArtifactLabel(kind: string, translate: MigrationTranslate): string {
  if (kind === 'amp') return translate('importExport.export.formats.amp', { defaultValue: 'AMP package' });
  if (kind === 'csv') return translate('importExport.export.formats.csv', { defaultValue: 'CSV bundle' });
  return kind;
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
  DOMAIN_NOT_PROVISIONED: '{{entity}}: this installation does not have this record type.',
  FIELDS_NOT_PROVISIONED: '{{entity}}: this installation does not have the fields {{fields}}.',
  COMMERCIAL_TIME: '{{count}} commercial time record(s) were left out.',
  ASSET_ATTRIBUTE_UNDECLARED: 'An inventory attribute with no declared field was left out.',
  DOCUMENTS_COMMERCIAL: '{{count}} billing-generated or commercially linked document(s), and the content that depends on them, were left out.',
  DOCUMENTS_RESTRICTED: '{{count}} private, draft, commercial or unclassified document(s), and the content that depends on them, were left out.',
  PRODUCT_ARTIFACTS: '{{count}} file(s) an earlier export of this tenant produced were left out; they stay available under Exports.',
  FOLDER_RULE_UNCLASSIFIED: 'A filing rule for commercial or unclassified content was left out.',
  THREAD_WITHOUT_ROOT: 'Conversation details with no exported first message were left out; the messages themselves travel.',
  PARENT_UNAVAILABLE: '{{entity}}: records whose required parent is not in this export were left out.',
};

const COUNTED_EXCLUSIONS = new Set(['COMMERCIAL_TIME', 'DOCUMENTS_COMMERCIAL', 'DOCUMENTS_RESTRICTED', 'PRODUCT_ARTIFACTS']);
const ENTITY_EXCLUSIONS = new Set(['DOMAIN_NOT_PROVISIONED', 'FIELDS_NOT_PROVISIONED', 'PARENT_UNAVAILABLE']);

export function exportExclusionDetailMessage(exclusion: TenantExportExclusion, translate: MigrationTranslate): string {
  const code = exclusion.code;
  const known = code != null && Object.hasOwn(EXPORT_EXCLUSION_COPY, code);
  const complete =
    known &&
    (!COUNTED_EXCLUSIONS.has(code!) || exclusion.count != null) &&
    (!ENTITY_EXCLUSIONS.has(code!) || Boolean(exclusion.entity)) &&
    (code !== 'FIELDS_NOT_PROVISIONED' || Boolean(exclusion.fields));
  if (!complete) return exclusion.detail;
  const message = translate(`importExport.export.exclusionDetails.${code}`, {
    defaultValue: EXPORT_EXCLUSION_COPY[code as keyof typeof EXPORT_EXCLUSION_COPY],
    count: exclusion.count,
    entity: exclusion.entity ? migrationEntityLabel(exclusion.entity, translate) : undefined,
    fields: exclusion.fields,
  });
  // A bare count needs no copy of its own: the statement already reads as one line.
  return (exclusion.occurrences ?? 1) > 1 ? `${message} (${exclusion.occurrences})` : message;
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
  runnerLost: 'The worker running this export reported a failure. Nothing was stored; run the export again.',
  noProgress: 'This export stopped reporting progress for more than {{minutes}} minutes and was marked failed. Run it again.',
  unknown: 'The export failed before it could be written. Try again; if it keeps failing, contact support.',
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

  if (record.errorCode === 'LIMIT' && values.value != null) {
    const limit = String(values.limit) as TenantExportLimitOverage['limit'];
    if (Object.hasOwn(EXPORT_LIMIT_FAILURE_KEYS, limit)) {
      const key = EXPORT_LIMIT_FAILURE_KEYS[limit];
      return {
        message: copy(key, {
          value: key === 'limitBytes' ? formatBytes(Number(values.value)) : formatMigrationCount(Number(values.value), locale),
          entity: values.entity ? migrationEntityLabel(String(values.entity), translate) : '',
        }),
      };
    }
  }
  if (record.errorCode === 'ARTIFACT_TOO_LARGE' && values.size != null && values.limit != null) {
    return {
      message: copy('artifactTooLarge', {
        format: exportArtifactLabel(String(values.kind), translate),
        size: formatBytes(Number(values.size)),
        limit: formatBytes(Number(values.limit)),
      }),
    };
  }
  if (record.errorCode === 'RUNNER_LOST') return { message: copy('runnerLost', {}) };
  if (record.errorCode === 'NO_PROGRESS' && values.minutes != null) {
    return { message: copy('noProgress', { minutes: formatMigrationCount(Number(values.minutes), locale) }) };
  }
  return { message: copy('unknown', {}), detail: record.error ?? undefined };
}
