// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom';

const mocks = vi.hoisted(() => ({ config: vi.fn(), services: vi.fn(), error: vi.fn() }));
vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  getContractLinePresets: async () => [{ preset_id: 'quarterly', preset_name: 'Quarterly support', contract_line_type: 'Fixed', billing_frequency: 'quarterly', cadence_owner: 'client' }],
  getContractLinePresetServiceCounts: async () => ({ quarterly: 1 }),
  getContractLinePresetServices: mocks.services,
  getContractLinePresetFixedConfig: mocks.config,
}));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({ getServices: async () => ({ services: [] }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options: any) => options?.defaultValue?.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => options[key]) ?? _key }),
}));
vi.mock('@alga-psa/ui/lib', () => ({ useCurrencyFormat: () => ({ money: (cents: number) => (cents / 100).toFixed(2) }) }));
vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ options, disabled, onChange }: any) => <div>{options.map((option: any) =>
    <button key={option.value} disabled={disabled} onClick={() => onChange(option.value)}>{option.label}</button>)}</div>,
}));
import { useContractLinePresetSelection } from '../src/components/billing-dashboard/contracts/useContractLinePresetSelection';
import { DivergentPresetFrequencyChoice, divergentPresetFrequencyBlocker } from '../src/components/billing-dashboard/contracts/DivergentPresetFrequencyChoice';

describe('preset financial choice before writes', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.services.mockResolvedValue([]); });
  afterEach(cleanup);

  it('loads the amount on checkbox selection without expansion and blocks approval until it arrives', async () => {
    let resolveConfig!: (value: unknown) => void;
    mocks.config.mockReturnValue(new Promise(resolve => { resolveConfig = resolve; }));
    const { result } = renderHook(() => useContractLinePresetSelection({ onActionError: mocks.error }));
    await act(() => result.current.loadPresets());
    act(() => result.current.toggleSelect('quarterly'));
    await waitFor(() => expect(mocks.config).toHaveBeenCalledWith('quarterly'));
    expect(result.current.expandedPresets).toEqual({});
    const choice = render(<DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />);
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).not.toBeNull();
    // Even an earlier resolution cannot bypass a still-missing amount.
    act(() => result.current.setDivergentResolution('quarterly', 'client-period'));
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).not.toBeNull();
    await act(async () => resolveConfig({ base_rate: 90000 }));
    choice.rerender(<DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />);
    expect(screen.getByText('Bill 900.00 quarterly on the contract’s own schedule')).toBeEnabled();
    fireEvent.click(screen.getByText('Bill 900.00 every monthly (client schedule)'));
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).toBeNull();
    expect(result.current.buildPresetOverrides('quarterly')).toMatchObject({ divergent_frequency_resolution: 'client-period' });
  });

  it('keeps submission blocked after a failed amount load and allows selection to retry', async () => {
    mocks.config.mockRejectedValueOnce(new Error('Rate load failed')).mockResolvedValue({ base_rate: 90000 });
    const { result } = renderHook(() => useContractLinePresetSelection({ onActionError: mocks.error, onDetailsError: mocks.error }));
    await act(() => result.current.loadPresets());
    act(() => result.current.toggleSelect('quarterly'));
    await waitFor(() => expect(mocks.error).toHaveBeenCalled());
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).not.toBeNull();
    act(() => result.current.toggleSelect('quarterly'));
    act(() => result.current.toggleSelect('quarterly'));
    await waitFor(() => expect(result.current.presetDetailsLoaded.quarterly).toBe(true));
    expect(mocks.config).toHaveBeenCalledTimes(2);
  });
});
