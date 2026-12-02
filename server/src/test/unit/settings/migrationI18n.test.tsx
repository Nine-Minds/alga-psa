// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AMP_ENTITY_TABLES } from '@alga-psa/migration-spec';
import type { MigrationJobDetails, MigrationJobState } from '../../../lib/migrations/types';
import {
  MIGRATION_FIELD_KINDS, MIGRATION_STATE_BADGES, MIGRATION_STEPS, MIGRATION_TARGET_ENTITIES,
  migrationDiagnosticMessage, migrationEntityLabel, migrationErrorMessage, migrationFieldKindLabel,
  migrationOutcomeBadge, migrationProgressStateLabel, migrationStateBadge, migrationStepLabel,
  migrationTargetEntityLabel,
} from '../../../components/settings/migrations/migrationUi';

const locale = vi.hoisted(() => ({ language: 'fr' }));
const locales = ['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'];
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const { readFileSync } = await import('node:fs');
  const i18n = createInstance();
  const resources = Object.fromEntries(['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'].map(language => [language, {
    settings: JSON.parse(readFileSync(`${process.cwd()}/public/locales/${language}/msp/settings.json`, 'utf8')),
  }]));
  await i18n.init({ resources, fallbackLng: false, interpolation: { escapeValue: false } });
  return { useTranslation: () => ({ t: i18n.getFixedT(locale.language, 'settings') }) };
});
const actions = vi.hoisted(() => ({ cancel: vi.fn(), summary: vi.fn(), records: vi.fn(), provenance: vi.fn(), jobs: vi.fn(), details: vi.fn(), options: vi.fn(), preflight: vi.fn() }));
vi.mock('@/lib/migrations/migrationActions', () => ({
  cancelMigrationJob: actions.cancel, getMigrationOutcomeSummary: actions.summary,
  getMigrationOutcomeRecords: actions.records, getMigrationSkipProvenance: actions.provenance,
  listMigrationJobs: actions.jobs, getMigrationJobDetails: actions.details,
  getMigrationConfigurationOptions: actions.options, getMigrationPreflightReport: actions.preflight,
  saveMigrationConfiguration: vi.fn(), executeMigrationJob: vi.fn(), preflightMigrationJob: vi.fn(), getMigrationReportCsv: vi.fn(),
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
  Dialog: ({ isOpen, children }: any) => isOpen ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: ({ children }: any) => <div>{children}</div>,
}));
import MigrationRunPanel from '../../../components/settings/migrations/MigrationRunPanel';
import MigrationResultsPanel from '../../../components/settings/migrations/MigrationResultsPanel';
import MigrationJobsHome from '../../../components/settings/migrations/MigrationJobsHome';
import MigrationJobDetail from '../../../components/settings/migrations/MigrationJobDetail';
import MigrationConfigurePanel from '../../../components/settings/migrations/MigrationConfigurePanel';
import MigrationPreflightPanel from '../../../components/settings/migrations/MigrationPreflightPanel';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const progress = { phase: 1, state: 'pending', plannedCount: 3, appliedCount: 1, skippedCount: 0, failedCount: 2 };
const details = { migrationJobId: 'job-123', state: 'queued', sourceFileName: 'Customer.amp', configuration: {}, entityCounts: { contacts: progress, work_items: progress } } as unknown as MigrationJobDetails;
const copy = (language = locale.language) => JSON.parse(readFileSync(`${process.cwd()}/public/locales/${language}/msp/settings.json`, 'utf8')).importExport.migration;
const translator = () => useTranslation('msp/settings').t;
const element = (id: string) => document.getElementById(id)!;

