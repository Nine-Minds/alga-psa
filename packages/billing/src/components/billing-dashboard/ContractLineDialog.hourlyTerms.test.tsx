/**
 * @vitest-environment jsdom
 *
 * The Add/Edit Contract Line Preset dialog left the hourly minimum and rounding
 * inputs blank behind a "15" placeholder and wrote null, so a preset saved from
 * here silently created lines with the 15/15 default — and opening an existing
 * hourly preset blanked its stored terms. Both fields must carry a visible value.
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
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: () => '',
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({ SwitchWithLabel: () => null }));
vi.mock('@alga-psa/ui/components/UnitOfMeasureInput', () => ({ UnitOfMeasureInput: () => null }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant-1' }));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [],
}));
vi.mock('@alga-psa/billing/actions/unitOfMeasureActions', () => ({
  listTenantUnitsOfMeasure: vi.fn(async () => []),
  registerTenantUnitOfMeasure: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServiceById: vi.fn(async () => ({ service_id: 's1', service_name: 'Support', item_kind: 'service' })),
}));

const presetServices = [{ service_id: 's1', custom_rate: 12000 }];
vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  createContractLinePreset: vi.fn(),
  updateContractLinePreset: vi.fn(),
  updateContractLinePresetFixedConfig: vi.fn(),
  getContractLinePresetFixedConfig: vi.fn(async () => null),
  updateContractLinePresetServices: vi.fn(),
  getContractLinePresetServices: vi.fn(async () => presetServices),
}));
vi.mock('./contracts/ServiceCatalogPicker', () => ({ ServiceCatalogPicker: () => null }));
vi.mock('./contracts/BucketOverlayFields', () => ({ BucketOverlayFields: () => null }));
vi.mock('./service-configurations/FixedServiceConfigPanel', () => ({ FixedServiceConfigPanel: () => null }));

import { DEFAULT_HOURLY_MINUTES } from '../../constants/billing';
import { ContractLineDialog } from './ContractLineDialog';

const inputValue = (container: HTMLElement, id: string) =>
  (container.querySelector(`#${id}`) as HTMLInputElement | null)?.value;

describe('ContractLineDialog hourly terms', () => {
  afterEach(() => cleanup());

  it('prefills a new hourly preset with the shared default', async () => {
    const { container } = render(
      <ContractLineDialog
        onPlanAdded={vi.fn()}
        allServiceTypes={[]}
        triggerButton={<button type="button">Add contract line preset</button>}
      />,
    );

    fireEvent.click(screen.getByText('Add contract line preset'));
    fireEvent.click(screen.getByText('Hourly'));
    fireEvent.click(screen.getByText('Add hourly service'));

    await waitFor(() => {
      expect(container.querySelector('#minimum-billable-time')).not.toBeNull();
    });
    expect(inputValue(container, 'minimum-billable-time')).toBe(String(DEFAULT_HOURLY_MINUTES));
    expect(inputValue(container, 'round-up-to-nearest')).toBe(String(DEFAULT_HOURLY_MINUTES));
  });

  it('leaves an emptied field empty, with a grey 0', async () => {
    const { container } = render(
      <ContractLineDialog
        onPlanAdded={vi.fn()}
        allServiceTypes={[]}
        triggerButton={<button type="button">Add contract line preset</button>}
      />,
    );

    fireEvent.click(screen.getByText('Add contract line preset'));
    fireEvent.click(screen.getByText('Hourly'));
    fireEvent.click(screen.getByText('Add hourly service'));

    await waitFor(() => {
      expect(container.querySelector('#minimum-billable-time')).not.toBeNull();
    });
    fireEvent.change(container.querySelector('#minimum-billable-time') as HTMLInputElement, {
      target: { value: '' },
    });

    await waitFor(() => {
      expect(inputValue(container, 'minimum-billable-time')).toBe('');
      expect((container.querySelector('#minimum-billable-time') as HTMLInputElement).placeholder).toBe('0');
    });
  });

  it('keeps whole minutes when a decimal is typed', async () => {
    const { container } = render(
      <ContractLineDialog
        onPlanAdded={vi.fn()}
        allServiceTypes={[]}
        triggerButton={<button type="button">Add contract line preset</button>}
      />,
    );

    fireEvent.click(screen.getByText('Add contract line preset'));
    fireEvent.click(screen.getByText('Hourly'));
    fireEvent.click(screen.getByText('Add hourly service'));

    await waitFor(() => {
      expect(container.querySelector('#minimum-billable-time')).not.toBeNull();
    });
    // The columns are integers; 7.5 minutes would be refused by the database.
    fireEvent.change(container.querySelector('#minimum-billable-time') as HTMLInputElement, {
      target: { value: '7.5' },
    });
    fireEvent.blur(container.querySelector('#minimum-billable-time') as HTMLInputElement);

    await waitFor(() => {
      expect(inputValue(container, 'minimum-billable-time')).toBe('7');
    });
  });

  it('opens an existing hourly preset on its stored terms', async () => {
    const { container } = render(
      <ContractLineDialog
        onPlanAdded={vi.fn()}
        allServiceTypes={[]}
        editingPlan={{
          preset_id: 'p1',
          preset_name: 'T&M',
          contract_line_type: 'Hourly',
          billing_frequency: 'monthly',
          minimum_billable_time: 30,
          round_up_to_nearest: 10,
        } as any}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('#minimum-billable-time')).not.toBeNull();
    });
    expect(inputValue(container, 'minimum-billable-time')).toBe('30');
    expect(inputValue(container, 'round-up-to-nearest')).toBe('10');
  });
});
