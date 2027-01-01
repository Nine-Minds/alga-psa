/**
 * @vitest-environment jsdom
 *
 * The quick-add preset picker must state the minimum and rounding an hourly
 * preset will create a line with: selecting a preset whose stored terms are
 * null applied the 15/15 default invisibly, and the editor for those terms was
 * nested inside the service list, so a preset with no services hid them
 * entirely.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    symbol: () => '$',
    fractionDigits: () => 2,
    money: (minor: number) => `$${(minor / 100).toFixed(2)}`,
  }),
}));

const stableTranslation = {
  t: (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_m, k) => String(options?.[k] ?? '')),
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useOptionalI18n: () => undefined, useTranslation: () => stableTranslation }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: () => '',
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useContractLineTypeOptions: () => [],
  useFormatBillingFrequency: () => (v: string) => v,
  useFormatContractLineType: () => (v: string) => v,
}));

const presets = [
  {
    preset_id: 'p-default',
    preset_name: 'Default terms',
    contract_line_type: 'Hourly',
    billing_frequency: 'monthly',
    minimum_billable_time: null,
    round_up_to_nearest: null,
  },
  {
    preset_id: 'p-custom',
    preset_name: 'Custom terms',
    contract_line_type: 'Hourly',
    billing_frequency: 'monthly',
    minimum_billable_time: 30,
    round_up_to_nearest: 10,
  },
  {
    preset_id: 'p-zero',
    preset_name: 'Zero terms',
    contract_line_type: 'Hourly',
    billing_frequency: 'monthly',
    minimum_billable_time: 0,
    round_up_to_nearest: 0,
  },
];

vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  getContractLinePresets: vi.fn(async () => presets),
  getContractLinePresetServiceCounts: vi.fn(async () => ({})),
  // The presets under test carry no services: the time terms belong to the line.
  getContractLinePresetServices: vi.fn(async () => []),
  getContractLinePresetFixedConfig: vi.fn(async () => null),
}));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: vi.fn(async () => ({ services: [] })),
}));

import { DEFAULT_HOURLY_MINUTES } from '../../../constants/billing';
import { ContractLinePresetPicker } from './ContractLinePresetPicker';
import { useContractLinePresetSelection } from './useContractLinePresetSelection';

const noop = () => {};

// The live selection, so a test can assert the overrides a preset would be
// copied with — not only what the row says.
let latestSelection: ReturnType<typeof useContractLinePresetSelection> | null = null;

const Harness: React.FC = () => {
  // Stable callbacks: a fresh one per render would re-create loadPresets and
  // reload the list forever.
  const selection = useContractLinePresetSelection({ onActionError: noop });
  latestSelection = selection;
  const { loadPresets } = selection;

  React.useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  return (
    <ContractLinePresetPicker
      selection={selection}
      labels={{ searchPlaceholder: 's', noneAvailable: 'n', noMatches: 'm' }}
      typeFilterId="t"
      resetFiltersId="r"
      currencyCode="USD"
    />
  );
};

const terms = (presetId: string) =>
  document.querySelector(`#preset-hourly-terms-${presetId}`)?.textContent ?? '';

const overridesFor = (presetId: string) => latestSelection!.buildPresetOverrides(presetId);

const mountPicker = async () => {
  const rendered = render(<Harness />);
  await screen.findByText('Default terms');
  return rendered;
};

describe('ContractLinePresetPicker hourly terms', () => {
  afterEach(() => cleanup());

  it('states the default terms a preset with no stored values will create', async () => {
    await mountPicker();

    expect(terms('p-default')).toContain(`Min ${DEFAULT_HOURLY_MINUTES} min`);
    expect(terms('p-default')).toContain(`Rounds to ${DEFAULT_HOURLY_MINUTES} min`);
  });

  it('states stored terms and renders an explicit 0 as none', async () => {
    await mountPicker();

    expect(terms('p-custom')).toContain('Min 30 min');
    expect(terms('p-custom')).toContain('Rounds to 10 min');
    expect(terms('p-zero')).toContain('No minimum');
    expect(terms('p-zero')).toContain('No rounding');
  });

  it('shows the time billing editor for a preset with no services', async () => {
    const { container } = await mountPicker();

    fireEvent.click(screen.getByText('Default terms'));

    await waitFor(() => {
      expect(container.querySelector('#min-billable-p-default')).not.toBeNull();
    });
    expect((container.querySelector('#min-billable-p-default') as HTMLInputElement).value)
      .toBe(String(DEFAULT_HOURLY_MINUTES));
    expect((container.querySelector('#round-up-p-default') as HTMLInputElement).value)
      .toBe(String(DEFAULT_HOURLY_MINUTES));
    // The preset has no services, which must not hide the line-level terms.
    expect(container.textContent).toContain('No services configured for this preset');
  });

  it('seeds the editor from the stored terms and follows a typed override', async () => {
    const { container } = await mountPicker();

    fireEvent.click(screen.getByText('Custom terms'));

    await waitFor(() => {
      expect(container.querySelector('#min-billable-p-custom')).not.toBeNull();
    });
    const minimum = container.querySelector('#min-billable-p-custom') as HTMLInputElement;
    expect(minimum.value).toBe('30');

    fireEvent.change(minimum, { target: { value: '45' } });

    await waitFor(() => {
      expect(terms('p-custom')).toContain('Min 45 min');
    });
    expect(terms('p-custom')).toContain('Rounds to 10 min');

    fireEvent.change(minimum, { target: { value: '0' } });

    await waitFor(() => {
      expect(terms('p-custom')).toContain('No minimum');
    });
  });

  it('carries a typed override into the terms the preset is copied with', async () => {
    const { container } = render(<Harness />);
    await screen.findByText('Custom terms');

    fireEvent.click(screen.getByText('Custom terms'));
    await waitFor(() => {
      expect(container.querySelector('#min-billable-p-custom')).not.toBeNull();
    });

    // No blur: a preset saved straight after typing must still be copied with
    // what the row shows.
    fireEvent.change(container.querySelector('#min-billable-p-custom') as HTMLInputElement, {
      target: { value: '45' },
    });

    await waitFor(() => {
      expect(terms('p-custom')).toContain('Min 45 min');
    });
    // Unedited terms stay on the preset; the copy service merges only overrides.
    expect(overridesFor('p-custom')).toEqual({ minimum_billable_time: 45 });
    expect(terms('p-custom')).toContain('Rounds to 10 min');
  });
});
