// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  webhookInfo: vi.fn(),
  rotate: vi.fn(),
  save: vi.fn(),
  testConnection: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../../actions/integrations/tacticalRmmActions', () => ({
  getTacticalRmmWebhookInfo: fixture.webhookInfo,
  rotateTacticalRmmWebhookSecret: fixture.rotate,
  getTacticalRmmSettings: async () => ({ success: true }),
  getTacticalRmmConnectionSummary: async () => ({ success: true }),
  listTacticalRmmOrganizationMappings: async () => ({ success: true, mappings: [] }),
  backfillTacticalRmmAlerts: vi.fn(),
  disconnectTacticalRmmIntegration: vi.fn(),
  ingestTacticalRmmSoftwareInventory: vi.fn(),
  saveTacticalRmmConfiguration: fixture.save,
  syncTacticalRmmOrganizations: vi.fn(),
  syncTacticalRmmDevices: vi.fn(),
  testTacticalRmmConnection: fixture.testConnection,
  updateTacticalRmmOrganizationMapping: vi.fn(),
}));
vi.mock('../../../actions/integrations/rmmAlertRuleActions', () => ({
  getRmmIntegrationIdByProvider: async () => ({ success: false }),
}));
vi.mock('../../../actions/clientLookupActions', () => ({ getIntegrationContacts: async () => [] }));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  // Read, not imported: an import would make this package depend on the server app.
  const integrations = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../../../server/public/locales/en/msp/integrations.json'), 'utf8'),
  );
  const i18n = createInstance();
  await i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: integrations } } });
  // One stable t, as the real hook gives: a new one per render would reload the panel forever.
  const translation = { t: i18n.t.bind(i18n) };
  return { useTranslation: () => translation };
});
vi.mock('@alga-psa/ui/context', () => ({
  useClientPickerSearch: () => ({}),
  useQuickAddClient: () => ({ renderQuickAddContact: () => null }),
}));
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: fixture.toast }) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, onConfirm, message, confirmLabel }: {
    isOpen: boolean; onConfirm: () => void; message: string; confirmLabel: string;
  }) => isOpen ? <div role="dialog"><p>{message}</p><button onClick={onConfirm}>{confirmLabel}</button></div> : null,
}));
vi.mock('./RmmUserContactMappingPanel', () => ({ buildRmmPeopleModeOptions: () => [], RmmUserContactMappingPanel: () => null }));
vi.mock('./RmmOrganizationClientChangeDialog', () => ({ RmmOrganizationClientChangeDialog: () => null }));
vi.mock('./RmmOrganizationBillingProfileSelect', () => ({ RmmOrganizationBillingProfileSelect: () => null }));
vi.mock('./RmmAlertAutomationSettings', () => ({ RmmAlertAutomationSettings: () => null }));
vi.mock('./RmmDeviceSyncSettings', () => ({ RmmDeviceSyncSettings: () => null }));

