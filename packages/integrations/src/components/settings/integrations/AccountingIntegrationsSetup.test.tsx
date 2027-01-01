/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/msp/settings/integrations',
  useSearchParams: useSearchParamsMock
}));

const getQboConnectionStatusMock = vi.hoisted(() => vi.fn());
const getXeroConnectionStatusMock = vi.hoisted(() => vi.fn());
vi.mock('../../../actions/qboActions', () => ({ getQboConnectionStatus: getQboConnectionStatusMock }));
vi.mock('../../../actions/integrations/xeroActions', () => ({ getXeroConnectionStatus: getXeroConnectionStatusMock }));

vi.mock('./CSVIntegrationSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="quickbooks-csv-settings-stub">QuickBooks CSV Settings</div>
}));

vi.mock('./XeroCsvIntegrationSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="xero-csv-settings-stub">Xero CSV Settings</div>
}));

vi.mock('./QuickBooksDesktopIntegrationSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="qbd-settings-stub">QuickBooks Desktop Settings</div>
}));

vi.mock('./XeroIntegrationSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="xero-settings-stub">Live Xero Settings</div>
}));

vi.mock('./QboIntegrationSettings', () => ({
  __esModule: true,
  default: () => <div data-testid="qbo-settings-stub">Live QBO Settings</div>
}));

// The capability hook drives the permission-aware navigation gate. Default to
// a fully-capable user so the setup grid renders; tests that exercise the
// denied state override it.
const useAccountingCapabilitiesMock = vi.hoisted(() => vi.fn());
vi.mock('./useAccountingCapabilities', () => ({
  useAccountingCapabilities: useAccountingCapabilitiesMock,
}));

const fullCaps = {
  catalogRead: true,
  connectionsManage: true,
  mappingsManage: true,
  exportsExecute: true,
  remoteMutate: true,
  hasAny: true,
  loaded: true,
};