beforeEach(() => {
  locale.language = 'fr';
  actions.cancel.mockResolvedValue(undefined);
  actions.summary.mockResolvedValue([{ entityType: 'work_items', created: 1, skipped: 0, failed: 0 }]);
  actions.records.mockResolvedValue([{ stagedRecordId: 'row-1', sourceRecordId: 'SOURCE-123', entityType: 'work_items', action: 'created', targetEntityType: 'project_tasks', targetEntityId: 'TARGET-123', errors: [] }]);
  actions.provenance.mockResolvedValue(null);
  actions.jobs.mockResolvedValue([details]);
  actions.details.mockResolvedValue(details);
  actions.preflight.mockResolvedValue(null);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe.each(locales)('AMP in %s with English fallback disabled', language => {
  beforeEach(() => { locale.language = language; });

  it('translates every state, lifecycle step, entity, target type and custom field kind', () => {
    const t = translator(), pack = copy();
    expect(Object.keys(pack.entities).sort()).toEqual([...AMP_ENTITY_TABLES].sort());
    for (const state of Object.keys(MIGRATION_STATE_BADGES) as MigrationJobState[]) {
      expect(migrationStateBadge(state, t)).toEqual({ label: pack.states[state], variant: MIGRATION_STATE_BADGES[state].variant });
      expect(migrationOutcomeBadge(state, {}, t)).toEqual(migrationStateBadge(state, t));
    }
    for (const state of ['pending', 'applying', 'completed', 'cancelled']) expect(migrationProgressStateLabel(state, t)).toBe(pack.states[state]);
    for (const step of MIGRATION_STEPS) expect(migrationStepLabel(step, t)).toBe(pack.steps[step]);
    for (const entity of AMP_ENTITY_TABLES) expect(migrationEntityLabel(entity, t)).toBe(pack.entities[entity]);
    for (const [target, entity] of Object.entries(MIGRATION_TARGET_ENTITIES)) expect(migrationTargetEntityLabel(target, t)).toBe(pack.entities[entity]);
    for (const target of Object.keys(pack.targetEntities)) expect(migrationTargetEntityLabel(target, t)).toBe(pack.targetEntities[target]);
    for (const kind of Object.keys(MIGRATION_FIELD_KINDS) as (keyof typeof MIGRATION_FIELD_KINDS)[]) expect(migrationFieldKindLabel(kind, t)).toBe(pack.customFields.kinds[kind]);
    expect(migrationEntityLabel('future_entity', t)).toBe('future_entity');
    expect(migrationTargetEntityLabel('future_target', t)).toBe('future_target');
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
    expect(migrationErrorMessage(new Error('Job in state completed cannot be cancelled.'), 'fallback', t)).toBe(t('importExport.migration.errors.cancelState', { state: pack.states.completed }));
    for (const [code, value] of Object.entries(pack.diagnostics)) {
      expect(migrationDiagnosticMessage({ code, message: 'server prose', recordCount: 2, entityType: 'contacts', table: 'source_table' }, t)).toBe(t(`importExport.migration.diagnostics.${code}`, { count: 2, entity: pack.entities.contacts, table: 'source_table' }));
      expect(value).not.toBe('');
    }
    expect(migrationDiagnosticMessage({ code: 'PRODUCT_SKU_MATCHES_EXISTING', message: 'retain incomplete diagnostic' }, t)).toBe('retain incomplete diagnostic');
    expect(migrationDiagnosticMessage({ code: 'ASSET_TYPE_UNMAPPED', message: 'Source type: My custom type' }, t)).toBe('Source type: My custom type');
    expect(migrationErrorMessage(new Error('Unstructured server detail'), 'fallback', t)).toBe('Unstructured server detail');
  });
});

it('updates result filter and target labels on a language switch without reloading records', async () => {
  const view = render(<MigrationResultsPanel details={{ ...details, state: 'completed' }} />);
  await screen.findByText('SOURCE-123');
  expect(within(element('amp-outcome-entity-filter')).getByRole('option', { name: copy().entities.work_items })).toHaveValue('work_items');
  locale.language = 'sv';
  view.rerender(<MigrationResultsPanel details={{ ...details, state: 'completed' }} />);
  expect(within(element('amp-outcome-entity-filter')).getByRole('option', { name: copy().entities.work_items })).toHaveValue('work_items');
  expect(screen.getByText(`${copy().entities.work_items}: TARGET-123`)).toBeTruthy();
  expect(actions.summary).toHaveBeenCalledOnce();
  expect(actions.records).toHaveBeenCalledOnce();
  expect(actions.provenance).toHaveBeenCalledOnce();
  fireEvent.change(element('amp-outcome-entity-filter'), { target: { value: 'work_items' } });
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

it('renders translated upload captions and failed counts while retaining protocol identifiers', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ state: 'rejected', migrationJobId: 'rejected-1', diagnostics: [{ code: 'AMP_UNKNOWN_TABLE', message: 'Table is not allowed', table: 'source_table', recordId: 'ROW-42' }] }) }));
  render(<MigrationJobsHome onSelectJob={vi.fn()} />);
  await screen.findByText('Customer.amp');
  expect(screen.getAllByText(`(${translator()('importExport.migration.home.failedCount', { count: 2 })})`)).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: copy().actions.upload }));
  fireEvent.change(element('amp-package-file-input'), { target: { files: [new File(['amp'], 'Customer.amp')] } });
  fireEvent.click(screen.getByRole('button', { name: copy().upload.submit }));
  await screen.findByText('AMP_UNKNOWN_TABLE');
  expect(screen.getByText(/source_table.*ROW-42/)).toHaveTextContent(translator()('importExport.migration.upload.tableCaption', { table: 'source_table' }));
  expect(screen.getByText(/source_table.*ROW-42/)).toHaveTextContent(translator()('importExport.migration.upload.recordCaption', { recordId: 'ROW-42' }));
});

it('renders structured preflight diagnostics in the selected language', async () => {
  actions.preflight.mockResolvedValue({ issues: [{ code: 'ORPHAN_NO_DEFAULT_CLIENT', severity: 'blocking', message: 'English diagnostic', entityType: 'contacts', recordCount: 2, sampleRecordIds: ['SOURCE-ID'] }], plan: [] });
  render(<MigrationPreflightPanel details={{ ...details, state: 'blocked' }} onStateChanged={vi.fn()} />);
  expect(await screen.findByText(translator()('importExport.migration.diagnostics.ORPHAN_NO_DEFAULT_CLIENT', { count: 2, entity: copy().entities.contacts }))).toBeTruthy();
  expect(screen.queryByText('English diagnostic')).toBeNull();
  expect(screen.getByText(/SOURCE-ID/)).toBeTruthy();
});

it('keeps the presentation target map aligned with native workspace targets', () => {
  const mappingSource = readFileSync(`${process.cwd()}/src/lib/migrations/workspaceMapping.ts`, 'utf8');
  for (const [, entity, table] of mappingSource.matchAll(/  (\w+): \{ table: '(\w+)'/g)) {
    expect(MIGRATION_TARGET_ENTITIES[table as keyof typeof MIGRATION_TARGET_ENTITIES]).toBe(entity);
  }
});
