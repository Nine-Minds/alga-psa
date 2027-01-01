// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AMP_AUXILIARY_TABLES, AMP_ENTITY_TABLES } from '@alga-psa/migration-spec';
import type { MigrationJobDetails, MigrationJobState } from '../../../lib/migrations/types';
import {
  MIGRATION_FIELD_KINDS, MIGRATION_FIELD_OWNERSHIP_LABELS, MIGRATION_FIELD_RESOLUTION_LABELS,
  MIGRATION_MATCH_KEY_LABELS, MIGRATION_OUTCOME_LABELS,
  MIGRATION_STATE_BADGES, MIGRATION_STEPS, MIGRATION_TARGET_ENTITIES,
  migrationAssetTypeLabel, migrationDiagnosticMessage, migrationDiffFieldLabel,
  migrationEntityLabel, migrationErrorMessage, migrationFieldKindLabel,
  migrationFieldOwnershipLabel, migrationFieldResolutionLabel, migrationMatchKeyLabel,
  migrationOutcomeBadge, migrationOutcomeLabel, migrationProgressStateBadge, migrationProgressStateLabel,
  migrationStateBadge, migrationStepLabel, migrationTargetEntityLabel, migrationUploadErrorCopy,
} from '../../../components/settings/migrations/migrationUi';

const locale = vi.hoisted(() => ({ language: 'fr' }));
const locales = ['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'];
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const i18n = createInstance();
  const resources = Object.fromEntries(['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'].map(language => [language, {
    'msp/settings': JSON.parse(readFileSync(resolve(__dirname, `../../../../public/locales/${language}/msp/settings.json`), 'utf8')),
    'msp/assets': JSON.parse(readFileSync(resolve(__dirname, `../../../../public/locales/${language}/msp/assets.json`), 'utf8')),
  }]));
  await i18n.init({ resources, fallbackLng: false, interpolation: { escapeValue: false } });
  return { useFormatters: () => ({ formatDate: String }), useTranslation: (namespace: string) => ({ t: i18n.getFixedT(locale.language, namespace), i18n: { language: locale.language } }) };
});
const actions = vi.hoisted(() => ({ cancel: vi.fn(), summary: vi.fn(), records: vi.fn(), provenance: vi.fn(), retained: vi.fn(), jobs: vi.fn(), details: vi.fn(), options: vi.fn(), preflight: vi.fn(), preflightRecords: vi.fn(), resolveConflict: vi.fn(), setImporterWins: vi.fn(), save: vi.fn(), execute: vi.fn(), runPreflight: vi.fn(), csv: vi.fn(), limit: vi.fn(async () => ({ maxFileSize: 500 * 1024 * 1024 })), upload: vi.fn(async ({ file }: any) => ({ file_id: 'file-1', file_name: file.name, mime_type: file.type, file_size: file.size })) }));
vi.mock('@/lib/migrations/tenantImportActions', () => ({}));
vi.mock('@/lib/migrations/migrationActions', () => ({
  cancelMigrationJob: actions.cancel, getMigrationOutcomeSummary: actions.summary,
  getMigrationOutcomeRecords: actions.records, getMigrationSkipProvenance: actions.provenance,
  getMigrationRetainedHistory: actions.retained,
  listMigrationJobs: actions.jobs, getMigrationJobDetails: actions.details,
  getMigrationConfigurationOptions: actions.options, getMigrationPreflightReport: actions.preflight,
  getMigrationPreflightRecords: actions.preflightRecords,
  resolveMigrationConflict: actions.resolveConflict,
  setMigrationRecordImporterWinsFields: actions.setImporterWins,
  saveMigrationConfiguration: actions.save, executeMigrationJob: actions.execute, preflightMigrationJob: actions.runPreflight, getMigrationReportCsv: actions.csv,
  getMigrationUploadLimit: actions.limit,
  getMigrationPullCapabilities: async () => ({ sources: [], outboundAddresses: [], allowPrivateAddresses: false }),
  listMigrationSourceConnections: async () => [],
}));
// Source files travel through the chunked session client now; the dialog's own
// behaviour is what these cases are about, not the transport.
vi.mock('@alga-psa/documents/lib/uploadSessionClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/documents/lib/uploadSessionClient')>()),
  uploadFileInSession: actions.upload,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, options, value, onValueChange, placeholder }: any) => (
  <select id={id} value={value} onChange={event => onValueChange(event.target.value)}>
    <option value="">{placeholder}</option>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>
) }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, variant, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <span /> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children, variant }: any) => <span data-variant={variant}>{children}</span> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div role="alert">{children}</div>, AlertDescription: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: ({ isOpen, title, message, confirmLabel, cancelLabel, onConfirm, onClose, isConfirming }: any) => isOpen ? (
  <div role="dialog" aria-label={title}><p>{message}</p><button disabled={isConfirming} onClick={onConfirm}>{confirmLabel}</button><button onClick={onClose}>{cancelLabel}</button></div>
) : null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => isOpen ? <div role="dialog">{children}{footer}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div>,
}));
import { SPREADSHEET_FIELD_LABELS, spreadsheetFieldLabel } from '../../../components/settings/migrations/spreadsheetMappingLabels';
import { spreadsheetMappingTargets } from '@alga-psa/migration-connectors/spreadsheetMapping';
import { MIGRATION_SPREADSHEET_ENTITY_TYPES } from '../../../lib/migrations/types';
import MigrationRunPanel from '../../../components/settings/migrations/MigrationRunPanel';
import MigrationResultsPanel from '../../../components/settings/migrations/MigrationResultsPanel';
import MigrationJobsHome from '../../../components/settings/migrations/MigrationJobsHome';
import MigrationJobDetail from '../../../components/settings/migrations/MigrationJobDetail';
import MigrationConfigurePanel from '../../../components/settings/migrations/MigrationConfigurePanel';
import MigrationPreflightPanel from '../../../components/settings/migrations/MigrationPreflightPanel';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const progress = { phase: 1, state: 'pending', plannedCount: 3, appliedCount: 1, skippedCount: 0, failedCount: 2 };
const details = { migrationJobId: 'job-123', state: 'queued', sourceFileName: 'Customer.amp', configuration: {}, entityCounts: { contacts: progress, work_items: progress } } as unknown as MigrationJobDetails;
const copy = (language = locale.language) => JSON.parse(readFileSync(resolve(__dirname, `../../../../public/locales/${language}/msp/settings.json`), 'utf8')).importExport.migration;
const translator = (namespace = 'msp/settings') => renderHook(() => useTranslation(namespace)).result.current.t;
const element = (id: string) => document.getElementById(id)!;

