/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const getXeroConnectionStatusMock = vi.hoisted(() => vi.fn());
const saveXeroCredentialsMock = vi.hoisted(() => vi.fn());
const disconnectXeroMock = vi.hoisted(() => vi.fn());
const copyTextToClipboardMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/ui/lib/clipboard', () => ({ copyTextToClipboard: copyTextToClipboardMock }));
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: toastMock }) }));

vi.mock('next/navigation', () => ({
  useSearchParams: useSearchParamsMock
}));

vi.mock('../../xero/XeroLiveMappingManager', () => ({
  XeroLiveMappingManager: ({ defaultConnection }: { defaultConnection: { connectionId: string } }) => <div data-testid="xero-live-mapping-manager">{defaultConnection.connectionId}</div>
}));

vi.mock('../../../actions/integrations/xeroActions', () => ({
  getXeroConnectionStatus: (...args: unknown[]) => getXeroConnectionStatusMock(...args),
  saveXeroCredentials: (...args: unknown[]) => saveXeroCredentialsMock(...args),
  disconnectXero: (...args: unknown[]) => disconnectXeroMock(...args)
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
    loaded: true
  }
}));

vi.mock('./useAccountingCapabilities', () => ({
  useAccountingCapabilities: () => accountingCapsState.current
}));

describe('XeroIntegrationSettings contracts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accountingCapsState.current = {
      catalogRead: true,
      connectionsManage: true,
      mappingsManage: true,
      exportsExecute: true,
      remoteMutate: true,
      hasAny: true,
      loaded: true
    };
    useSearchParamsMock.mockReturnValue(new URLSearchParams('accounting_integration=xero'));
    getXeroConnectionStatusMock.mockResolvedValue({
      connections: [],
      connected: false,
      defaultConnectionId: undefined,
      defaultConnection: undefined,
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.payments.read', 'accounting.contacts'],
      scopeSource: 'default',
      credentials: {
        clientIdConfigured: false,
        clientSecretConfigured: false,
        ready: false
      },
      error: 'Add a Xero client ID and client secret before connecting live Xero.'
    });
    saveXeroCredentialsMock.mockResolvedValue({ success: true });
    disconnectXeroMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    cleanup();
  });

  it('T004: displays the redirect URI and Xero OAuth scopes for customer app setup', async () => {
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByDisplayValue('https://example.com/api/integrations/xero/callback')).toBeInTheDocument();
    expect(screen.getByText('offline_access')).toBeInTheDocument();
    expect(screen.getByText('accounting.settings.read')).toBeInTheDocument();
    expect(screen.getByText('accounting.invoices')).toBeInTheDocument();
    expect(screen.getByText('accounting.payments.read')).toBeInTheDocument();
    expect(screen.getByText('accounting.contacts')).toBeInTheDocument();
    expect(screen.queryByText('accounting.banktransactions')).not.toBeInTheDocument();
    // The write payment scope is never requested; only the read scope is.
    expect(screen.queryByText('accounting.payments')).not.toBeInTheDocument();
    expect(screen.getByText(/Reconnect Xero after changing permissions/)).toBeInTheDocument();
  });

  it('flags a deployment scope override and reports ignored invalid override entries', async () => {
    getXeroConnectionStatusMock.mockResolvedValueOnce({
      connections: [],
      connected: false,
      defaultConnectionId: undefined,
      defaultConnection: undefined,
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.contacts'],
      scopeSource: 'default',
      scopeOverrideInvalid: ['Accounting.Settings'],
      credentials: {
        clientIdConfigured: false,
        clientSecretConfigured: false,
        ready: false
      }
    });
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText(/XERO_OAUTH_SCOPES override was ignored because it contains invalid entries/)).toBeInTheDocument();
  });

  it('T009/T027: keeps Connect disabled and surfaces missing-credentials guidance until credentials are configured', async () => {
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText('Sign in to the Xero developer portal, click “New app”, and choose “Web app”.')).toBeInTheDocument();
    expect(screen.getByText('No live Xero organisation is connected yet. Save credentials, then click Connect Xero.')).toBeInTheDocument();
    // Without a shared app on this deployment there is no second way in.
    expect(screen.queryByRole('button', { name: 'Connect with the shared app' })).not.toBeInTheDocument();
    // fdce19500a: the raw status.error alert is reserved for connection-level issues
    // (expired tokens); when no connection exists it must not echo the disconnected state.
    expect(screen.queryByText('Add a Xero client ID and client secret before connecting live Xero.')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Connect Xero' })[0]).toBeDisabled();
    });
  });

  it('T022: offers Xero CSV as a quiet file-based alternative', async () => {
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText(/If you prefer a manual workflow, keep using/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Use Xero CSV' })).toHaveAttribute('href', '/msp/settings/integrations?category=accounting&accounting_integration=xero_csv');
  });

  it('shows the Accounting Exports link only with exports_execute', async () => {
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);
    expect(await screen.findByRole('link', { name: 'Open Accounting exports' })).toHaveAttribute('href', '/msp/billing?tab=accounting-exports');

    cleanup();
    accountingCapsState.current = {
      ...accountingCapsState.current,
      exportsExecute: false
    };
    render(<XeroIntegrationSettings />);

    await waitFor(() => expect(getXeroConnectionStatusMock).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: 'Open Accounting exports' })).not.toBeInTheDocument();
  });

  it('T021: renders the live Xero mapping area only when a default connected organisation exists', async () => {
    getXeroConnectionStatusMock.mockResolvedValueOnce({
      connections: [
        {
          connectionId: 'connection-1',
          xeroTenantId: 'xero-tenant-1',
          tenantName: 'Acme Holdings',
          status: 'connected'
        }
      ],
      connected: true,
      defaultConnectionId: 'connection-1',
      defaultConnection: {
        connectionId: 'connection-1',
        xeroTenantId: 'xero-tenant-1',
        tenantName: 'Acme Holdings',
        status: 'connected'
      },
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.contacts'],
      scopeSource: 'default',
      credentials: {
        clientIdConfigured: true,
        clientSecretConfigured: true,
        ready: true
      }
    });

    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByTestId('xero-live-mapping-manager')).toHaveTextContent('connection-1');
    expect(screen.getByText('Live Xero mapping & configuration')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Xero' }));
    const prompt = await screen.findByRole('dialog');
    expect(prompt).toHaveClass('max-w-3xl');
    expect(prompt.querySelector('ul')).toHaveClass('overflow-y-auto');
    expect(prompt.querySelector('li')).toHaveTextContent('Acme Holdings');

    cleanup();

    getXeroConnectionStatusMock.mockResolvedValueOnce({
      connections: [],
      connected: false,
      defaultConnectionId: undefined,
      defaultConnection: undefined,
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.contacts'],
      scopeSource: 'default',
      credentials: {
        clientIdConfigured: true,
        clientSecretConfigured: true,
        ready: true
      }
    });

    render(<XeroIntegrationSettings />);

    await waitFor(() => {
      expect(screen.queryByTestId('xero-live-mapping-manager')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/Connect a live Xero organisation before configuring live Xero item and tax mappings/)).toBeInTheDocument();
  });

  it('T026: uses the first default Xero connection for the mapping context without rendering an org picker', async () => {
    getXeroConnectionStatusMock.mockResolvedValueOnce({
      connections: [
        {
          connectionId: 'connection-1',
          xeroTenantId: 'xero-tenant-1',
          tenantName: 'Acme Holdings',
          status: 'connected'
        },
        {
          connectionId: 'connection-2',
          xeroTenantId: 'xero-tenant-2',
          tenantName: 'Backup Org',
          status: 'connected'
        }
      ],
      connected: true,
      defaultConnectionId: 'connection-1',
      defaultConnection: {
        connectionId: 'connection-1',
        xeroTenantId: 'xero-tenant-1',
        tenantName: 'Acme Holdings',
        status: 'connected'
      },
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.contacts'],
      scopeSource: 'default',
      credentials: {
        clientIdConfigured: true,
        clientSecretConfigured: true,
        ready: true
      }
    });

    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByTestId('xero-live-mapping-manager')).toHaveTextContent('connection-1');
    expect(screen.getAllByText('Acme Holdings').length).toBeGreaterThan(0);
    expect(screen.queryByText('Select organisation')).not.toBeInTheDocument();
  });

  it('T028: surfaces the expired default-connection error state when the stored Xero connection cannot authenticate', async () => {
    getXeroConnectionStatusMock.mockResolvedValueOnce({
      connections: [
        {
          connectionId: 'connection-1',
          xeroTenantId: 'xero-tenant-1',
          tenantName: 'Acme Holdings',
          status: 'expired'
        }
      ],
      connected: false,
      defaultConnectionId: 'connection-1',
      defaultConnection: {
        connectionId: 'connection-1',
        xeroTenantId: 'xero-tenant-1',
        tenantName: 'Acme Holdings',
        status: 'expired'
      },
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.contacts'],
      scopeSource: 'default',
      credentials: {
        clientIdConfigured: true,
        clientSecretConfigured: true,
        ready: true
      },
      error: 'Your default Xero connection has expired. Disconnect and reconnect Xero to continue.'
    });

    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText('Sync and exports are paused. Reconnect once to resume them for all 1 linked organisations.')).toBeInTheDocument();
    expect(screen.getByText('Connection expired')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect Xero' })).toBeInTheDocument();
  });

  it('waits for status reload before showing the saved confirmation so Connect Xero is enabled immediately', async () => {
    let resolveReload!: (value: unknown) => void;
    const reloadPromise = new Promise((resolve) => {
      resolveReload = resolve;
    });

    const unconfiguredStatus = {
      connections: [],
      connected: false,
      defaultConnectionId: undefined,
      defaultConnection: undefined,
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access', 'accounting.settings.read', 'accounting.invoices', 'accounting.payments.read', 'accounting.contacts'],
      scopeSource: 'default',
      credentials: {
        clientIdConfigured: false,
        clientSecretConfigured: false,
        ready: false
      }
    };

    getXeroConnectionStatusMock
      .mockResolvedValueOnce(unconfiguredStatus)
      .mockImplementationOnce(() => reloadPromise);

    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');
    render(<XeroIntegrationSettings />);

    const clientIdInput = await screen.findByPlaceholderText('Paste the Client ID from Xero');
    const clientSecretInput = screen.getByPlaceholderText('Paste the Client Secret from Xero');
    fireEvent.change(clientIdInput, { target: { value: 'xero-client-id' } });
    fireEvent.change(clientSecretInput, { target: { value: 'xero-client-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Xero credentials' }));

    await waitFor(() => {
      expect(saveXeroCredentialsMock).toHaveBeenCalledWith({
        clientId: 'xero-client-id',
        clientSecret: 'xero-client-secret'
      });
      expect(getXeroConnectionStatusMock).toHaveBeenCalledTimes(2);
    });

    // While the post-save reload is still in flight, Connect Xero cannot start yet,
    // so the confirmation banner must wait instead of inviting an unclickable action.
    expect(
      screen.queryByText('Xero credentials saved. You can now start the live Xero OAuth flow.')
    ).not.toBeInTheDocument();

    resolveReload({
      ...unconfiguredStatus,
      credentials: {
        clientIdConfigured: true,
        clientSecretConfigured: true,
        ready: true
      }
    });

    expect(
      await screen.findByText('Xero credentials saved. You can now start the live Xero OAuth flow.')
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Connect Xero' })[0]).toBeEnabled();
  });

  describe('own Xero app as the default path', () => {
    const sharedAppStatus = {
      connections: [] as Array<Record<string, unknown>>,
      connected: false,
      defaultConnectionId: undefined as string | undefined,
      defaultConnection: undefined as Record<string, unknown> | undefined,
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access'],
      scopeSource: 'default',
      // Ready only because the deployment has a shared Xero app.
      credentials: { clientIdConfigured: false, clientSecretConfigured: false, ready: true }
    };

    it('leads with the own-app form and keeps the shared app as a secondary choice', async () => {
      getXeroConnectionStatusMock.mockResolvedValue(sharedAppStatus);
      const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');
      render(<XeroIntegrationSettings />);

      const clientIdInput = await screen.findByPlaceholderText('Paste the Client ID from Xero');
      expect(screen.queryByText('Credentials saved')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Connect Xero' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Connect with the shared app' })).toBeEnabled();
      expect(screen.getByRole('link', { name: 'Open the Xero developer portal' })).toHaveAttribute(
        'href',
        'https://developer.xero.com/app/manage'
      );

      const connectionCard = document.getElementById('xero-integration-connection-card');
      expect(connectionCard).not.toBeNull();
      expect(clientIdInput.compareDocumentPosition(connectionCard as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it.each([
      [true, 'Redirect URI copied'],
      [false, 'The redirect URI could not be copied.']
    ])('copies the redirect URI and reports the result (%s)', async (copied, title) => {
      copyTextToClipboardMock.mockResolvedValue(copied);
      getXeroConnectionStatusMock.mockResolvedValue(sharedAppStatus);
      const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');
      render(<XeroIntegrationSettings />);

      fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
      await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title })));
      expect(copyTextToClipboardMock).toHaveBeenCalledWith('https://example.com/api/integrations/xero/callback');
    });

    it('asks a workspace connected through the shared app to disconnect before switching', async () => {
      const connection = {
        connectionId: 'connection-1',
        xeroTenantId: 'xero-tenant-1',
        tenantName: 'Acme Holdings',
        status: 'connected'
      };
      getXeroConnectionStatusMock.mockResolvedValue({
        ...sharedAppStatus,
        connections: [connection],
        connected: true,
        defaultConnectionId: 'connection-1',
        defaultConnection: connection
      });
      const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');
      render(<XeroIntegrationSettings />);

      expect(await screen.findByText('Using the shared AlgaPSA app')).toBeInTheDocument();
      expect(screen.queryByPlaceholderText('Paste the Client ID from Xero')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Replace credentials' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Disconnect Xero' })).toBeEnabled();
    });
  });
});
