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

  it.each([
    ['another client with the same cycle', 'client-b', 'monthly'],
    ['another client with a different cycle', 'client-b', 'annually'],
    ['the same client with a changed cycle', 'client-a', 'annually'],
    ['a matching-cycle destination', 'client-b', 'quarterly'],
  ])('invalidates approval for %s before building a save payload', async (_label, clientId, cycle) => {
    mocks.config.mockResolvedValue({ base_rate: 90000 });
    const { result, rerender } = renderHook(
      ({ clientId, cycle }) => useContractLinePresetSelection({
        onActionError: mocks.error,
        frequencyApprovalContext: JSON.stringify([clientId, cycle]),
      }),
      { initialProps: { clientId: 'client-a', cycle: 'monthly' } },
    );
    await act(() => result.current.loadPresets());
    act(() => result.current.toggleSelect('quarterly'));
    await waitFor(() => expect(result.current.presetDetailsLoaded.quarterly).toBe(true));
    act(() => result.current.setDivergentResolution('quarterly', 'contract-cadence'));
    rerender({ clientId: 'client-a', cycle: 'monthly' });
    expect(result.current.buildPresetOverrides('quarterly')).toMatchObject({ divergent_frequency_resolution: 'contract-cadence' });
    rerender({ clientId, cycle });
    expect(result.current.divergentResolutions).toEqual({});
    expect(result.current.buildPresetOverrides('quarterly')?.divergent_frequency_resolution).toBeUndefined();
    if (cycle !== 'quarterly') expect(divergentPresetFrequencyBlocker(result.current, cycle)).not.toBeNull();
    // Returning to the original destination must not revive the old consent.
    rerender({ clientId: 'client-a', cycle: 'monthly' });
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).not.toBeNull();
    act(() => result.current.setDivergentResolution('quarterly', 'client-period'));
    expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).toBeNull();
  });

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
    expect(screen.getByText('Bill bundle 900.00 quarterly on the contract’s own schedule')).toBeEnabled();
    fireEvent.click(screen.getByText('Bill bundle 900.00 every monthly (client schedule)'));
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

  it.each(['contract-cadence', 'client-period'] as const)(
    'allows a loaded unit-only preset with no bundle rate to choose %s', async (resolution) => {
      mocks.config.mockResolvedValue({ base_rate: null });
      mocks.services.mockResolvedValue([
        { service_id: 'seats', pricing_basis: 'unit', quantity: 2, custom_rate: 10000 },
      ]);
      const { result } = renderHook(() => useContractLinePresetSelection({ onActionError: mocks.error }));
      await act(() => result.current.loadPresets());
      act(() => result.current.toggleSelect('quarterly'));
      await waitFor(() => expect(result.current.presetDetailsLoaded.quarterly).toBe(true));
      render(<DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />);
      expect(screen.queryByRole('status')).toBeNull();
      for (const button of screen.getAllByRole('button')) expect(button).toBeEnabled();
      expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).not.toBeNull();
      fireEvent.click(screen.getByText(resolution === 'contract-cadence'
        ? 'Bill quarterly on the contract’s own schedule'
        : 'Bill every monthly (client schedule)'));
      expect(divergentPresetFrequencyBlocker(result.current, 'monthly')).toBeNull();
      expect(result.current.buildPresetOverrides('quarterly')).toEqual({ divergent_frequency_resolution: resolution });
    },
  );

  it('identifies the bundle portion and additional unit charges instead of promising a 900.00 total', async () => {
    mocks.config.mockResolvedValue({ base_rate: 90000 });
    mocks.services.mockResolvedValue([
      { service_id: 'support', pricing_basis: 'bundle', quantity: 1 },
      { service_id: 'seats', pricing_basis: 'unit', quantity: 2, custom_rate: 10000 },
    ]);
    const { result } = renderHook(() => useContractLinePresetSelection({ onActionError: mocks.error }));
    await act(() => result.current.loadPresets());
    act(() => result.current.toggleSelect('quarterly'));
    await waitFor(() => expect(result.current.presetDetailsLoaded.quarterly).toBe(true));
    render(<DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />);
    expect(screen.getByText('Bill bundle 900.00 every monthly (client schedule)')).toBeEnabled();
    expect(screen.getByText('Bundle rates exclude unit-priced services. Those services are charged separately on the selected schedule.')).toBeInTheDocument();
    expect(screen.queryByText('Bill 900.00 every monthly (client schedule)')).toBeNull();
  });

  it('does not show a stale bundle rate that the unit-only copy discards', async () => {
    mocks.config.mockResolvedValue({ base_rate: 90000 });
    mocks.services.mockResolvedValue([
      { service_id: 'seats', pricing_basis: 'unit', quantity: 2, custom_rate: 10000 },
    ]);
    const { result } = renderHook(() => useContractLinePresetSelection({ onActionError: mocks.error }));
    await act(() => result.current.loadPresets());
    act(() => result.current.toggleSelect('quarterly'));
    await waitFor(() => expect(result.current.presetDetailsLoaded.quarterly).toBe(true));
    render(<DivergentPresetFrequencyChoice presetSelection={result.current} clientBillingCycle="monthly" />);
    expect(screen.queryByText(/900\.00/)).toBeNull();
    expect(screen.getByText('Bill every monthly (client schedule)')).toBeEnabled();
  });
});
