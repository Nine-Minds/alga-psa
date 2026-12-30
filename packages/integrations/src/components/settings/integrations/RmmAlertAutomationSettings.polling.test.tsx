/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({ update: vi.fn(async () => ({ success: true })) }));
vi.mock('../../../actions/integrations/rmmAlertRuleActions', () => ({
  listRmmAlertRules: vi.fn(async () => ({ success: true, data: [] })),
  listRmmMaintenanceWindows: vi.fn(async () => ({ success: true, data: [] })),
  getRmmAlertRuleFormOptions: vi.fn(async () => ({ success: true, data: null })),
  getRmmAlertPollingSettings: vi.fn(async () => ({ success: true, data: { enabled: true, intervalMinutes: 15, lastPolledAt: null } })),
  updateRmmAlertPollingSettings: actions.update,
  createRmmAlertRule: vi.fn(),
  updateRmmAlertRule: vi.fn(),
  deleteRmmAlertRule: vi.fn(),
  reorderRmmAlertRules: vi.fn(),
  createRmmMaintenanceWindow: vi.fn(),
  updateRmmMaintenanceWindow: vi.fn(),
  deleteRmmMaintenanceWindow: vi.fn(),
}));
const t = (key: string) => key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t }),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('./RmmAlertPredicateEditor', () => ({ default: () => null }));

import RmmAlertAutomationSettings from './RmmAlertAutomationSettings';

afterEach(cleanup);

it('an emptied polling interval stays empty and cannot be saved until a number is typed', async () => {
  render(<RmmAlertAutomationSettings integrationId="int-1" provider="ninjaone" />);
  const interval = await screen.findByDisplayValue('15');
  const save = screen.getByRole('button', { name: 'integrations.rmm.alertAutomation.actions.savePolling' });

  fireEvent.change(interval, { target: { value: '' } });
  fireEvent.blur(interval);
  expect(interval).toHaveValue('');
  expect(save).toBeDisabled();

  fireEvent.change(interval, { target: { value: '20' } });
  fireEvent.click(save);
  await waitFor(() => expect(actions.update).toHaveBeenCalledWith(
    { integrationId: 'int-1', enabled: true, intervalMinutes: 20 },
  ));
});
