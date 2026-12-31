/**
 * @vitest-environment jsdom
 *
 * "Create custom contract line" opened its hourly minimum and rounding blank
 * behind a "15" placeholder and sent `?? 15`, so a typed 0 was saved as 15 —
 * the line billed a 15-minute minimum the operator had explicitly removed.
 * The fields now show the shared default and keep an explicit 0.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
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
  Dialog: ({ isOpen, children, footer }: any) =>
    isOpen ? (
      <div>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({ SwitchWithLabel: () => null }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant-1' }));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [],
}));
vi.mock('../../../hooks/useClientBillingSchedule', () => ({
  useClientBillingSchedule: () => ({ isLoading: false, schedule: { billingCycle: 'monthly', anchor: {} }, newLineSchedule: { billingCycle: 'monthly', anchor: {} } }),
}));
vi.mock('./BucketOverlayFields', () => ({ BucketOverlayFields: () => null }));
vi.mock('../service-configurations/UsageServiceConfigPanel', () => ({ UsageServiceConfigPanel: () => null }));
vi.mock('../service-configurations/FixedServiceConfigPanel', () => ({ FixedServiceConfigPanel: () => null }));
vi.mock('./ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: ({ onSelect }: any) => (
    <button
      type="button"
      id="pick-service"
      onClick={() => onSelect({ service_id: 's1', service_name: 'Support', default_rate: 12000 })}
    >
      pick
    </button>
  ),
}));

const createCustomContractLine = vi.fn(
  async (_contractId: string, _input: Record<string, unknown>) => ({ contract_line_id: 'cl-1' }),
);
vi.mock('@alga-psa/billing/actions/contractLinePresetActions', () => ({
  createCustomContractLine: (contractId: string, input: Record<string, unknown>) =>
    createCustomContractLine(contractId, input),
}));

import { DEFAULT_HOURLY_MINUTES } from '../../../constants/billing';
import { CreateCustomContractLineDialog } from './CreateCustomContractLineDialog';

const field = (container: HTMLElement, id: string) =>
  container.querySelector(`#${id}`) as HTMLInputElement;

async function openHourly() {
  const rendered = render(
    <CreateCustomContractLineDialog
      isOpen
      onClose={vi.fn()}
      contractId="contract-1"
      currencyCode="USD"
      onCreated={vi.fn(async () => undefined)}
    />,
  );
  fireEvent.click(rendered.container.querySelector('#custom-line-model-Hourly') as HTMLElement);
  fireEvent.click(rendered.container.querySelector('#add-hourly-service-button') as HTMLElement);
  await waitFor(() => {
    expect(rendered.container.querySelector('#minimum-billable-time')).not.toBeNull();
  });
  return rendered;
}

describe('CreateCustomContractLineDialog hourly terms', () => {
  afterEach(() => {
    cleanup();
    createCustomContractLine.mockClear();
  });

  it('prefills both fields with the shared default', async () => {
    const { container } = await openHourly();

    expect(field(container, 'minimum-billable-time').value).toBe(String(DEFAULT_HOURLY_MINUTES));
    expect(field(container, 'round-up-to-nearest').value).toBe(String(DEFAULT_HOURLY_MINUTES));
  });

  it('leaves an emptied field empty, with a grey 0', async () => {
    const { container } = await openHourly();

    fireEvent.change(field(container, 'round-up-to-nearest'), { target: { value: '' } });

    await waitFor(() => {
      expect(field(container, 'round-up-to-nearest').value).toBe('');
      expect(field(container, 'round-up-to-nearest').placeholder).toBe('0');
    });
  });

  it('creates the line with a typed 0, not the default', async () => {
    const { container } = await openHourly();

    fireEvent.change(field(container, 'name'), { target: { value: 'Time and materials' } });
    fireEvent.click(container.querySelector('#pick-service') as HTMLElement);
    fireEvent.change(field(container, 'minimum-billable-time'), { target: { value: '0' } });
    fireEvent.change(field(container, 'round-up-to-nearest'), { target: { value: '0' } });
    fireEvent.click(container.querySelector('#custom-contract-line-submit') as HTMLElement);

    await waitFor(() => {
      expect(createCustomContractLine).toHaveBeenCalled();
    });
    expect(createCustomContractLine.mock.calls[0][1]).toMatchObject({
      contract_line_type: 'Hourly',
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
    });
  });
});