describe('AccountingIntegrationsSetup live Xero contracts', () => {
  const originalEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    vi.resetModules();
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';
    useSearchParamsMock.mockReturnValue(new URLSearchParams());
    useAccountingCapabilitiesMock.mockReturnValue(fullCaps);
    getQboConnectionStatusMock.mockResolvedValue({ redirectUri: 'https://app/qbo', connected: false });
    getXeroConnectionStatusMock.mockResolvedValue({ redirectUri: 'https://app/xero', connected: false });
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

  it.each(['quickbooks_online', 'xero'])('requires Pro for the live %s connection', async (integration) => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams({ accounting_integration: integration }));
    const { default: Setup } = await import('./AccountingIntegrationsSetup');
    render(<Setup canUseLiveIntegrations={false} />);
    expect(screen.getByRole('heading', { name: /requires Pro/ })).toBeInTheDocument();
    expect(screen.queryByTestId('qbo-settings-stub')).not.toBeInTheDocument();
    expect(screen.queryByTestId('xero-settings-stub')).not.toBeInTheDocument();
  });

  it.each(['quickbooks_csv', 'xero_csv'])('allows %s without Pro', async (integration) => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams({ accounting_integration: integration }));
    const { default: Setup } = await import('./AccountingIntegrationsSetup');
    render(<Setup canUseLiveIntegrations={false} />);
    expect(screen.getByTestId(integration === 'xero_csv' ? 'xero-csv-settings-stub' : 'quickbooks-csv-settings-stub')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /requires Pro/ })).not.toBeInTheDocument();
  });

  it.each(['quickbooks_desktop', 'qbd'])('accounting_integration=%s selects the QuickBooks Desktop panel without Pro', async (integration) => {
    process.env.NEXT_PUBLIC_EDITION = 'community';
    useSearchParamsMock.mockReturnValue(new URLSearchParams({ accounting_integration: integration }));
    const { default: Setup } = await import('./AccountingIntegrationsSetup');
    render(<Setup canUseLiveIntegrations={false} />);
    expect(screen.getByTestId('qbd-settings-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('quickbooks-csv-settings-stub')).not.toBeInTheDocument();
  });

  it('offers QuickBooks Desktop (IIF) as a configurable option in every edition', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';
    const user = userEvent.setup();
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    const qbdCard = screen
      .getByText('QuickBooks Desktop (IIF)')
      .closest('#accounting-integration-card-quickbooks_desktop');
    expect(qbdCard).toBeTruthy();
    await user.click(within(qbdCard as HTMLElement).getByRole('button', { name: /^Configure / }));
    expect(screen.getByTestId('qbd-settings-stub')).toBeInTheDocument();
  });

  it('T001: enterprise mode renders live Xero and QBO beside Xero CSV as active options (no Coming Soon)', async () => {
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    const xeroCard = screen.getByText('Xero').closest('#accounting-integration-card-xero');
    const xeroCsvCard = screen
      .getAllByText('Xero CSV')[0]
      ?.closest('#accounting-integration-card-xero_csv');
    const qboCard = screen.getByText('QuickBooks Online').closest('#accounting-integration-card-quickbooks_online');

    expect(xeroCard).toBeTruthy();
    expect(screen.getAllByText('Xero CSV').length).toBeGreaterThan(0);
    expect(xeroCsvCard).toBeTruthy();
    expect(qboCard).toBeTruthy();
    expect(
      within(xeroCard as HTMLElement).getByRole('button', { name: /^Configure / })
    ).not.toBeDisabled();
    expect(
      within(xeroCsvCard as HTMLElement).getByRole('button', { name: /^Configure / })
    ).not.toBeDisabled();
    expect(
      within(qboCard as HTMLElement).getByRole('button', { name: /^Configure / })
    ).not.toBeDisabled();
    // No Coming Soon button — QBO is now enabled in EE
    expect(screen.queryByRole('button', { name: 'Coming soon' })).not.toBeInTheDocument();
    // Pro badge is present (at least one, for Xero and/or QBO)
    expect(screen.getAllByText('Pro').length).toBeGreaterThan(0);
  });

  it('T002: non-enterprise mode hides the live Xero option', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    expect(screen.queryByText(/^Xero$/)).not.toBeInTheDocument();
    expect(screen.getByText('Xero CSV')).toBeInTheDocument();
  });

  it('T003: selecting Xero loads the dedicated accounting-scoped Xero settings panel', async () => {
    const user = userEvent.setup();
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    const xeroCard = screen.getByText('Xero').closest('#accounting-integration-card-xero');
    const xeroButton = xeroCard
      ? within(xeroCard as HTMLElement).getByRole('button', { name: /^Configure / })
      : null;
    expect(xeroButton).toBeTruthy();
    await user.click(xeroButton as HTMLElement);

    expect(screen.getByTestId('xero-settings-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('xero-csv-settings-stub')).not.toBeInTheDocument();
  });

  it('T010: enterprise mode shows the QuickBooks Online card with Pro badge and enabled button', async () => {
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    const qboCard = screen.getByText('QuickBooks Online').closest('#accounting-integration-card-quickbooks_online');
    expect(qboCard).toBeTruthy();
    expect(
      within(qboCard as HTMLElement).getByRole('button', { name: /^Configure / })
    ).not.toBeDisabled();
    expect(within(qboCard as HTMLElement).getByText('Pro')).toBeInTheDocument();
  });

  it('T011: non-enterprise mode hides the QuickBooks Online card', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    expect(document.getElementById('accounting-integration-card-quickbooks_online')).not.toBeInTheDocument();
    // QuickBooks CSV is still available
    expect(screen.getByText('QuickBooks CSV')).toBeInTheDocument();
  });

  it('T012: selecting QuickBooks Online loads the QBO settings panel', async () => {
    const user = userEvent.setup();
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    const qboCard = screen.getByText('QuickBooks Online').closest('#accounting-integration-card-quickbooks_online');
    const qboButton = qboCard
      ? within(qboCard as HTMLElement).getByRole('button', { name: /^Configure / })
      : null;
    expect(qboButton).toBeTruthy();
    await user.click(qboButton as HTMLElement);

    expect(screen.getByTestId('qbo-settings-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('quickbooks-csv-settings-stub')).not.toBeInTheDocument();
  });

  it('T013: accounting_integration=quickbooks_online auto-selects the QBO panel in EE', async () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('accounting_integration=quickbooks_online'));
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    expect(screen.getByTestId('qbo-settings-stub')).toBeInTheDocument();
  });

  it('T014: accounting_integration=qbo (shorthand) auto-selects the QBO panel in EE', async () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('accounting_integration=qbo'));
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    expect(screen.getByTestId('qbo-settings-stub')).toBeInTheDocument();
  });

  it('T015: qbo_status=success auto-selects the QBO panel in EE', async () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('qbo_status=success'));
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    expect(screen.getByTestId('qbo-settings-stub')).toBeInTheDocument();
  });

  it('T016: accounting_integration=quickbooks_online does NOT select QBO panel in non-EE', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';
    useSearchParamsMock.mockReturnValue(new URLSearchParams('accounting_integration=quickbooks_online'));
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    // QBO card should not exist, so QBO panel should not be rendered
    expect(document.getElementById('accounting-integration-card-quickbooks_online')).not.toBeInTheDocument();
    expect(screen.queryByTestId('qbo-settings-stub')).not.toBeInTheDocument();
  });

  it('T017: a user with no accounting capability sees the no-permission notice instead of the configure grid', async () => {
    useAccountingCapabilitiesMock.mockReturnValue({
      catalogRead: false,
      connectionsManage: false,
      mappingsManage: false,
      exportsExecute: false,
      remoteMutate: false,
      hasAny: false,
      loaded: true,
    });
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');

    render(<AccountingIntegrationsSetup />);

    expect(document.getElementById('accounting-integrations-no-permission-card')).toBeInTheDocument();
    expect(document.getElementById('accounting-integration-card-quickbooks_csv')).not.toBeInTheDocument();
  });

  it('opens on the list alone', async () => {
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');
    render(<AccountingIntegrationsSetup />);

    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(document.getElementById('accounting-integrations-active-config')).toBeNull();
    expect(await screen.findAllByText('Not connected')).toHaveLength(2);
  });

  it('shows the state of the two live connections and none for the file exports', async () => {
    getQboConnectionStatusMock.mockResolvedValue({ redirectUri: 'https://app/qbo', defaultConnection: { status: 'active' } });
    getXeroConnectionStatusMock.mockResolvedValue({ redirectUri: 'https://app/xero', defaultConnection: { status: 'expired' } });
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');
    render(<AccountingIntegrationsSetup />);

    const row = (id: string) => within(document.getElementById(`accounting-integration-card-${id}`)!);
    expect(await row('quickbooks_online').findByText('Connected')).toBeInTheDocument();
    expect(await row('xero').findByText('Reconnect required')).toBeInTheDocument();
    for (const id of ['quickbooks_csv', 'xero_csv', 'quickbooks_desktop']) {
      expect(row(id).queryByText(/onnected/)).not.toBeInTheDocument();
    }
  });

  it('shows no state when the status cannot be read', async () => {
    // The error form of the action: no permission.
    getQboConnectionStatusMock.mockResolvedValue({ redirectUri: '', connected: false, error: 'Forbidden' });
    getXeroConnectionStatusMock.mockRejectedValue(new Error('offline'));
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');
    render(<AccountingIntegrationsSetup />);

    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.queryByText(/onnected/)).not.toBeInTheDocument();
  });

  it('does not read the connections without Pro', async () => {
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');
    render(<AccountingIntegrationsSetup canUseLiveIntegrations={false} />);
    expect(getQboConnectionStatusMock).not.toHaveBeenCalled();
    expect(getXeroConnectionStatusMock).not.toHaveBeenCalled();
  });

  it('goes back to the list and takes the integration out of the address', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/msp/settings/integrations?category=accounting&accounting_integration=xero&xero_status=success');
    useSearchParamsMock.mockReturnValue(new URLSearchParams(window.location.search));
    const { default: AccountingIntegrationsSetup } = await import('./AccountingIntegrationsSetup');
    render(<AccountingIntegrationsSetup />);

    expect(screen.getByRole('heading', { name: 'Xero' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /accountingIntegrations|accounting integrations/i }));

    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.queryByTestId('xero-settings-stub')).not.toBeInTheDocument();
    expect(window.location.search).toBe('?category=accounting');
  });
});
