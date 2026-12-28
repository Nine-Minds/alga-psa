// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  webhookInfo: vi.fn(),
  rotate: vi.fn(),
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
  saveTacticalRmmConfiguration: vi.fn(),
  syncTacticalRmmOrganizations: vi.fn(),
  syncTacticalRmmDevices: vi.fn(),
  testTacticalRmmConnection: vi.fn(),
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
  return { useTranslation: () => ({ t: i18n.t.bind(i18n) }) };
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
  fixture.webhookInfo.mockResolvedValue({ success: false, error: 'Forbidden' });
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
  fixture.rotate.mockResolvedValue({ success: false, error: 'Forbidden' });
  render(<TacticalRmmIntegrationSettings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Rotate webhook secret' }));
  fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
  await waitFor(() => expect(fixture.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Webhook rotation failed' })));
});