import { TacticalRmmIntegrationSettings } from './TacticalRmmIntegrationSettings';

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('T007 omits the secret and rotate control when the server denies secret management', async () => {
  fixture.webhookInfo.mockResolvedValue({ success: false, error: 'Forbidden', code: 'forbidden' });
  render(<TacticalRmmIntegrationSettings />);
  await screen.findByText('Webhook information requires permission to manage the Tactical integration.');
  expect(screen.queryByText(/requires settings read permission/i)).toBeNull();
  expect(screen.queryByLabelText('Header secret')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Rotate webhook secret' })).toBeNull();
});

it('T007 masks the current secret and rotates only after confirmation', async () => {
  const webhook = { url: 'https://demo.example/webhook', headerName: 'X-Test', secret: 'fixture-old', payloadTemplate: '{}' };
  fixture.webhookInfo.mockResolvedValue({ success: true, webhook });
  fixture.rotate.mockResolvedValue({ success: true, webhook: { ...webhook, secret: 'fixture-new' } });
  const { container } = render(<TacticalRmmIntegrationSettings />);
  const rotate = await screen.findByRole('button', { name: 'Rotate webhook secret' });
  expect(container.querySelector('#tacticalrmm-webhook-secret')?.getAttribute('type')).toBe('password');
  fireEvent.click(rotate);
  expect(fixture.rotate).not.toHaveBeenCalled();
  expect(screen.getByText('Alerts will be rejected until you update the shared secret in Tactical.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
  await screen.findByDisplayValue('fixture-new');
  expect(container.querySelector('#tacticalrmm-webhook-secret')?.getAttribute('type')).toBe('password');
});

it('renders the localized rotation failure notice', async () => {
  fixture.webhookInfo.mockResolvedValue({
    success: true, webhook: { url: 'https://demo.example/webhook', headerName: 'X-Test', secret: 'fixture-old', payloadTemplate: '{}' },
  });
  fixture.rotate.mockResolvedValue({ success: false, error: 'Forbidden', code: 'forbidden' });
  render(<TacticalRmmIntegrationSettings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Rotate webhook secret' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
  await waitFor(() => expect(fixture.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Webhook rotation failed' })));
});

const PERMISSION = 'Webhook information requires permission to manage the Tactical integration.';
const NOT_CONFIGURED = 'Save your Tactical RMM configuration to get the webhook URL and secret.';
const LOAD_FAILED = 'Webhook information could not be loaded. The secret storage may be unavailable. Try again in a moment.';
const notConfigured = { success: false, error: 'Tactical RMM is not configured.', code: 'not_configured' };
const configured = {
  success: true,
  webhook: { url: 'https://demo.example/webhook', headerName: 'X-Test', secret: 'fixture-first', payloadTemplate: '{}' },
};

/** The panel disables its buttons until settings have loaded. */
async function clickWhenEnabled(name: string | RegExp) {
  const button = () => screen.getByRole<HTMLButtonElement>('button', { name });
  await waitFor(() => expect(button().disabled).toBe(false));
  fireEvent.click(button());
}

function expectNoWebhookControls(container: HTMLElement) {
  expect(container.querySelector('#tacticalrmm-webhook-url')).toBeNull();
  expect(container.querySelector('#tacticalrmm-webhook-secret')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Rotate webhook secret' })).toBeNull();
}

it('says an unconfigured integration is not configured, not denied', async () => {
  fixture.webhookInfo.mockResolvedValue(notConfigured);
  const { container } = render(<TacticalRmmIntegrationSettings />);
  await screen.findByText(NOT_CONFIGURED);
  expect(screen.queryByText(PERMISSION)).toBeNull();
  expectNoWebhookControls(container);
});

it('shows the URL, masked secret and rotate control after the first save, without Refresh', async () => {
  fixture.webhookInfo.mockResolvedValueOnce(notConfigured).mockResolvedValue(configured);
  fixture.save.mockResolvedValue({ success: true });
  const { container } = render(<TacticalRmmIntegrationSettings />);
  await screen.findByText(NOT_CONFIGURED);
  // Loading settings overwrites the form, so type only after it finishes.
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Test connection' }).disabled).toBe(false));
  fireEvent.change(container.querySelector('#tacticalrmm-instance-url')!, { target: { value: 'https://rmm.example' } });
  fireEvent.change(container.querySelector('#tacticalrmm-api-key')!, { target: { value: 'fixture-key' } });
  await clickWhenEnabled(/save/i);
  await screen.findByDisplayValue('https://demo.example/webhook');
  expect(container.querySelector('#tacticalrmm-webhook-secret')?.getAttribute('type')).toBe('password');
  expect(screen.getByRole('button', { name: 'Rotate webhook secret' })).toBeTruthy();
  expect(screen.queryByText(NOT_CONFIGURED)).toBeNull();
});

it('refreshes webhook information after a successful connection test', async () => {
  fixture.webhookInfo.mockResolvedValueOnce(notConfigured).mockResolvedValue(configured);
  fixture.testConnection.mockResolvedValue({ success: true });
  render(<TacticalRmmIntegrationSettings />);
  await screen.findByText(NOT_CONFIGURED);
  await clickWhenEnabled('Test connection');
  await screen.findByDisplayValue('https://demo.example/webhook');
});

it.each([
  ['a storage failure result', () => fixture.webhookInfo.mockResolvedValue({
    success: false, error: 'Webhook secret storage is unavailable.', code: 'unavailable',
  })],
  ['a failed request', () => fixture.webhookInfo.mockRejectedValue(new Error('network'))],
])('reports %s without claiming a permission denial', async (_name, arrange) => {
  arrange();
  const { container } = render(<TacticalRmmIntegrationSettings />);
  await screen.findByText(LOAD_FAILED);
  expect(screen.queryByText(PERMISSION)).toBeNull();
  expectNoWebhookControls(container);
});
