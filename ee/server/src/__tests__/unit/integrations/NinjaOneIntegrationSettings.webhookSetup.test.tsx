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

  it('warns and offers Reconnect', async () => {
    await renderWithStatus({ ...connected, webhook_setup_required: true });

    expect(document.getElementById('ninjaone-webhook-setup-alert')).not.toBeNull();
    expect(reconnectButton()?.textContent).toContain('Reconnect');
  });

  it('shows neither for a healthy integration', async () => {
    await renderWithStatus({ ...connected, webhook_setup_required: false });

    expect(document.getElementById('ninjaone-webhook-setup-alert')).toBeNull();
    expect(reconnectButton()).toBeNull();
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
