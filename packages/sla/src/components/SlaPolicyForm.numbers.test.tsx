/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  policy: vi.fn(), update: vi.fn(), targets: vi.fn(async () => []), thresholds: vi.fn(async () => []),
}));
vi.mock('../actions', () => ({
  createSlaPolicy: vi.fn(),
  updateSlaPolicy: actions.update,
  getSlaPolicyById: actions.policy,
  upsertSlaPolicyTargets: actions.targets,
  upsertSlaNotificationThresholds: actions.thresholds,
  getBusinessHoursSchedules: vi.fn(async () => []),
  getSlaPolicyUsage: vi.fn(async () => ({ boards: [], clients: [] })),
  updateSlaPolicyBoardAssignments: vi.fn(async () => undefined),
  updateSlaPolicyClientAssignments: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/reference-data/actions', () => ({
  getAllPriorities: vi.fn(async () => [{ priority_id: 'p1', priority_name: 'High' }]),
}));
const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t }),
}));
vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({ AsyncClientPicker: () => null }));
vi.mock('@radix-ui/react-accordion', () => {
  const Part = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Root: Part, Item: Part, Header: Part, Trigger: Part, Content: Part };
});

import { SlaPolicyForm } from './SlaPolicyForm';

afterEach(cleanup);

it('emptied SLA numbers stay empty while typing; times save no target, percentages save 0', async () => {
  const boards: [] = [];
  actions.policy.mockResolvedValue({
    sla_policy_id: 'sla-1',
    policy_name: 'Gold',
    is_default: false,
    targets: [{ priority_id: 'p1', response_time_minutes: 37, resolution_time_minutes: 211, escalation_1_percent: 70 }],
    notification_thresholds: [{
      threshold_id: 't1', threshold_percent: 50, notification_type: 'warning', channels: ['in_app'],
    }],
  });
  actions.update.mockResolvedValue({ sla_policy_id: 'sla-1' });
  render(<SlaPolicyForm policyId="sla-1" boards={boards} />);
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  await waitFor(() => expect(field('sla-target-response-custom-p1')?.value).toBe('37'));

  for (const id of ['sla-target-response-custom-p1', 'sla-target-escalation-1-p1']) {
    fireEvent.change(field(id), { target: { value: '' } });
    expect(field(id).value).toBe('');
    fireEvent.blur(field(id));
  }
  expect(field('sla-target-response-custom-p1').value).toBe('');
  expect(field('sla-target-escalation-1-p1').value).toBe('0');
  fireEvent.change(field('sla-target-resolution-custom-p1'), { target: { value: '' } });
  fireEvent.change(field('sla-target-resolution-custom-p1'), { target: { value: '95' } });
  fireEvent.click(field('sla-policy-save'));

  await waitFor(() => expect(actions.targets).toHaveBeenCalledWith('sla-1', [expect.objectContaining({
    response_time_minutes: undefined, resolution_time_minutes: 95, escalation_1_percent: 0,
  })]));
});
