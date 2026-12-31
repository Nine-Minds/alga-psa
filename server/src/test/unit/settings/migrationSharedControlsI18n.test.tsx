// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { createInstance, type i18n } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { AsyncClientPicker } from '@alga-psa/ui/components/AsyncClientPicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ClientPickerSearchProvider } from '@alga-psa/ui/context/ClientPickerSearchContext';
import MigrationConfigurePanel from '../../../components/settings/migrations/MigrationConfigurePanel';
import MigrationResultsPanel from '../../../components/settings/migrations/MigrationResultsPanel';
import type { MigrationJobDetails } from '../../../lib/migrations/types';

// Real subscriptions, resources and shared controls, with English fallback disabled.
vi.mock('@alga-psa/ui/lib/i18n/client', async () => ({ useTranslation: (await import('react-i18next')).useTranslation, useFormatters: () => ({ formatDate: String }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
const actions = vi.hoisted(() => ({ summary: vi.fn(), records: vi.fn(), provenance: vi.fn(), retained: vi.fn(), csv: vi.fn(), options: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/migrations/migrationActions', () => ({
  getMigrationConfigurationOptions: actions.options, saveMigrationConfiguration: actions.save,
  getMigrationOutcomeSummary: actions.summary, getMigrationOutcomeRecords: actions.records,
  getMigrationSkipProvenance: actions.provenance, getMigrationRetainedHistory: actions.retained,
  getMigrationReportCsv: actions.csv,
}));
const locales = ['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv'];
const resources = Object.fromEntries(locales.map(language => [language, Object.fromEntries(
  ['common', 'msp/clients', 'msp/settings', 'msp/assets'].map(namespace => [namespace,
    JSON.parse(readFileSync(`${process.cwd()}/public/locales/${language}/${namespace}.json`, 'utf8'))]),
)]));
let instance: i18n;
const openSelect = async (id: string) => {
  const trigger = document.getElementById(id)!;
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'Enter' });
  await screen.findByTestId('custom-select-viewport');
};
beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  actions.summary.mockResolvedValue([{ entityType: 'contacts', created: 1, skipped: 0, failed: 0 }]);
  actions.records.mockResolvedValue([]);
  actions.provenance.mockResolvedValue(null);
  // Same "no claim" default the provenance report takes until it resolves.
  actions.retained.mockResolvedValue(null);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe.each(locales)('AMP shared controls in %s', language => {
  beforeEach(async () => {
    instance = createInstance();
    await instance.use(initReactI18next).init({ resources, lng: language, defaultNS: 'common', fallbackLng: false, interpolation: { escapeValue: false } });
  });
  const mount = (children: React.ReactNode) => render(<I18nextProvider i18n={instance}>{children}</I18nextProvider>);

  it('clears a populated real Radix select with translated text and the unchanged empty value', async () => {
    const onValueChange = vi.fn();
    mount(<CustomSelect id="amp-clear" options={[{ value: 'customer-value', label: 'Customer data' }]} value="customer-value" allowClear onValueChange={onValueChange} />);
    await openSelect('amp-clear');
    fireEvent.click(screen.getByRole('option', { name: resources[language].common.form.clearSelection }));
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith('');
    expect(screen.queryByText('Clear selection')).toBeNull();
  });

  it('localizes delegated client search, empty state, filters and loaded descriptions', async () => {
    const searchClients = vi.fn().mockResolvedValue({ clients: [], total: 0 });
    const onSelect = vi.fn();
    mount(<ClientPickerSearchProvider value={{ searchClients }}><ClientPicker id="amp-client" selectedClientId={null} onSelect={onSelect} /></ClientPickerSearchProvider>);
    fireEvent.click(document.getElementById('amp-client-trigger')!);
    const common = resources[language].common;
    const clients = resources[language]['msp/clients'].clientsPage;
    expect(await screen.findByText(common.pickers.noClientsFound)).toBeTruthy();
    expect(screen.getByPlaceholderText(common.pickers.searchClients)).toBeTruthy();
    await waitFor(() => expect(searchClients).toHaveBeenCalledWith(expect.objectContaining({ status: 'active', clientType: 'all' })));
    for (const [id, labels, key, value] of [
      ['amp-client-state-filter', [clients.activeClients, clients.inactiveClients, clients.allClients], 'status', 'all'],
      ['amp-client-type-filter', [clients.allTypes, clients.companies, clients.individuals], 'clientType', 'individual'],
    ] as const) {
      await openSelect(id);
      for (const label of labels) expect(screen.getByRole('option', { name: label })).toBeTruthy();
      fireEvent.click(screen.getByRole('option', { name: labels[2] }));
      await waitFor(() => expect(searchClients).toHaveBeenLastCalledWith(expect.objectContaining({ [key]: value })));
    }
    searchClients.mockResolvedValue({ clients: [{ client_id: 'customer-id', client_name: 'Customer data', client_type: 'individual', is_inactive: true }], total: 1 });
    fireEvent.change(screen.getByPlaceholderText(common.pickers.searchClients), { target: { value: 'Customer' } });
    expect(await screen.findByText(`${clients.clientTypes.individual} • ${resources[language]['msp/clients'].common.states.inactive}`)).toBeTruthy();
    const calls = searchClients.mock.calls.length;
    const next = language === 'fr' ? 'de' : 'fr';
    await act(() => instance.changeLanguage(next));
    expect(screen.getByPlaceholderText(resources[next].common.pickers.searchClients)).toBeTruthy();
    expect(screen.getByText(`${resources[next]['msp/clients'].clientsPage.clientTypes.individual} • ${resources[next]['msp/clients'].common.states.inactive}`)).toBeTruthy();
    expect(searchClients).toHaveBeenCalledTimes(calls);
    fireEvent.click(screen.getByRole('option', { name: /Customer data/ }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('customer-id');
  });

  it('localizes client search failures and updates the displayed error without refetching', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const searchClients = vi.fn().mockRejectedValue(new Error('Search unavailable'));
    try {
      mount(<ClientPickerSearchProvider value={{ searchClients }}><ClientPicker id="amp-failed-client" selectedClientId={null} onSelect={vi.fn()} /></ClientPickerSearchProvider>);
      fireEvent.click(document.getElementById('amp-failed-client-trigger')!);
      expect(await screen.findByText(resources[language].common.messages.loadError)).toBeTruthy();
      const next = language === 'fr' ? 'de' : 'fr';
      await act(() => instance.changeLanguage(next));
      expect(screen.getByText(resources[next].common.messages.loadError)).toBeTruthy();
      expect(searchClients).toHaveBeenCalledOnce();
    } finally {
      errorLog.mockRestore();
    }
  });

  it('localizes the selected-client accessibility label', async () => {
    const client = { client_id: 'customer-id', client_name: 'Customer data', client_type: 'company' };
    const searchClients = vi.fn().mockResolvedValue({ clients: [client], total: 1 });
    mount(<AsyncClientPicker id="amp-selected" selectedClientIds={['customer-id']} onSelectedClientIdsChange={vi.fn()} knownClients={[client]} searchClients={searchClients} debounceMs={0} />);
    fireEvent.click(document.getElementById('amp-selected-trigger')!);
    expect(await screen.findByLabelText(resources[language].common.form.selected)).toBeTruthy();
  });

  it('localizes all configuration clear actions and both actual client pickers', async () => {
    actions.options.mockResolvedValue({
      // Tickets cannot be saved without a board, so the panel needs one to reach save.
      stagedEntityTypes: ['tickets', 'assets'], boards: [{ id: 'board-1', name: 'Customer board' }],
      ticketChoicesByBoard: { 'board-1': { statuses: [], priorities: [], categories: [] } },
      packageCategoryNames: [],
      users: [{ id: 'user-1', name: 'Customer user' }], packageStatusNames: [], packagePriorityNames: [],
      assetTypes: [{ slug: 'custom', name: 'Customer type', isBuiltin: false, fields: [{ key: 'field', label: 'Customer field', kind: 'text' }] }],
      packageAssetTypeNames: ['Source type'],
      packageAssetCustomFields: [{ assetTypeName: 'Source type', fieldName: 'Source field', recordCount: 1, sampleValue: 'Customer value' }],
    });
    const searchClients = vi.fn().mockResolvedValue({ clients: [], total: 0 });
    mount(<ClientPickerSearchProvider value={{ searchClients }}><MigrationConfigurePanel details={{
      migrationJobId: 'job-123', configuration: {
        tickets: { boardId: 'board-1', defaultAssigneeId: 'user-1' },
        assets: { assetTypeMapping: { 'Source type': 'custom' }, customFieldMapping: { custom: { 'Source field': 'field' } } },
      },
    } as MigrationJobDetails} onSaved={vi.fn()} /></ClientPickerSearchProvider>);
    await screen.findByRole('button', { name: resources[language]['msp/settings'].importExport.migration.configure.save });
    for (const id of ['amp-config-default-requester-select', 'amp-config-default-client-select']) {
      fireEvent.click(document.getElementById(`${id}-trigger`)!);
      await waitFor(() => expect(searchClients).toHaveBeenCalled());
      expect(screen.getByPlaceholderText(resources[language].common.pickers.searchClients)).toBeTruthy();
      expect(screen.getByText(resources[language].common.pickers.noClientsFound)).toBeTruthy();
      fireEvent.keyDown(screen.getByPlaceholderText(resources[language].common.pickers.searchClients), { key: 'Escape' });
    }
    for (const id of ['amp-config-default-assignee-select', 'amp-config-asset-fields-custom-0-select', 'amp-config-asset-type-mapping-0-select']) {
      await openSelect(id);
      fireEvent.click(screen.getByRole('option', { name: resources[language].common.form.clearSelection }));
    }
    fireEvent.click(document.getElementById('amp-save-configuration-button')!);
    await waitFor(() => expect(actions.save).toHaveBeenCalledWith('job-123', expect.objectContaining({
      tickets: expect.objectContaining({ defaultAssigneeId: null }),
      assets: expect.objectContaining({ assetTypeMapping: {} }),
    })));
  });

  it('uses localized "all" options in both actual AMP result filters', async () => {
    mount(<MigrationResultsPanel details={{ migrationJobId: 'job-123', state: 'completed', entityCounts: {} } as MigrationJobDetails} />);
    const pack = resources[language]['msp/settings'].importExport.migration;
    await screen.findByText(pack.entities.contacts);
    for (const [id, all, label, key, value] of [
      ['migration-results-filter-entity', pack.results.filters.allEntities, pack.entities.contacts, 'entityType', 'contacts'],
      ['migration-results-filter-action', pack.results.filters.allActions, pack.results.actions.created, 'action', 'created'],
    ]) {
      await openSelect(id);
      fireEvent.click(screen.getByRole('option', { name: label }));
      await waitFor(() => expect(actions.records).toHaveBeenLastCalledWith('job-123', expect.objectContaining({ [key]: value })));
      await openSelect(id);
      fireEvent.click(screen.getByRole('option', { name: all }));
      await waitFor(() => expect(actions.records).toHaveBeenLastCalledWith('job-123', expect.objectContaining({ [key]: undefined })));
    }
  });
});