beforeEach(() => {
  vi.resetAllMocks();
  locale.language = 'fr';
  actions.options.mockResolvedValue({ stagedEntityTypes: [], assetTypes: [], packageAssetTypeNames: [], packageAssetCustomFields: [] });
  actions.cancel.mockResolvedValue(undefined);
  actions.summary.mockResolvedValue([{ entityType: 'work_items', created: 1, skipped: 0, failed: 0 }]);
  actions.records.mockResolvedValue([{ stagedRecordId: 'row-1', sourceRecordId: 'SOURCE-123', entityType: 'work_items', action: 'created', targetEntityType: 'project_tasks', targetEntityId: 'TARGET-123', errors: [], warnings: [] }]);
  actions.provenance.mockResolvedValue(null);
  // The results panel claims nothing about retention until this resolves; null
  // is the same "no claim" default the provenance report takes.
  actions.retained.mockResolvedValue(null);
  actions.jobs.mockResolvedValue([details]);
  actions.details.mockResolvedValue(details);
  actions.preflight.mockResolvedValue(null);
  actions.preflightRecords.mockResolvedValue({
    records: [],
    totalCount: 0,
    outcomeCounts: { matched: 0, new: 0, skipped: 0, conflict: 0 },
    jobOutcomeCounts: { matched: 0, new: 0, skipped: 0, conflict: 0 },
    entityTypes: [],
    hasMore: false,
  });
  actions.resolveConflict.mockResolvedValue({ state: 'ready', issues: [], plan: [], preflightedAt: '2026-12-02T08:45:00Z' });
  actions.setImporterWins.mockResolvedValue({ migrationStagedRecordId: 'rec-1', importerWinsFields: [], fieldDifferences: [] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it.each(['en', 'af', ...locales, 'xx', 'yy'])('translates record selection and exclusions in %s', language => {
  const pack = copy(language);
  expect(Object.keys(pack.selection).sort()).toEqual(Object.keys(copy('en').selection).sort());
  expect(Object.keys(pack.selection.omit).sort()).toEqual(Object.keys(copy('en').selection.omit).sort());
  for (const value of [pack.errors.recordTypeInvalid, pack.errors.recordTypeRequired, pack.pull.feedState.excluded,
    pack.conversion.excludedReference, pack.selection.connectWisePullComments, ...Object.values(pack.selection.omit)]) expect(value).toMatch(/\S/);
  expect(pack.pull.limit.unknownPackage).toContain('{{selected}}');
  expect(pack.pull.limit.unknownPackage).toContain('{{limit}}');
  expect(pack.selection.excludedCount).toContain('{{atSource}}');
  if (language !== 'xx' && language !== 'yy') {
    expect(pack.errors.cwFilesInvalid).toContain('ConnectWise');
    expect(pack.errors.mspFilesInvalid).toContain('XLSX');
  }
});

it('explains the selected file set and workbook option in English and French', () => {
  for (const [code, key, en, fr] of [
    ['AMP_CW_FILES_INVALID', 'cwFilesInvalid', 'selected record types', 'types d’enregistrements choisis'],
    ['AMP_MSP_FILES_INVALID', 'mspFilesInvalid', 'one XLSX workbook', 'un seul classeur XLSX'],
  ]) {
    const upload = migrationUploadErrorCopy(code);
    expect(upload.defaultValue).toBe(copy('en').errors[key]);
    expect(upload.defaultValue).toContain(en);
    expect(translator()(upload.key)).toContain(fr);
  }
});

describe.each(locales)('AMP in %s with English fallback disabled', language => {
  beforeEach(() => { locale.language = language; });

  it('translates every state, lifecycle step, entity, target type and custom field kind', () => {
    const t = translator(), pack = copy();
    expect(Object.keys(pack.entities).sort()).toEqual([...AMP_ENTITY_TABLES, ...AMP_AUXILIARY_TABLES].sort());
    for (const state of Object.keys(MIGRATION_STATE_BADGES) as MigrationJobState[]) {
      expect(migrationStateBadge(state, t)).toEqual({ label: pack.states[state], variant: MIGRATION_STATE_BADGES[state].variant });
      expect(migrationOutcomeBadge(state, {}, t)).toEqual(migrationStateBadge(state, t));
    }
    for (const state of ['pending', 'applying', 'completed', 'cancelled']) expect(migrationProgressStateLabel(state, t)).toBe(pack.states[state]);
    // A phase row carries its state's tone; only a phase not started is neutral.
    expect(['pending', 'applying', 'completed', 'failed'].map((state) => migrationProgressStateBadge(state, t).variant))
      .toEqual(['default-muted', 'info', 'success', 'error']);
    for (const step of MIGRATION_STEPS) expect(migrationStepLabel(step, t)).toBe(pack.steps[step]);
    expect(pack.entities.time_entries).not.toBe(pack.entities.time_records);
    for (const entity of [...AMP_ENTITY_TABLES, ...AMP_AUXILIARY_TABLES]) expect(migrationEntityLabel(entity, t)).toBe(pack.entities[entity]);
    for (const [target, entity] of Object.entries(MIGRATION_TARGET_ENTITIES)) expect(migrationTargetEntityLabel(target, t)).toBe(pack.entities[entity]);
    for (const target of Object.keys(pack.targetEntities)) expect(migrationTargetEntityLabel(target, t)).toBe(pack.targetEntities[target]);
    for (const kind of Object.keys(MIGRATION_FIELD_KINDS) as (keyof typeof MIGRATION_FIELD_KINDS)[]) expect(migrationFieldKindLabel(kind, t)).toBe(pack.customFields.kinds[kind]);
    for (const outcome of Object.keys(MIGRATION_OUTCOME_LABELS) as (keyof typeof MIGRATION_OUTCOME_LABELS)[]) {
      expect(migrationOutcomeLabel(outcome, t)).toBe(pack.preflight.outcomes[outcome]);
    }
    for (const key of Object.keys(MIGRATION_MATCH_KEY_LABELS) as (keyof typeof MIGRATION_MATCH_KEY_LABELS)[]) {
      expect(migrationMatchKeyLabel(key, t)).toBe(pack.preflight.matchKeys[key]);
    }
    for (const ownership of Object.keys(MIGRATION_FIELD_OWNERSHIP_LABELS) as (keyof typeof MIGRATION_FIELD_OWNERSHIP_LABELS)[]) {
      expect(migrationFieldOwnershipLabel(ownership, t)).toBe(pack.preflight.fieldOwnership[ownership]);
    }
    for (const resolution of Object.keys(MIGRATION_FIELD_RESOLUTION_LABELS) as (keyof typeof MIGRATION_FIELD_RESOLUTION_LABELS)[]) {
      expect(migrationFieldResolutionLabel(resolution, t)).toBe(pack.preflight.fieldResolution[resolution]);
    }
    expect(migrationDiffFieldLabel('serial_number', t)).toBe(pack.preflight.fields.serial_number);
    expect(migrationDiffFieldLabel('attributes.cost_center', t)).toBe(
      t('importExport.migration.preflight.fields.customAttribute', { name: 'Cost center' })
    );
    expect(migrationEntityLabel('future_entity', t)).toBe('future_entity');
    expect(migrationTargetEntityLabel('future_target', t)).toBe('future_target');
  });


  it('formats every timestamp with the application locale on an en-US host', async () => {
    const timestamp = '2026-12-02T08:45:00Z';
    const expectedLocale = language === 'es' ? 'es-419' : language === 'pt' ? 'pt-BR' : language;
    const nativeFormat = Date.prototype.toLocaleString;
    const expected = nativeFormat.call(new Date(timestamp), expectedLocale);
    const format = vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (this: Date, locale, options) {
      return nativeFormat.call(this, locale ?? 'en-US', options);
    });
    const dated = { ...details, state: 'completed' as const, createdAt: timestamp, completedAt: timestamp };
    actions.jobs.mockResolvedValue([dated]);
    actions.details.mockResolvedValue(dated);
    actions.preflight.mockResolvedValue({ preflightedAt: timestamp, issues: [], plan: [{ entityType: 'time_entries', stagedCount: 1, toSkipIdentityMapped: 1 }] });
    const counts = { matched: 0, new: 0, skipped: 1, conflict: 0 };
    actions.preflightRecords.mockResolvedValue({
      records: [{
        migrationStagedRecordId: 'work', entityType: 'time_entries', plannedOutcome: 'skipped',
        recordLabel: timestamp, recordSubtitle: 'Alex', targetDisplayName: timestamp,
        conflictCandidates: [], fieldDifferences: [], validationErrors: [],
      }],
      totalCount: 1, outcomeCounts: counts, jobOutcomeCounts: counts, entityTypes: ['time_entries'], hasMore: false,
    });
    actions.records.mockResolvedValue([{ stagedRecordId: 'row-1', sourceRecordId: 'SOURCE-123', entityType: 'contacts', action: 'created', targetEntityType: 'contacts', targetEntityId: 'TARGET-123', createdAt: timestamp, errors: [], warnings: [] }]);
    try {
      render(<MigrationJobsHome onSelectJob={vi.fn()} />);
      expect(await screen.findByText(expected)).toBeTruthy();
      cleanup();
      render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
      expect(await screen.findByText(new RegExp(copy().detail.uploaded.replace('{{timestamp}}', '').trim()))).toHaveTextContent(expected);
      cleanup();
      render(<MigrationPreflightPanel details={dated} onStateChanged={vi.fn()} />);
      expect(await screen.findByText(translator()('importExport.migration.preflight.preflightedAt', { timestamp: expected }))).toBeTruthy();
      expect(await screen.findAllByText(expected)).toHaveLength(2);
      expect(screen.queryByText(timestamp)).toBeNull();
      cleanup();
      render(<MigrationResultsPanel details={dated} />);
      expect(await screen.findByText(translator()('importExport.migration.results.finishedAt', { timestamp: expected }))).toBeTruthy();
      expect(await screen.findByText(expected)).toBeTruthy();
      expect(format.mock.calls.length).toBeGreaterThanOrEqual(5);
      for (const [locale] of format.mock.calls) expect(locale).toBe(expectedLocale);
    } finally {
      format.mockRestore();
    }
  });

  it('localizes seeded asset types while preserving tenant names, edits and saved slugs', async () => {
    const seeded = [
      ['workstation', 'Workstation'], ['network_device', 'Network Device'], ['server', 'Server'],
      ['mobile_device', 'Mobile Device'], ['printer', 'Printer'], ['unknown', 'Unknown'],
    ];
    const assetTypes = seeded.map(([slug, name]) => ({ slug, name, isBuiltin: true, fields: [] }));
    const configuration = { assets: { assetTypeMapping: { Source: 'workstation' } } };
    actions.options.mockResolvedValue({ stagedEntityTypes: ['assets'], assetTypes, packageAssetTypeNames: ['Source'], packageAssetCustomFields: [] });
    const onSaved = vi.fn();
    const view = render(<MigrationConfigurePanel details={{ ...details, configuration }} onSaved={onSaved} />);
    await screen.findByRole('button', { name: copy().configure.save });
    const checkLabels = () => {
      const pack = JSON.parse(readFileSync(resolve(__dirname, `../../../../public/locales/${locale.language}/msp/assets.json`), 'utf8'));
      for (const [slug] of seeded) {
        expect(screen.getByRole('option', { name: pack.quickAddAsset.assetTypes[slug] })).toHaveValue(slug);
      }
      const tAssets = translator('msp/assets');
      for (const [slug, name] of seeded) {
        expect(migrationAssetTypeLabel({ slug, name: `Tenant ${name}`, isBuiltin: true }, tAssets)).toBe(`Tenant ${name}`);
        expect(migrationAssetTypeLabel({ slug, name, isBuiltin: false }, tAssets)).toBe(name);
      }
      expect(migrationAssetTypeLabel({ slug: 'future_type', name: 'Future Type', isBuiltin: true }, tAssets)).toBe('Future Type');
    };
    checkLabels();
    fireEvent.change(element('amp-config-asset-type-mapping-0-select'), { target: { value: 'printer' } });
    locale.language = language === 'fr' ? 'de' : 'fr';
    view.rerender(<MigrationConfigurePanel details={{ ...details, configuration }} onSaved={onSaved} />);
    checkLabels();
    expect(element('amp-config-asset-type-mapping-0-select')).toHaveValue('printer');
    expect(actions.options).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: copy().configure.save }));
    await waitFor(() => expect(actions.save).toHaveBeenCalledExactlyOnceWith('job-123', expect.objectContaining({ assets: { assetTypeMapping: { Source: 'printer' }, customFieldMapping: {} } })));
  });

  it('renders progress, all headings, waiting copy and the cancel interaction without changing arguments', async () => {
    const pack = copy(), onStateChanged = vi.fn();
    const view = render(<MigrationRunPanel details={details} onStateChanged={onStateChanged} />);
    expect(screen.getByText(pack.run.description)).toBeTruthy();
    for (const heading of Object.values(pack.run.columns) as string[]) expect(screen.getByRole('columnheader', { name: heading })).toBeTruthy();
    expect(screen.getByText(pack.entities.work_items)).toBeTruthy();
    expect(screen.getAllByText(pack.states.pending)).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: pack.run.cancel }));
    const dialog = screen.getByRole('dialog', { name: pack.run.cancelTitle });
    expect(within(dialog).getByText(pack.run.cancelMessage)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: pack.run.keepRunning }));
    expect(actions.cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: pack.run.cancel }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: pack.run.cancel }));
    await waitFor(() => expect(onStateChanged).toHaveBeenCalledOnce());
    expect(actions.cancel).toHaveBeenCalledExactlyOnceWith('job-123');
    view.rerender(<MigrationRunPanel details={{ ...details, entityCounts: {} }} onStateChanged={onStateChanged} />);
    expect(screen.getByText(pack.run.waiting)).toBeTruthy();
    actions.cancel.mockRejectedValueOnce(null);
    fireEvent.click(screen.getByRole('button', { name: pack.run.cancel }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: pack.run.cancel }));
    expect(await screen.findByRole('alert')).toHaveTextContent(pack.run.cancelError);
    actions.cancel.mockRejectedValueOnce(new Error('Job in state completed cannot be cancelled.'));
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: pack.run.cancel })).not.toBeDisabled());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: pack.run.cancel }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(translator()('importExport.migration.errors.cancelState', { state: pack.states.completed })));
  });

  it('translates known errors and structured diagnostics without guessing at dynamic prose', () => {
    const t = translator(), pack = copy();
    expect(migrationErrorMessage(new Error('Permission denied for imports & exports'), 'fallback', t)).toBe(pack.errors.permissionDenied);
    expect(migrationErrorMessage(new Error('Permission denied: service:create is required for new catalog items.'), 'fallback', t))
      .toBe(pack.errors.catalogCreatePermissionDenied);
    expect(migrationErrorMessage(new Error('AMP_PERMISSION_DENIED:billing:create'), 'fallback', t))
      .toBe(pack.messages.AMP_PERMISSION_DENIED.replace('{{permission}}', 'billing:create'));
    expect(migrationErrorMessage(new Error('Missing attachment exclusion report page.'), 'fallback', t))
      .toBe(pack.preflight.errors.downloadExclusions);
    expect(migrationErrorMessage(new Error('Job in state completed cannot be cancelled.'), 'fallback', t)).toBe(t('importExport.migration.errors.cancelState', { state: pack.states.completed }));
    for (const [code, value] of Object.entries(pack.diagnostics)) {
      expect(migrationDiagnosticMessage({ code, message: 'server prose', recordCount: 2, entityType: 'contacts', table: 'source_table' }, t)).toBe(t(`importExport.migration.diagnostics.${code}`, { count: 2, entity: pack.entities.contacts, table: 'source_table' }));
      expect(value).not.toBe('');
    }
    expect(migrationDiagnosticMessage({ code: 'PRODUCT_SKU_MATCHES_EXISTING', message: 'retain incomplete diagnostic' }, t)).toBe('retain incomplete diagnostic');
    expect(migrationDiagnosticMessage({ code: 'ASSET_TYPE_UNMAPPED', message: 'Source type: My custom type' }, t)).toBe('Source type: My custom type');
    expect(migrationErrorMessage(new Error('Unstructured server detail'), 'fallback', t)).toBe('Unstructured server detail');
    const masked = Object.assign(new Error('Minified React error #441; visit https://react.dev/errors/441'), { digest: '1375682503' });
    expect(migrationErrorMessage(masked, 'fallback', t)).toBe(`fallback ${t('importExport.migration.errors.serverNoDetailsReference', { reference: '1375682503' })}`);
    expect(migrationErrorMessage(new Error('Minified React error #441; visit https://react.dev/errors/441'), 'fallback', t)).toBe(`fallback ${pack.errors.serverNoDetails}`);
  });
});

