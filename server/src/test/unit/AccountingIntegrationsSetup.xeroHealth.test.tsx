/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const useAccountingCapabilitiesMock = vi.hoisted(() => vi.fn());
const healthMock = vi.hoisted(() => vi.fn());
const syncMock = vi.hoisted(() => vi.fn());
const defaultMock = vi.hoisted(() => vi.fn());
const catalogsMock = vi.hoisted(() => vi.fn(async () => []));
const erroredOpsMock = vi.hoisted(() => vi.fn(async () => []));

// Only translation is swapped for real English resources; every other export
// (useFormatters, providers) stays the real module the components import.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>();
  const { createInstance } = await import('i18next');
  const { default: en } = await import('../../../public/locales/en/msp/integrations.json');
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  const t = i18n.t.bind(i18n);
  return { ...actual, useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/billing/actions/accountingSyncActions', () => ({
  getAccountingSyncHealth: healthMock,
  getErroredSyncOperations: erroredOpsMock,
  runAccountingSyncNow: syncMock,
  setDefaultAccountingRealm: defaultMock,
  updateAccountingSyncSettingsAction: vi.fn()
}));
vi.mock('@alga-psa/integrations/actions/qboActions', () => ({
  getQboAccounts: catalogsMock, getQboClasses: catalogsMock, getQboDepartments: catalogsMock
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: useSearchParamsMock }));
vi.mock('@alga-psa/integrations/components/settings/integrations/CSVIntegrationSettings', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/integrations/components/settings/integrations/XeroCsvIntegrationSettings', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/integrations/components/settings/integrations/QboIntegrationSettings', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/integrations/components/settings/integrations/useAccountingCapabilities', () => ({
  useAccountingCapabilities: useAccountingCapabilitiesMock
}));

vi.mock('@alga-psa/integrations/components/xero/XeroLiveMappingManager', () => ({ XeroLiveMappingManager: () => null }));
vi.mock('@alga-psa/integrations/actions/integrations/xeroActions', () => ({
  getXeroConnectionStatus: vi.fn(async () => ({
    connected: true,
    connections: [{ connectionId: 'conn-1', xeroTenantId: 'xero-1', status: 'connected' }],
    defaultConnection: { connectionId: 'conn-1', tenantName: 'Xero organisation', status: 'connected' },
    credentials: { ready: true }, scopes: [], scopeOverrideInvalid: []
  })),
  saveXeroCredentials: vi.fn(), disconnectXero: vi.fn(), forceFinalizeXeroDisconnect: vi.fn()
}));

const fullCaps = {
  catalogRead: true,
  connectionsManage: true,
  mappingsManage: true,
  exportsExecute: true,
  remoteMutate: true,
  hasAny: true,
  loaded: true
};

