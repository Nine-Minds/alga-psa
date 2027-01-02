/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const routerReplaceMock = vi.hoisted(() => vi.fn());
const useSearchParamsMock = vi.hoisted(() => vi.fn(() => new URLSearchParams()));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: routerReplaceMock }),
  useSearchParams: useSearchParamsMock
}));

vi.mock('./AccountingMappingModuleView', () => ({
  AccountingMappingModuleView: ({
    module,
    onUnmappedActiveCountChange
  }: {
    module: { id: string };
    onUnmappedActiveCountChange?: (moduleId: string, count: number) => void;
  }) => (
    <div>
      <span>{`Panel ${module.id}`}</span>
      {onUnmappedActiveCountChange ? (
        <button
          type="button"
          data-testid={`clear-unmapped-${module.id}`}
          onClick={() => onUnmappedActiveCountChange(module.id, 0)}
        >
          Clear unmapped
        </button>
      ) : null}
    </div>
  )
}));

// The adapter managers pull their module definitions from factories that
// value-import server actions at module scope.
vi.mock('@alga-psa/integrations/actions', () => ({
  createExternalEntityMapping: vi.fn(),
  createExternalEntityMappings: vi.fn(),
  deleteExternalEntityMapping: vi.fn(),
  getExternalEntityMappings: vi.fn(),
  getQboAutomatedSalesTaxMode: vi.fn(),
  getQboCompanyCountryInfo: vi.fn(),
  getQboItems: vi.fn(),
  getQboTaxCodes: vi.fn(),
  getQboTerms: vi.fn(),
  getServices: vi.fn(),
  getTaxRegions: vi.fn(),
  getXeroAccounts: vi.fn(),
  getXeroItems: vi.fn(),
  getXeroTaxRates: vi.fn(),
  updateExternalEntityMapping: vi.fn()
}));

vi.mock('../../actions/clientLookupActions', () => ({
  getIntegrationClients: vi.fn()
}));

// The managers reach the manager through the package barrel, which also drags
// in unrelated component surfaces; serve them the real component directly.
vi.mock('@alga-psa/integrations/components', async () => ({
  AccountingMappingManager: (await import('./AccountingMappingManager')).AccountingMappingManager
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key
  })
}));

import { AccountingMappingManager } from './AccountingMappingManager';
import type { AccountingMappingModule } from './types';
import { CSVMappingManager } from '../csv/CSVMappingManager';
import { XeroCsvMappingManager } from '../csv/XeroCsvMappingManager';
import { QboLiveMappingManager } from '../qbo/QboLiveMappingManager';
import { XeroLiveMappingManager } from '../xero/XeroLiveMappingManager';
import { createCsvMappingModules } from '../csv/csvMappingModules';
import { createXeroCsvMappingModules } from '../csv/xeroCsvMappingModules';
import { createQboLiveMappingModules } from '../qbo/qboLiveMappingModules';
import { createXeroLiveMappingModules } from '../xero/xeroLiveMappingModules';

const modules = [
  { id: 'service-mappings', labels: { tab: 'Items / Services' } },
  { id: 'tax-mappings', labels: { tab: 'Tax Codes' } }
] as unknown as AccountingMappingModule[];