it('localizes missing parents in failed contract and time entry outcomes', async () => {
  actions.records.mockResolvedValue([
    { stagedRecordId: 'a', sourceRecordId: 'agreement', entityType: 'contracts', action: 'failed', errors: ['CONTRACT_OWNER_UNAVAILABLE'], warnings: [] },
    { stagedRecordId: 'c', sourceRecordId: 'denied', entityType: 'time_entries', action: 'failed', errors: ['TIME_ENTRY_SCOPE_DENIED'], warnings: [] },
    { stagedRecordId: 'b', sourceRecordId: 'work', entityType: 'time_entries', action: 'failed', errors: ['TIME_ENTRY_TICKET_UNAVAILABLE'], warnings: [] },
  ]);
  render(<MigrationResultsPanel details={{ ...details, state: 'completed' }} />);
  expect(await screen.findByText(copy().messages.CONTRACT_OWNER_UNAVAILABLE)).toBeTruthy();
  expect(screen.getByText(copy().messages.TIME_ENTRY_SCOPE_DENIED)).toBeTruthy();
  expect(screen.getByText(copy().messages.TIME_ENTRY_TICKET_UNAVAILABLE)).toBeTruthy();
});

it('updates result filter and target labels on a language switch without reloading records', async () => {
  const view = render(<MigrationResultsPanel details={{ ...details, state: 'completed' }} />);
  await screen.findByText('SOURCE-123');
  expect(within(element('migration-results-filter-entity')).getByRole('option', { name: copy().entities.work_items })).toHaveValue('work_items');
  locale.language = 'sv';
  view.rerender(<MigrationResultsPanel details={{ ...details, state: 'completed' }} />);
  expect(within(element('migration-results-filter-entity')).getByRole('option', { name: copy().entities.work_items })).toHaveValue('work_items');
  expect(screen.getByText('TARGET-123').parentElement).toHaveTextContent(`${copy().entities.work_items}: TARGET-123`);
  expect(actions.summary).toHaveBeenCalledOnce();
  expect(actions.records).toHaveBeenCalledOnce();
  expect(actions.provenance).toHaveBeenCalledOnce();
  fireEvent.change(element('migration-results-filter-entity'), { target: { value: 'work_items' } });
  await waitFor(() => expect(actions.records).toHaveBeenLastCalledWith('job-123', { entityType: 'work_items', action: undefined, limit: 200 }));
});