describe('AccountingIntegrationsSetup mounts provider-aware health in the Xero flow', () => {
  const originalEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    vi.resetModules();
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    useSearchParamsMock.mockReturnValue(new URLSearchParams('accounting_integration=xero'));
    useAccountingCapabilitiesMock.mockReturnValue(fullCaps);
  });

  afterEach(() => {
    if (originalEdition === undefined) {
      delete process.env.NEXT_PUBLIC_EDITION;
    } else {
      process.env.NEXT_PUBLIC_EDITION = originalEdition;
    }
    cleanup();
    vi.clearAllMocks();
  });

  it('runs the selected Xero organisation even when the global default is QBO, using real English resources', async () => {
    const { default: AccountingIntegrationsSetup } = await import('@alga-psa/integrations/components/settings/integrations/AccountingIntegrationsSetup');
    const { default: Panel } = await import('@alga-psa/billing/components/accounting/QboSyncHealthPanel');
    let selected = 'conn-1';
    healthMock.mockImplementation(async (selection) => {
      const isXero = selection?.preferredAdapterType === 'xero';
      return {
        connected: true, adapterType: isXero ? 'xero' : 'quickbooks_online',
        settings: { autoSyncEnabled: true },
        realms: isXero ? ['conn-1', 'conn-2'].map((realmId) => ({ realmId, isDefault: realmId === selected }))
          : [{ realmId: 'qbo-default', isDefault: true }],
        lastCycle: null, pendingOps: 0, erroredOps: 0, driftCount: 0, openExceptions: 0,
        refreshTokenExpiresAt: '2020-01-01T00:00:00Z'
      };
    });
    defaultMock.mockImplementation(async (_provider, realm) => { selected = realm; return { success: true }; });
    syncMock.mockResolvedValue({ ran: true, status: 'succeeded' });

    render(
      <AccountingIntegrationsSetup
        qboSyncHealthSlot={<Panel adapterType="quickbooks_online" />}
        xeroSyncHealthSlot={<Panel adapterType="xero" />}
      />
    );

    expect(await screen.findByText('Xero sync activity')).toBeInTheDocument();
    expect(screen.getByText('Review recent Xero activity, outstanding items, and automatic sync settings.')).toBeInTheDocument();
    expect(screen.getByText('Xero token expired — reconnect to resume syncing.')).toBeInTheDocument();
    expect(catalogsMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
    await waitFor(() => expect(defaultMock).toHaveBeenCalledWith('xero', 'conn-2'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sync now' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(syncMock).toHaveBeenCalledWith({ preferredAdapterType: 'xero', preferredTargetRealm: 'conn-2' }));
    expect(healthMock.mock.calls.every(([selection]) => selection.preferredAdapterType === 'xero')).toBe(true);
  });

  it.each([
    ['xero', 'Xero'],
    ['quickbooks_online', 'QuickBooks']
  ] as const)('renders the %s health description with its provider name from real English resources', async (adapterType, provider) => {
    const { default: Panel } = await import('@alga-psa/billing/components/accounting/QboSyncHealthPanel');
    healthMock.mockResolvedValue({
      connected: true, adapterType,
      settings: { autoSyncEnabled: true },
      realms: [{ realmId: 'realm-1', isDefault: true }],
      lastCycle: null, pendingOps: 0, erroredOps: 0, driftCount: 0, openExceptions: 0,
      refreshTokenExpiresAt: null
    });

    render(<Panel adapterType={adapterType} />);

    expect(await screen.findByText(`${provider} sync activity`)).toBeInTheDocument();
    expect(screen.getByText(`Review recent ${provider} activity, outstanding items, and automatic sync settings.`)).toBeInTheDocument();
    expect(healthMock).toHaveBeenCalledWith({ preferredAdapterType: adapterType });
  });

  it('opens the errored ops list for the selected Xero organisation from the Errored ops count', async () => {
    const { default: Panel } = await import('@alga-psa/billing/components/accounting/QboSyncHealthPanel');
    healthMock.mockResolvedValue({
      connected: true, adapterType: 'xero',
      settings: { autoSyncEnabled: true },
      realms: [{ realmId: 'conn-1', isDefault: true }],
      lastCycle: null, pendingOps: 0, erroredOps: 1, driftCount: 0, openExceptions: 0,
      refreshTokenExpiresAt: null
    });
    erroredOpsMock.mockResolvedValue([{
      opId: 'op-1', entityType: 'invoice', entityKind: 'invoice', displayName: 'INV-1001',
      operation: 'export_invoice', status: 'failed', attempts: 3,
      lastError: 'Xero rejected the invoice: contact is archived',
      timestamp: '2026-11-01T10:00:00Z', batchId: null, batchLabel: null, batchQueuedAt: null
    }]);

    render(<Panel adapterType="xero" />);

    fireEvent.click(await screen.findByRole('button', { name: 'View errored operations' }));

    expect(await screen.findByText('Errored Xero sync operations')).toBeInTheDocument();
    expect(await screen.findByText('Xero rejected the invoice: contact is archived')).toBeInTheDocument();
    expect(screen.getByText('INV-1001')).toBeInTheDocument();
    expect(screen.getByText('Export invoice')).toBeInTheDocument();
    expect(erroredOpsMock).toHaveBeenCalledWith({ preferredAdapterType: 'xero', preferredTargetRealm: 'conn-1' });
  });
});
