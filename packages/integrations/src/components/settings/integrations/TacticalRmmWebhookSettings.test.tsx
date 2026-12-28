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
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/context', () => ({
  useClientPickerSearch: () => ({}),
  useQuickAddClient: () => ({ renderQuickAddContact: () => null }),
}));
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: fixture.toast }) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, onConfirm }: { isOpen: boolean; onConfirm: () => void }) =>
    isOpen ? <button onClick={onConfirm}>Confirm fixture action</button> : null,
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
  await waitFor(() => expect(fixture.webhookInfo).toHaveBeenCalled());
  expect(screen.getByText('Webhook information requires permission to manage the Tactical integration.')).toBeTruthy();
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
  fireEvent.click(screen.getByRole('button', { name: 'Confirm fixture action' }));
  await screen.findByDisplayValue('fixture-new');
  expect(container.querySelector('#tacticalrmm-webhook-secret')?.getAttribute('type')).toBe('password');
});
