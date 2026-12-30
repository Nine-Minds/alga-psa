/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const getXeroCsvSettingsMock = vi.hoisted(() => vi.fn());
const updateXeroCsvSettingsMock = vi.hoisted(() => vi.fn());

// The component imports this module directly, so mocking the actions barrel would leave the real server action running.
vi.mock('../../../actions/integrations/xeroCsvActions', () => ({
  getXeroCsvSettings: (...args: unknown[]) => getXeroCsvSettingsMock(...args),
  updateXeroCsvSettings: (...args: unknown[]) => updateXeroCsvSettingsMock(...args)
}));

vi.mock('@alga-psa/integrations/components/csv/XeroCsvMappingManager', () => ({
  XeroCsvMappingManager: () => <div data-testid="xero-csv-mapping-manager">Xero CSV Mapping Manager</div>
}));

vi.mock('./XeroCsvClientSyncPanel', () => ({
  XeroCsvClientSyncPanel: () => <div data-testid="xero-csv-client-sync-panel">Xero CSV Client Sync</div>
}));

// The accounting-capability hook is exercised per-test through this mutable
// state holder; default to a fully-capable user so the panels render their
// content (an unauthenticated test session would otherwise show the
// no-permission card).
const accountingCapsState = vi.hoisted(() => ({
  current: {
    catalogRead: true,
    connectionsManage: true,
    mappingsManage: true,
    exportsExecute: true,
    remoteMutate: true,
    hasAny: true,
    loaded: true,
  },
}));

vi.mock('./useAccountingCapabilities', () => ({
  useAccountingCapabilities: () => accountingCapsState.current,
}));


describe('XeroCsvIntegrationSettings contracts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accountingCapsState.current = {
      catalogRead: true,
      connectionsManage: true,
      mappingsManage: true,
      exportsExecute: true,
      remoteMutate: true,
      hasAny: true,
      loaded: true,
    };
    getXeroCsvSettingsMock.mockResolvedValue({
      setupAcknowledged: true,
      dateFormat: 'MM/DD/YYYY',
      defaultCurrency: '',
      taxImportEnabled: true
    });
    updateXeroCsvSettingsMock.mockResolvedValue({
      setupAcknowledged: true,
      dateFormat: 'MM/DD/YYYY',
      defaultCurrency: '',
      taxImportEnabled: true
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('T023: existing Xero CSV settings still render the accounting export workflow entry points after live Xero is re-enabled', async () => {
    const { default: XeroCsvIntegrationSettings } = await import('./XeroCsvIntegrationSettings');

    render(<XeroCsvIntegrationSettings />);
    expect(await screen.findByTestId('xero-csv-mapping-manager')).toBeInTheDocument();
    expect(getXeroCsvSettingsMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Failed to load settings')).not.toBeInTheDocument();

    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect((await screen.findAllByText(/Billing → Accounting exports/)).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Open Accounting exports' })).toHaveAttribute(
      'href',
      '/msp/billing?tab=accounting-exports'
    );
    expect(screen.getByTestId('xero-csv-mapping-manager')).toBeInTheDocument();
    expect(screen.getByTestId('xero-csv-client-sync-panel')).toBeInTheDocument();
  });

  it('hides the Accounting Exports link without exports_execute', async () => {
    accountingCapsState.current = {
      ...accountingCapsState.current,
      exportsExecute: false,
    };
    const { default: XeroCsvIntegrationSettings } = await import('./XeroCsvIntegrationSettings');

    render(<XeroCsvIntegrationSettings />);
    // Headings can render while settings load; the mapping panel appears only once they have.
    expect(await screen.findByTestId('xero-csv-mapping-manager')).toBeInTheDocument();

    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Accounting exports' })).not.toBeInTheDocument();
  });
});
