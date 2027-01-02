/**
 * @vitest-environment jsdom
 *
 * Renders XeroIntegrationSettings against the real English locale resource
 * (not the component's defaultValue fallbacks), so a stale "first connected
 * organisation" translation would fail the assertion.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

function findLocaleFile(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, 'server/public/locales/en/msp/integrations.json');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    dir = path.dirname(dir);
  }
  throw new Error('English msp/integrations locale resource not found');
}

const localeRoot = path.dirname(path.dirname(path.dirname(findLocaleFile())));
const enResource = JSON.parse(fs.readFileSync(findLocaleFile(), 'utf8'));
let activeResource = enResource;

function resolveKey(resource: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object') {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, resource);
  return typeof value === 'string' ? value : undefined;
}

// Like react-i18next, `t` keeps a stable identity across renders. A fresh `t`
// per render would churn the component's `load` callback and re-fetch status
// on every render, leaving assertions racing a perpetual loading state.
const translate = (key: string, options?: { defaultValue?: string }) =>
  resolveKey(activeResource, key) ?? options?.defaultValue ?? key;

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate })
}));

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const getXeroConnectionStatusMock = vi.hoisted(() => vi.fn());
const saveXeroCredentialsMock = vi.hoisted(() => vi.fn());
const disconnectXeroMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({ useSearchParams: useSearchParamsMock }));

vi.mock('../../xero/XeroLiveMappingManager', () => ({
  XeroLiveMappingManager: () => <div data-testid="xero-live-mapping-manager" />
}));

vi.mock('../../../actions/integrations/xeroActions', () => ({
  getXeroConnectionStatus: (...args: unknown[]) => getXeroConnectionStatusMock(...args),
  saveXeroCredentials: (...args: unknown[]) => saveXeroCredentialsMock(...args),
  disconnectXero: (...args: unknown[]) => disconnectXeroMock(...args)
}));

vi.mock('./useAccountingCapabilities', () => ({
  useAccountingCapabilities: () => ({
    catalogRead: true,
    connectionsManage: true,
    mappingsManage: true,
    exportsExecute: true,
    remoteMutate: true,
    hasAny: true,
    loaded: true
  })
}));

const settings = enResource.integrations.xero.settings;

describe('XeroIntegrationSettings loaded-locale copy', () => {
  beforeEach(() => {
    activeResource = enResource;
    vi.clearAllMocks();
    useSearchParamsMock.mockReset();
    getXeroConnectionStatusMock.mockReset();
    useSearchParamsMock.mockReturnValue(new URLSearchParams('accounting_integration=xero'));
    getXeroConnectionStatusMock.mockResolvedValue({
      connections: [],
      connected: true,
      defaultConnectionId: 'conn-1',
      defaultConnection: {
        connectionId: 'conn-1',
        xeroTenantId: 'org-1',
        tenantName: 'Acme Holdings',
        status: 'connected'
      },
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access'],
      scopeSource: 'default',
      credentials: { clientIdConfigured: true, clientSecretConfigured: true, ready: true }
    });
    saveXeroCredentialsMock.mockResolvedValue({ success: true });
    disconnectXeroMock.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    cleanup();
  });

  it.each(['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'xx', 'yy'])(
    'renders saved credentials and replacement controls from the %s locale',
    async (locale) => {
      activeResource = JSON.parse(fs.readFileSync(path.join(localeRoot, locale, 'msp/integrations.json'), 'utf8'));
      const copy = activeResource.integrations.xero.settings;
      const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');
      render(<XeroIntegrationSettings />);

      // These controls must resolve through the locale, not English defaultValue fallbacks.
      expect(copy.credentialsStoredDescription).toBeTypeOf('string');
      expect(copy.actions.replaceCredentials).toBeTypeOf('string');
      expect(await screen.findByText(copy.credentialsStoredDescription)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: copy.actions.replaceCredentials }));
      const cancel = await screen.findByRole('button', { name: activeResource.integrations.accounting.dialog.cancel });
      fireEvent.click(cancel);
      expect(await screen.findByText(copy.credentialsStoredDescription)).toBeInTheDocument();
    }
  );

  it('renders the updated English mapping and reauthorization copy', async () => {
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText(settings.mapping.alert)).toBeInTheDocument();
    expect(await screen.findByText(settings.scopeReconnectNote)).toBeInTheDocument();
    // Re-renders must not trigger another status fetch (which would flip the
    // panel back into its loading state).
    expect(getXeroConnectionStatusMock).toHaveBeenCalledTimes(1);

    const rendered = document.body.textContent ?? '';
    expect(rendered).not.toContain('first connected Xero organisation');
    expect(rendered).not.toContain('first stored Xero connection');
  });

  it('renders the updated connection-success copy after OAuth', async () => {
    useSearchParamsMock.mockReturnValue(
      new URLSearchParams('accounting_integration=xero&xero_status=success')
    );
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText(settings.connectSuccess)).toBeInTheDocument();
    expect(settings.connectSuccess).not.toContain('first connected');
    expect(window.location.search).not.toContain('xero_status');
  });

  it('surfaces an ambiguous default organisation instead of claiming none is connected', async () => {
    getXeroConnectionStatusMock.mockResolvedValue({
      connections: [],
      connected: false,
      defaultConnectionId: undefined,
      defaultConnection: undefined,
      redirectUri: 'https://example.com/api/integrations/xero/callback',
      scopes: ['offline_access'],
      scopeSource: 'default',
      credentials: { clientIdConfigured: true, clientSecretConfigured: true, ready: true },
      error:
        'The saved default Xero organisation (org-shared) is owned by more than one connection. Choose which connection is the default in the accounting settings before syncing or configuring mappings.',
      errorCode: 'SELECTION_AMBIGUOUS'
    });
    const { default: XeroIntegrationSettings } = await import('./XeroIntegrationSettings');

    render(<XeroIntegrationSettings />);

    expect(await screen.findByText(/owned by more than one connection/)).toBeInTheDocument();
    expect(
      screen.queryByText('No live Xero organisation is connected yet. Save credentials, then click Connect Xero.')
    ).not.toBeInTheDocument();
  });

  it('defines all Xero unmapped tax-region warning and inactive-suffix keys with valid tokens across all 12 locales', () => {
    const locales = ['af', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];
    for (const locale of locales) {
      const resource = JSON.parse(
        fs.readFileSync(path.join(localeRoot, locale, 'msp/integrations.json'), 'utf8')
      );
      const inactiveSuffix = resolveKey(resource, 'integrations.accounting.modules.alga.inactiveSuffix');
      const title = resolveKey(resource, 'integrations.accounting.modules.xero.taxCodes.unmappedWarningTitle');
      const description = resolveKey(resource, 'integrations.accounting.modules.xero.taxCodes.unmappedWarningDescription');
      const action = resolveKey(resource, 'integrations.accounting.modules.xero.taxCodes.unmappedWarningAction');
      const tabBadge = resolveKey(resource, 'integrations.accounting.modules.xero.taxCodes.unmappedTabBadge');
      const tabSummary = resolveKey(resource, 'integrations.accounting.modules.xero.taxCodes.unmappedTabSummary');

      expect(inactiveSuffix, `${locale}:inactiveSuffix`).toBeTruthy();
      expect(title, `${locale}:unmappedWarningTitle`).toContain('{{count}}');
      expect(description, `${locale}:unmappedWarningDescription`).toContain('{{regions}}');
      expect(action, `${locale}:unmappedWarningAction`).toBeTruthy();
      expect(tabBadge, `${locale}:unmappedTabBadge`).toContain('{{count}}');
      expect(tabSummary, `${locale}:unmappedTabSummary`).toContain('{{count}}');
    }
  });
});