describe('AccountingMappingManager tab selection', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it('falls back to the first module when defaultTabId is a stale label', () => {
    render(
      <AccountingMappingManager
        modules={modules}
        context={{}}
        defaultTabId="Items / Services"
        urlParamKey="mappingTab"
      />
    );

    expect(screen.getByText('Panel service-mappings')).toBeVisible();
    expect(screen.queryByText('Panel tax-mappings')).not.toBeInTheDocument();
  });

  it('keeps a user-selected tab active and synchronizes it through the router', () => {
    render(
      <AccountingMappingManager
        modules={modules}
        context={{}}
        defaultTabId="service-mappings"
        urlParamKey="mappingTab"
      />
    );

    const taxTab = screen.getByRole('tab', { name: 'Tax Codes' });
    fireEvent.mouseDown(taxTab, { button: 0, ctrlKey: false });
    fireEvent.click(taxTab);

    expect(screen.getByText('Panel tax-mappings')).toBeVisible();
    expect(routerReplaceMock).toHaveBeenCalledWith('/?mappingTab=tax-mappings', { scroll: false });
  });

  it('shows the Tax codes tab warning badge and cross-tab summary while Items / services is active and clears when resolved', async () => {
    const loadSummary = vi.fn(async () => ({
      algaEntities: [
        { id: 'DEFAULT', name: 'Default', active: true, baseName: 'Default' },
        { id: 'US-NY', name: 'New York', active: true, baseName: 'New York' },
        { id: 'US-OLD', name: 'Old Region', active: false, baseName: 'Old Region' }
      ],
      mappings: [
        { id: 'm1', alga_entity_id: 'DEFAULT', external_entity_id: 'OUTPUT', deleted_at: null }
      ]
    }));

    const xeroModules = [
      { id: 'xero-live-service-mappings', labels: { tab: 'Items / services' } },
      {
        id: 'xero-live-tax-code-mappings',
        labels: { tab: 'Tax codes' },
        unmappedActiveWarning: {
          alertId: 'xero-live-tax-code-unmapped-warning',
          title: (count: number) => `${count} active tax region(s) not mapped to Xero`,
          description: () => 'Unmapped regions',
          actionLabel: 'Map missing tax regions',
          tabBadge: (count: number) => `${count} unmapped`,
          summaryAlertId: 'xero-mapping-unmapped-tax-regions-summary',
          summaryDescription: (count: number) => `${count} active Alga tax region(s) are not mapped to Xero.`,
          summaryActionLabel: 'Map missing tax regions',
          loadSummary
        }
      }
    ] as unknown as AccountingMappingModule[];

    render(
      <AccountingMappingManager
        modules={xeroModules}
        context={{ realmId: 'conn-1', connectionId: 'conn-1' }}
        defaultTabId="xero-live-service-mappings"
        urlParamKey="xeroMappingTab"
      />
    );

    // Items / services is active, yet the Tax codes badge and summary alert appear immediately.
    expect(screen.getByText('Panel xero-live-service-mappings')).toBeVisible();
    const badge = await waitFor(() => {
      const el = document.getElementById('xero-live-tax-code-mappings-unmapped-tab-badge');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(badge).toHaveTextContent('1 unmapped');

    const summary = document.getElementById('xero-mapping-unmapped-tax-regions-summary');
    expect(summary).toBeTruthy();
    expect(summary!.textContent).toContain('1 active Alga tax region(s) are not mapped to Xero.');

    // Clicking the summary action switches directly to the Tax codes tab and updates the URL.
    fireEvent.click(document.getElementById('xero-mapping-unmapped-tax-regions-summary-action')!);
    expect(screen.getByText('Panel xero-live-tax-code-mappings')).toBeVisible();
    expect(routerReplaceMock).toHaveBeenCalledWith('/?xeroMappingTab=xero-live-tax-code-mappings', { scroll: false });
    expect(document.getElementById('xero-mapping-unmapped-tax-regions-summary')).toBeNull();

    // Once mappings are saved, the module reports count 0 and the tab badge clears immediately.
    fireEvent.click(screen.getByTestId('clear-unmapped-xero-live-tax-code-mappings'));
    await waitFor(() => {
      expect(document.getElementById('xero-live-tax-code-mappings-unmapped-tab-badge')).toBeNull();
    });
  });
});

const t = (key: string, options?: Record<string, unknown>) =>
  (options?.defaultValue as string | undefined) ?? key;

const adapterManagers = [
  {
    name: 'QboLiveMappingManager',
    moduleCount: createQboLiveMappingModules(t).length,
    renderManager: () => render(
      <QboLiveMappingManager
        defaultConnection={{ realmId: 'realm-1', displayName: 'Acme Books', status: 'active' }}
      />
    )
  },
  {
    name: 'XeroLiveMappingManager',
    moduleCount: createXeroLiveMappingModules(t).length,
    renderManager: () => render(
      <XeroLiveMappingManager
        defaultConnection={{ connectionId: 'xero-conn-1', xeroTenantId: 'org-guid-1', tenantName: 'Acme Holdings' }}
      />
    )
  },
  {
    name: 'XeroCsvMappingManager',
    moduleCount: createXeroCsvMappingModules(t).length,
    renderManager: () => render(<XeroCsvMappingManager />)
  },
  {
    name: 'CSVMappingManager',
    moduleCount: createCsvMappingModules(t).length,
    renderManager: () => render(<CSVMappingManager />)
  }
];

describe('accounting mapping tab strip layout', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/');
  });

  // A fixed-column grid list silently wraps the surplus tab onto a second row
  // whenever a module is added, so the list must stay count-agnostic. Any
  // `grid` token fails the assertion: even a bare `grid` beats CustomTabs'
  // default `flex` in the cascade and stacks every tab into one column.
  it.each(adapterManagers)('renders every $name module without grid-constraining the list', ({ moduleCount, renderManager }) => {
    renderManager();

    expect(moduleCount).toBeGreaterThan(0);
    expect(screen.getAllByRole('tab')).toHaveLength(moduleCount);
    expect(screen.getByRole('tablist').className).not.toMatch(/\bgrid\b/);
  });

  // The QBO and Xero live strips only render once an external organisation is
  // connected, so only the CSV strips are browser-reachable; pinning all four
  // adapters to one class lets those stand in for the live screens. Assert
  // `flex-wrap` rather than `flex` — CustomTabs' default list class already
  // supplies `flex`, so that token passes even with no override at all.
  it('hands every adapter the same tab list class', () => {
    const listClasses = adapterManagers.map(({ renderManager }) => {
      renderManager();
      const listClass = screen.getByRole('tablist').className;
      cleanup();
      return listClass;
    });

    expect(new Set(listClasses).size).toBe(1);
    expect(listClasses[0]).toContain('flex-wrap');
    expect(listClasses[0]).not.toMatch(/\bgrid\b/);
  });
});
