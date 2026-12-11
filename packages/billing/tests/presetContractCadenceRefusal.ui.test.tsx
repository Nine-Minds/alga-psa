// @vitest-environment jsdom
//
// A refused preset must not take committed siblings with it.
//
// Add from Presets copies every selected preset in its own transaction. The
// preflight used to look only at client-cadence presets, so a preset stored
// `cadence_owner='contract'` with a weekly frequency — which no schedule here
// can materialize, and which the server copy refuses — was discovered only
// after the valid preset beside it had been committed. Selecting the two then
// reported a failure over a line that had in fact been added, and retrying
// added it twice.
import React from 'react';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom';

const PRESETS = [
  { preset_id: 'weekly-own', preset_name: 'Weekly retainer', contract_line_type: 'Fixed', billing_frequency: 'weekly', cadence_owner: 'contract' },
  { preset_id: 'monthly-own', preset_name: 'Monthly retainer', contract_line_type: 'Fixed', billing_frequency: 'quarterly', cadence_owner: 'contract' },
  { preset_id: 'plain', preset_name: 'Plain support', contract_line_type: 'Fixed', billing_frequency: 'monthly', cadence_owner: 'client' },
];

const mocks = vi.hoisted(() => ({ config: vi.fn(), services: vi.fn(), error: vi.fn() }));
vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  getContractLinePresets: async () => PRESETS,
  getContractLinePresetServiceCounts: async () => ({ 'weekly-own': 1, 'monthly-own': 1, plain: 1 }),
  getContractLinePresetServices: mocks.services,
  getContractLinePresetFixedConfig: mocks.config,
}));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({ getServices: async () => ({ services: [] }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options: any) => options?.defaultValue?.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => options[key]) ?? _key }),
}));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: (cents: number) => (cents / 100).toFixed(2) }) }));
vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ options, onChange }: any) => <div>{options.map((option: any) =>
    <button key={option.value} onClick={() => onChange(option.value)}>{option.label}</button>)}</div>,
}));
import { useContractLinePresetSelection } from '../src/components/billing-dashboard/contracts/useContractLinePresetSelection';
import {
  DivergentPresetFrequencyChoice,
  divergentPresetFrequencyBlocker,
} from '../src/components/billing-dashboard/contracts/DivergentPresetFrequencyChoice';

const selectPresets = async (ids: string[]) => {
  const { result } = renderHook(() => useContractLinePresetSelection({ onActionError: mocks.error }));
  await act(() => result.current.loadPresets());
  for (const id of ids) act(() => result.current.toggleSelect(id));
  await waitFor(() => ids.forEach((id) => expect(result.current.presetDetailsLoaded[id]).toBe(true)));
  return result;
};

describe('contract-cadence presets the schedule cannot bill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.services.mockResolvedValue([]);
    mocks.config.mockResolvedValue({ base_rate: 90000 });
  });
  afterEach(cleanup);

  it('blocks the batch before the first copy, naming the preset', async () => {
    const result = await selectPresets(['plain', 'weekly-own']);
    const blocker = divergentPresetFrequencyBlocker(result.current, 'monthly');
    expect(blocker).toMatchObject({
      presetName: 'Weekly retainer',
      intent: { status: 'unsupported', authoredFrequency: 'weekly', clientCycle: 'monthly' },
    });
  });

  it('refuses it even when it matches the client cycle, which no comparison would catch', async () => {
    const result = await selectPresets(['weekly-own']);
    expect(divergentPresetFrequencyBlocker(result.current, 'weekly')).toMatchObject({
      intent: { status: 'unsupported', authoredFrequency: 'weekly', clientCycle: 'weekly' },
    });
  });

  it('shows the refusal, with no choice to make, and offers no resolution to send', async () => {
    const result = await selectPresets(['weekly-own']);
    render(<DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />);
    expect(screen.getByText(/Weekly retainer/)).toBeInTheDocument();
    expect(screen.getByText(/weekly frequency cannot be billed here/)).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(result.current.buildPresetOverrides('weekly-own')?.divergent_frequency_resolution).toBeUndefined();
  });

  it('leaves a supported contract-cadence preset alone: no prompt, nothing to approve', async () => {
    const result = await selectPresets(['monthly-own', 'plain']);
    expect(result.current.divergentPresetIntents('monthly')).toEqual([]);
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).toBeNull();
    const { container } = render(
      <DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