it('updates the lifecycle labels without restarting the job fetch', async () => {
  const view = render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText('Customer.amp');
  for (const step of MIGRATION_STEPS) expect(element(`amp-step-${step}-button`)).toHaveTextContent(copy().steps[step]);
  locale.language = 'de';
  view.rerender(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  for (const step of MIGRATION_STEPS) expect(element(`amp-step-${step}-button`)).toHaveTextContent(copy().steps[step]);
  expect(actions.details).toHaveBeenCalledOnce();
});

it('renders all six field kinds while preserving custom field names and saved values', async () => {
  const kinds = Object.keys(MIGRATION_FIELD_KINDS);
  const configuration = { assets: { assetTypeMapping: { Source: 'custom' } } };
  actions.options.mockResolvedValue({ stagedEntityTypes: ['assets'], assetTypes: [{ slug: 'custom', name: 'Custom', isBuiltin: false, fields: kinds.map(kind => ({ key: kind, label: `Field-${kind}`, kind })) }], packageAssetTypeNames: ['Source'], packageAssetCustomFields: [{ assetTypeName: 'Source', fieldName: 'Header', sampleValue: 'User data', recordCount: 1 }] });
  const view = render(<MigrationConfigurePanel details={{ ...details, configuration }} onSaved={vi.fn()} />);
  await screen.findByText('Header');
  for (const kind of kinds) expect(screen.getByRole('option', { name: `Field-${kind} · ${copy().customFields.kinds[kind]}` })).toHaveValue(kind);
  locale.language = 'pl';
  view.rerender(<MigrationConfigurePanel details={{ ...details, configuration }} onSaved={vi.fn()} />);
  for (const kind of kinds) expect(screen.getByRole('option', { name: `Field-${kind} · ${copy().customFields.kinds[kind]}` })).toHaveValue(kind);
  expect(actions.options).toHaveBeenCalledOnce();
});

it('renders translated failed counts in the job list', async () => {
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  await screen.findByText('Customer.amp');
  expect(screen.getAllByText(`(${translator()('importExport.migration.home.failedCount', { count: 2 })})`)).toHaveLength(2);
});

it('renders a rejected job\'s persisted findings with translated captions and protocol identifiers', async () => {
  // The findings used to be the upload response; a conversion now outlives the
  // dialog, so they are read from the job the background job wrote them on.
  actions.details.mockResolvedValue({
    ...details,
    state: 'rejected',
    failureCode: 'package_rejected',
    error: 'AMP_INVALID_VALUE: Contract ends before it starts.\nAMP_INVALID_VALUE: Invalid time entry interval.',
    failureDiagnostics: [
      { code: 'AMP_UNKNOWN_TABLE', message: 'Table is not allowed', table: 'source_table', recordId: 'ROW-42' },
      { code: 'AMP_INVALID_VALUE', messageCode: 'CONTRACT_DATE_ORDER', message: 'Contract ends before it starts.', table: 'contracts' },
      { code: 'AMP_INVALID_VALUE', messageCode: 'TIME_ENTRY_INTERVAL_INVALID', message: 'Invalid time entry interval.', table: 'time_entries' },
    ],
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText('AMP_UNKNOWN_TABLE');
  const findings = screen.getByTestId('amp-job-findings').textContent;
  expect(findings).toContain(copy().diagnostics.CONTRACT_DATE_ORDER);
  expect(findings).toContain(copy().diagnostics.TIME_ENTRY_INTERVAL_INVALID);
  expect(document.body).not.toHaveTextContent('Contract ends before it starts.');
  expect(document.body).not.toHaveTextContent('Invalid time entry interval.');
  expect(screen.getByText(/source_table.*ROW-42/)).toHaveTextContent(translator()('importExport.migration.upload.tableCaption', { table: 'source_table' }));
  expect(screen.getByText(/source_table.*ROW-42/)).toHaveTextContent(translator()('importExport.migration.upload.recordCaption', { recordId: 'ROW-42' }));
});

it('translates operator exclusions on a rejected job', async () => {
  actions.details.mockResolvedValue({
    ...details, state: 'rejected', failureCode: 'package_rejected', failureDiagnostics: [],
    conversionNotes: [
      { code: 'RECORD_TYPE_EXCLUDED', message: 'English fallback', params: { type: 'assets' } },
    ],
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  const panel = await screen.findByTestId('amp-job-conversion-notes');
  expect(panel).toHaveTextContent(translator()('importExport.migration.selection.excluded', { name: copy().entities.assets }));
  expect(panel).not.toHaveTextContent('English fallback');
});

it('shows the conversion\'s own notes on a prepared job, translated, with the count behind the bound', async () => {
  // A valid package can still have carried surprises: a skipped row, a column
  // that became a custom field. The dialog used to show these after staging; it
  // closes before the conversion finishes now, so the job has to.
  actions.details.mockResolvedValue({
    ...details,
    state: 'needs_configuration',
    conversionNotes: [
      { code: 'RECORD_TYPE_EXCLUDED', message: 'English fallback', params: { type: 'assets', atSource: 27 } },
      { code: 'EXCLUDED_REFERENCE_CLEARED', message: 'English fallback', params: { column: 'Config_RecID', count: 640 } },
      { code: 'CSV_UNRESOLVED_REFERENCE', message: 'English fallback', sourceRow: 12, params: { feed: 'tickets.csv', column: 'company', value: 'ACME', target: 'organizations' } },
    ],
    conversionNoteCount: 240,
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  const panel = await screen.findByTestId('amp-job-conversion-notes');
  expect(panel).toHaveTextContent(copy().detail.conversionNotes);
  // Translated through the conversion map, not the connector's English prose.
  expect(panel).toHaveTextContent(translator()('importExport.migration.conversion.unresolved', { feed: 'tickets.csv', column: 'company', value: 'ACME', target: 'organizations' }));
  expect(panel).toHaveTextContent(translator()('importExport.migration.selection.excludedCount', { name: copy().entities.assets, atSource: 27 }));
  expect(panel).toHaveTextContent(translator()('importExport.migration.conversion.excludedReference', { column: 'Config_RecID', count: 640 }));
  expect(panel).not.toHaveTextContent('English fallback');
  expect(panel).toHaveTextContent(translator()('importExport.migration.detail.conversionNotesMore', { notes: 237 }));
});

it('says how a CSV file was read, with a tab named and the decimal mark shown', async () => {
  actions.details.mockResolvedValue({
    ...details,
    state: 'needs_configuration',
    conversionNotes: [
      { code: 'CSV_FILE_FORMAT', message: 'English fallback', params: { encoding: 'windows-1252', delimiter: '\t', decimalMark: 'comma' } },
      { code: 'CSV_AMBIGUOUS_VALUE', message: 'English fallback', sourceRow: 4, params: { column: 'Preis' } },
    ],
    conversionNoteCount: 2,
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  const panel = await screen.findByTestId('amp-job-conversion-notes');
  expect(panel).toHaveTextContent(translator()('importExport.migration.conversion.fileFormat', {
    encoding: 'Windows-1252', delimiter: copy().conversion.tab, decimalMark: ',',
  }));
  expect(panel).toHaveTextContent(translator()('importExport.migration.conversion.ambiguousValue', { column: 'Preis' }));
  expect(panel).not.toHaveTextContent('English fallback');
});

it('names the row of a CSV file that could not be read, and the file of an export that has several', async () => {
  const failed = {
    ...details, state: 'failed', failureCode: 'csv_column_count', error: 'CSV file /tmp/amp-prepare-x/tickets.csv: row 7 has 3 columns',
    failureDiagnostics: [{ code: 'csv_column_count', message: 'English fallback', file: 'tickets.csv', row: 7, found: 3, expected: 5 }],
  };
  const sentence = translator()('importExport.migration.failures.csvColumnCount', { row: 7, found: 3, expected: 5 });
  actions.details.mockResolvedValue({ ...failed, sourceType: 'generic', sourceFiles: [] });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText(sentence);
  expect(document.body).not.toHaveTextContent('/tmp/');
  expect(document.body).not.toHaveTextContent('English fallback');
  cleanup();

  // An uploaded export lists no source files; only a pulled one does.
  actions.details.mockResolvedValue({ ...failed, sourceType: 'connectwise-psa-csv', sourceFiles: [] });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText(`tickets.csv: ${sentence}`);
});

it.each([
  ['spreadsheet_unreadable_workbook', 'spreadsheetUnreadableWorkbook'],
  ['spreadsheet_no_worksheet', 'spreadsheetNoWorksheet'],
  ['spreadsheet_undetectable_delimiter', 'spreadsheetUndetectableDelimiter'],
])('translates background spreadsheet failure %s without exposing worker prose', async (failureCode, key) => {
  actions.details.mockResolvedValue({
    ...details, state: 'failed', sourceType: 'generic', failureCode,
    error: 'Worker prose with /tmp/private.xlsx',
    failureDiagnostics: [{ code: failureCode, message: 'English diagnostic prose' }],
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText(translator()(`importExport.migration.failures.${key}`));
  expect(document.body).not.toHaveTextContent('/tmp/private.xlsx');
  expect(document.body).not.toHaveTextContent('English diagnostic prose');
});

it('renders the generic spreadsheet failure without showing legacy exception details', async () => {
  actions.details.mockResolvedValue({
    ...details, state: 'failed', sourceType: 'generic', failureCode: 'conversion_failed',
    error: "ENOENT: no such file or directory, open '/tmp/amp-prepare-a21/source.csv'",
    failureDiagnostics: [{ code: 'AMP_NOT_SQLITE', message: 'Could not read /tmp/amp-prepare-a21/source.csv' }],
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText(translator()('importExport.migration.failures.conversionFailed'));
  expect(document.body).not.toHaveTextContent('/tmp/amp-prepare-a21');
});

it.each(['en', 'de'])('shows all five distinct spreadsheet skip reasons in %s', async (language) => {
  locale.language = language;
  const reasons = [
    { code: 'CSV_INVALID_TIMESTAMP', params: { column: 'Scheduled' } },
    { code: 'CSV_MISSING_REQUIRED', params: { columns: 'ticket_package_record_id' } },
    { code: 'CSV_MISSING_REQUIRED', params: { columns: 'body, ticket_package_record_id' } },
    { code: 'CSV_INVALID_TIMESTAMP', params: { column: 'Published' } },
    { code: 'CSV_INVALID_FLAG', params: { column: 'Internal' } },
  ];
  actions.details.mockResolvedValue({
    ...details, state: 'failed', sourceType: 'generic', failureCode: 'no_importable_records', failureDiagnostics: [],
    error: 'The converted package carries no record any entity could import',
    conversionNotes: reasons.map(reason => ({ ...reason, severity: 'warning', message: 'English skip reason' })),
    conversionNoteCount: 5,
  });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  const t = translator();
  await screen.findByText(t('importExport.migration.failures.noImportableRecords'));
  const notes = await screen.findByTestId('amp-job-conversion-notes');
  const key = 'importExport.migration.conversion.';
  const messages = [
    t(key + 'invalidValue', { column: 'Scheduled' }),
    t(key + 'missingRequired', { columns: 'ticket_package_record_id' }),
    t(key + 'missingRequired', { columns: 'body, ticket_package_record_id' }),
    t(key + 'invalidValue', { column: 'Published' }),
    t(key + 'invalidValue', { column: 'Internal' }),
  ];
  expect(within(notes).getAllByRole('listitem')).toHaveLength(5);
  expect(messages.map(message => within(notes).getByText(message).closest('li')))
    .toEqual(within(notes).getAllByRole('listitem'));
  expect(notes).not.toHaveTextContent('English skip reason');
  expect(document.body).not.toHaveTextContent('The converted package carries no record');
});

it('shows no conversion-notes panel for a job that carried none', async () => {
  actions.details.mockResolvedValue({ ...details, state: 'needs_configuration', conversionNotes: [], conversionNoteCount: 0 });
  render(<MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />);
  await screen.findByText('Customer.amp');
  expect(screen.queryByTestId('amp-job-conversion-notes')).toBeNull();
});

it('renders structured preflight diagnostics in the selected language', async () => {
  actions.preflight.mockResolvedValue({ issues: [{ code: 'ORPHAN_NO_DEFAULT_CLIENT', severity: 'blocking', message: 'English diagnostic', entityType: 'contacts', recordCount: 2, sampleRecordIds: ['SOURCE-ID'] }], plan: [] });
  render(<MigrationPreflightPanel details={{ ...details, state: 'blocked' }} onStateChanged={vi.fn()} />);
  expect(await screen.findByText(translator()('importExport.migration.diagnostics.ORPHAN_NO_DEFAULT_CLIENT', { count: 2, entity: copy().entities.contacts }))).toBeTruthy();
  expect(screen.queryByText('English diagnostic')).toBeNull();
  expect(screen.getByText(/SOURCE-ID/)).toBeTruthy();
});

it('renders a board mismatch by its message code, never the raw token', async () => {
  actions.preflight.mockResolvedValue({ issues: [
    { code: 'CONFIG_TICKET_BOARD_MISMATCH', severity: 'blocking', message: 'BOARD_STATUS_INVALID', entityType: 'tickets' },
    { code: 'CONFIG_TICKET_BOARD_MISMATCH', severity: 'blocking', message: 'BOARD_CATEGORY_INVALID BOARD_SUBCATEGORY_INVALID', entityType: 'tickets' },
  ], plan: [] });
  render(<MigrationPreflightPanel details={{ ...details, state: 'blocked' }} onStateChanged={vi.fn()} />);
  const messages = copy().messages;
  expect(await screen.findByText(messages.BOARD_STATUS_INVALID)).toBeTruthy();
  expect(screen.getByText(`${messages.BOARD_CATEGORY_INVALID} ${messages.BOARD_SUBCATEGORY_INVALID}`)).toBeTruthy();
  expect(screen.queryByText('BOARD_STATUS_INVALID')).toBeNull();
  expect(screen.queryByText(/BOARD_CATEGORY_INVALID/)).toBeNull();
});

it('keeps the presentation target map aligned with native workspace targets', () => {
  const mappingSource = readFileSync(resolve(__dirname, '../../../../../packages/jobs/src/lib/migrations/apply/workspaceMapping.ts'), 'utf8');
  for (const [, entity, table] of mappingSource.matchAll(/  (\w+): \{ table: '(\w+)'/g)) {
    expect(MIGRATION_TARGET_ENTITIES[table as keyof typeof MIGRATION_TARGET_ENTITIES]).toBe(entity);
  }
});

describe.each([
  ['fallback', null],
  ['known action error', new Error('Permission denied for imports & exports')],
] as const)('displayed %s follows language switches', (_kind, failure) => {
  const expected = (key: string) => translator()(failure ? 'importExport.migration.errors.permissionDenied' : `importExport.migration.${key}`);

  it.each([
    ['configuration', 'options', 'configure.errors.loadOptions'],
    ['preflight', 'preflight', 'preflight.errors.loadReport'],
    ['results summary', 'summary', 'results.errors.loadSummary'],
    ['results records', 'records', 'results.errors.loadRecords'],
    ['home', 'jobs', 'errors.loadJobs'],
    ['detail', 'details', 'errors.loadJob'],
  ] as const)('updates the %s load error without refetching', async (panel, action, key) => {
    locale.language = 'en';
    actions[action].mockRejectedValue(failure);
    const content = panel === 'configuration' ? <MigrationConfigurePanel details={details} onSaved={vi.fn()} />
      : panel === 'preflight' ? <MigrationPreflightPanel details={details} onStateChanged={vi.fn()} />
      : panel.startsWith('results') ? <MigrationResultsPanel details={{ ...details, state: 'completed' }} />
      : panel === 'home' ? <MigrationJobsHome onSelectJob={vi.fn()} />
      : <MigrationJobDetail migrationJobId="job-123" onBack={vi.fn()} />;
    const view = render(content);
    expect(await screen.findByRole('alert')).toHaveTextContent(expected(key));
    const calls = Object.fromEntries(Object.entries(actions).map(([name, mock]) => [name, mock.mock.calls.length]));
    locale.language = 'fr';
    view.rerender(React.cloneElement(content));
    expect(screen.getByRole('alert')).toHaveTextContent(expected(key));
    for (const [name, mock] of Object.entries(actions)) expect(mock).toHaveBeenCalledTimes(calls[name]);
  });

  it.each([
    ['cancel', 'cancel', 'run.cancelError', 'amp-cancel-migration-button'],
    ['save', 'save', 'configure.errors.save', 'amp-save-configuration-button'],
    ['preflight', 'runPreflight', 'preflight.errors.runFailed', 'amp-run-preflight-button'],
    ['execute', 'execute', 'preflight.errors.startMigration', 'amp-run-migration-button'],
    ['preflight CSV', 'csv', 'preflight.errors.downloadCsv', 'amp-download-preflight-csv-button'],
    ['prices CSV', 'csv', 'preflight.errors.downloadPrices', 'amp-download-prices'],
    ['exclusions CSV', 'csv', 'preflight.errors.downloadExclusions', 'amp-download-exclusions'],
    ['preflight JSON', 'preflight', 'preflight.errors.downloadJson', 'amp-download-preflight-json-button'],
    ['outcome CSV', 'csv', 'results.errors.downloadCsv', 'amp-download-outcome-csv-button'],
  ] as const)('updates the %s action error without repeating the action', async (panel, action, key, buttonId) => {
    locale.language = 'en';
    const warning = panel === 'prices CSV' ? 'CATALOG_PRICES_DEFERRED'
      : panel === 'exclusions CSV' ? 'ATTACHMENT_FILES_EXCLUDED' : null;
    actions.preflight.mockResolvedValue({ plan: [], issues: warning ? [{ code: warning, severity: 'warning' }] : [] });
    const onStateChanged = vi.fn();
    const content = panel === 'cancel' ? <MigrationRunPanel details={details} onStateChanged={onStateChanged} />
      : panel === 'save' ? <MigrationConfigurePanel details={details} onSaved={onStateChanged} />
      : panel === 'outcome CSV' ? <MigrationResultsPanel details={{ ...details, state: 'completed' }} />
      : <MigrationPreflightPanel details={{ ...details, state: 'ready' }} onStateChanged={onStateChanged} />;
    const view = render(content);
    await waitFor(() => expect(element(buttonId)).toBeEnabled());
    // Let the initial fetch finish before making the JSON download fail.
    if (panel !== 'cancel' && panel !== 'save' && panel !== 'outcome CSV') await screen.findByRole('button', { name: copy().preflight.downloadJson });
    actions[action].mockRejectedValueOnce(failure);
    fireEvent.click(element(buttonId));
    if (panel === 'cancel') fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: copy().run.cancel }));
    expect(await screen.findByRole('alert')).toHaveTextContent(expected(key));
    const calls = Object.fromEntries(Object.entries(actions).map(([name, mock]) => [name, mock.mock.calls.length]));
    locale.language = 'fr';
    view.rerender(React.cloneElement(content));
    expect(screen.getByRole('alert')).toHaveTextContent(expected(key));
    for (const [name, mock] of Object.entries(actions)) expect(mock).toHaveBeenCalledTimes(calls[name]);
    if (panel === 'cancel') expect(actions.cancel).toHaveBeenCalledExactlyOnceWith('job-123');
  });
});

it('updates the state inside an existing cancellation error on a language switch', async () => {
  locale.language = 'en';
  actions.cancel.mockRejectedValueOnce(new Error('Job in state completed cannot be cancelled.'));
  const onStateChanged = vi.fn();
  const view = render(<MigrationRunPanel details={details} onStateChanged={onStateChanged} />);
  fireEvent.click(element('amp-cancel-migration-button'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: copy().run.cancel }));
  expect(await screen.findByRole('alert')).toHaveTextContent(translator()('importExport.migration.errors.cancelState', { state: copy().states.completed }));
  locale.language = 'fr';
  view.rerender(<MigrationRunPanel details={details} onStateChanged={onStateChanged} />);
  expect(screen.getByRole('alert')).toHaveTextContent(translator()('importExport.migration.errors.cancelState', { state: copy().states.completed }));
  expect(actions.cancel).toHaveBeenCalledExactlyOnceWith('job-123');
  expect(onStateChanged).not.toHaveBeenCalled();
});

it('updates an upload error without resubmitting the file', async () => {
  locale.language = 'en';
  // The job endpoint refuses after the bytes are already in storage.
  const fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }) });
  vi.stubGlobal('fetch', fetch);
  const onSelectJob = vi.fn();
  const view = render(<MigrationJobsHome onSelectJob={onSelectJob} />);
  await screen.findByText('Customer.amp');
  fireEvent.click(screen.getByRole('button', { name: copy().actions.upload }));
  fireEvent.change(element('amp-package-file-input'), { target: { files: [new File(['amp'], 'Customer.amp')] } });
  fireEvent.click(screen.getByRole('button', { name: copy().upload.submit }));
  expect(await screen.findByRole('alert')).toHaveTextContent(copy().errors.permissionDenied);
  locale.language = 'fr';
  view.rerender(<MigrationJobsHome onSelectJob={onSelectJob} />);
  expect(screen.getByRole('alert')).toHaveTextContent(copy().errors.permissionDenied);
  expect(fetch).toHaveBeenCalledOnce();
  expect(actions.jobs).toHaveBeenCalledOnce();
  expect(onSelectJob).not.toHaveBeenCalled();
});

it.each(['en', ...locales])('names every field a spreadsheet column can go to in %s', (language) => {
  locale.language = language;
  const { fields } = copy().spreadsheet;
  expect(Object.keys(fields).sort()).toEqual([...Object.keys(SPREADSHEET_FIELD_LABELS), 'other_link'].sort());
  if (language === 'en') expect(fields).toMatchObject(SPREADSHEET_FIELD_LABELS);
  const t = translator();
  for (const entityType of MIGRATION_SPREADSHEET_ENTITY_TYPES) {
    const names = spreadsheetMappingTargets(entityType).map((target) => {
      const label = spreadsheetFieldLabel(entityType, target.value, t as never);
      // Only a link may go by the name of its column.
      if (!target.link) expect(label).not.toContain('_');
      return label;
    });
    expect(new Set(names).size).toBe(names.length);
  }
});
