// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const actions = vi.hoisted(() => ({
  getNinjaOneConnectionStatus: vi.fn(),
  disconnectNinjaOneIntegration: vi.fn(),
  syncNinjaOneOrganizations: vi.fn(),
  triggerNinjaOneFullSync: vi.fn(),
  getNinjaOneConnectUrl: vi.fn(),
  saveNinjaOneCredentials: vi.fn(),
  getNinjaOneCredentialsStatus: vi.fn(),
}));

vi.mock('../../../lib/actions/integrations/ninjaoneActions', () => actions);

vi.mock('@alga-psa/integrations/actions', () => ({
  getRmmIntegrationIdByProvider: vi.fn(async () => ({ success: false })),
}));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmAlertAutomationSettings', () => ({
  RmmAlertAutomationSettings: () => null,
}));
vi.mock('@alga-psa/integrations/components/settings/integrations/RmmDeviceSyncSettings', () => ({
  RmmDeviceSyncSettings: () => null,
}));
vi.mock('../../../components/settings/integrations/NinjaOneComplianceDashboard', () => ({
  default: () => null,
}));
vi.mock('../../../components/settings/integrations/ninjaone/OrganizationMappingManager', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('@ee/__tests__/utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});

import NinjaOneIntegrationSettings from '../../../components/settings/integrations/NinjaOneIntegrationSettings';

const connected = {
  provider: 'ninjaone',
  is_connected: true,
  is_active: true,
  instance_url: 'https://eu.ninjarmm.com',
};

const reconnectButton = () => document.getElementById('ninjaone-reconnect-button');
// The Button variants differ only in their classes.
const PRIMARY = 'bg-[rgb(var(--color-primary-500))]';
const SECONDARY = 'bg-[rgb(var(--color-secondary-500))]';

async function renderWithStatus(status: Record<string, unknown>) {
  actions.getNinjaOneConnectionStatus.mockResolvedValue(status);
  render(<NinjaOneIntegrationSettings />);
  await waitFor(() => {
    expect(document.getElementById('ninjaone-disconnect-button')).not.toBeNull();
  });
}

describe('NinjaOne settings: incomplete webhook setup', () => {
  beforeEach(() => {
    (Object.values(actions) as Array<{ mockReset: () => void }>).forEach((fn) => fn.mockReset());
    actions.getNinjaOneCredentialsStatus.mockResolvedValue({ hasCredentials: true, clientId: 'id' });
    // No URL: the component would navigate, which jsdom does not implement.
    actions.getNinjaOneConnectUrl.mockResolvedValue({ success: false, error: 'stop here' });
  });

  afterEach(cleanup);

  it('warns and offers Reconnect as the primary action', async () => {
    await renderWithStatus({ ...connected, webhook_setup_required: true });

    expect(document.getElementById('ninjaone-webhook-setup-alert')).not.toBeNull();
    expect(reconnectButton()?.textContent).toContain('Reconnect');
    expect(reconnectButton()?.className).toContain(PRIMARY);
  });

  it('offers a secondary Reconnect, and no warning, for a healthy integration', async () => {
    await renderWithStatus({ ...connected, webhook_setup_required: false });

    expect(document.getElementById('ninjaone-webhook-setup-alert')).toBeNull();
    expect(document.getElementById('ninjaone-webhook-failure-alert')).toBeNull();
    expect(reconnectButton()?.className).toContain(SECONDARY);
    expect(reconnectButton()?.className).not.toContain(PRIMARY);

    fireEvent.click(reconnectButton()!);
    await waitFor(() => expect(actions.getNinjaOneConnectUrl).toHaveBeenCalledWith('EU'));
    expect(actions.disconnectNinjaOneIntegration).not.toHaveBeenCalled();
  });

  it('emphasizes Reconnect when the authorization has to be renewed', async () => {
    await renderWithStatus({ ...connected, reconnect_required: true });

    expect(screen.getByText(/authorization can no longer be refreshed/)).toBeTruthy();
    expect(document.getElementById('ninjaone-webhook-setup-alert')).toBeNull();
    expect(reconnectButton()?.className).toContain(PRIMARY);
  });

  it('says both when the authorization has expired and webhook setup is incomplete', async () => {
    await renderWithStatus({ ...connected, reconnect_required: true, webhook_setup_required: true });

    expect(screen.getByText(/authorization can no longer be refreshed/)).toBeTruthy();
    expect(document.getElementById('ninjaone-webhook-setup-alert')).not.toBeNull();
    // One button answers both.
    expect(document.querySelectorAll('#ninjaone-reconnect-button')).toHaveLength(1);
    expect(reconnectButton()?.className).toContain(PRIMARY);
  });

  it.each([
    ['https://app.ninjarmm.com', 'US'],
    ['https://eu.ninjarmm.com', 'EU'],
    ['https://ca.ninjarmm.com', 'CA'],
  ])('reconnects to the region of %s without disconnecting', async (instanceUrl, region) => {
    await renderWithStatus({ ...connected, instance_url: instanceUrl, webhook_setup_required: true });

    fireEvent.click(reconnectButton()!);

    await waitFor(() => expect(actions.getNinjaOneConnectUrl).toHaveBeenCalledWith(region));
    expect(actions.disconnectNinjaOneIntegration).not.toHaveBeenCalled();
  });

  it.each([
    ['an unrecognized instance URL', 'https://elsewhere.example'],
    ['no instance URL', undefined],
  ])('shows an error instead of assuming a region for %s', async (_label, instanceUrl) => {
    await renderWithStatus({ ...connected, instance_url: instanceUrl, webhook_setup_required: true });

    fireEvent.click(reconnectButton()!);

    await screen.findByText(/does not match a known region/);
    expect(actions.getNinjaOneConnectUrl).not.toHaveBeenCalled();
    expect(screen.getByText(/does not match a known region/)).toBeTruthy();
  });
});

describe('NinjaOne settings: webhook setup failed during authorization', () => {
  beforeEach(() => {
    (Object.values(actions) as Array<{ mockReset: () => void }>).forEach((fn) => fn.mockReset());
    actions.getNinjaOneCredentialsStatus.mockResolvedValue({ hasCredentials: true, clientId: 'id' });
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
  });

  const failureAlert = () => document.getElementById('ninjaone-webhook-failure-alert');

  async function landWith(code: string, status: Record<string, unknown>) {
    window.history.replaceState(
      {}, '',
      `/msp/settings?category=rmm&rmmProvider=ninjaone&ninjaone_status=success&webhook_error=${code}`,
    );
    await renderWithStatus(status);
  }

  it.each([
    ['not_system_administrator', /A NinjaOne system administrator must reconnect/],
    ['registration_failed', /webhook setup failed\. Reconnect to try again/],
    ['anything else', /webhook setup failed\. Reconnect to try again/],
  ])('says what happened for %s, and still says it after a refresh', async (code, message) => {
    await landWith(code, { ...connected, webhook_setup_required: true });

    expect(failureAlert()?.textContent).toMatch(message);
    expect(failureAlert()?.textContent).toContain('NinjaOne is connected');
    expect(document.getElementById('ninjaone-webhook-setup-alert')).not.toBeNull();
    expect(document.getElementById('ninjaone-success-alert')).toBeNull();
    expect(window.location.search).toBe('?category=rmm&rmmProvider=ninjaone');

    const refresh = document.getElementById('ninjaone-refresh-status') as HTMLButtonElement;
    await waitFor(() => expect(refresh.disabled).toBe(false));
    fireEvent.click(refresh);
    await waitFor(() => expect(actions.getNinjaOneConnectionStatus).toHaveBeenCalledTimes(2));
    expect(failureAlert()?.textContent).toMatch(message);
  });

  it('offers Reconnect when an earlier registration still counts as set up', async () => {
    await landWith('not_system_administrator', { ...connected, webhook_setup_required: false });

    expect(failureAlert()).not.toBeNull();
    expect(document.getElementById('ninjaone-webhook-setup-alert')).toBeNull();
    expect(reconnectButton()?.className).toContain(PRIMARY);
  });
});
