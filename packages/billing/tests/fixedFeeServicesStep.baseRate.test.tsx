// @vitest-environment jsdom

import React, { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const picker = vi.hoisted(() => ({ nextItem: null as any }));

vi.mock('../src/components/billing-dashboard/contracts/ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: ({ id, onSelect }: { id?: string; onSelect: (item: any) => void }) => (
    <button type="button" id={id} onClick={() => onSelect(picker.nextItem)}>
      picker
    </button>
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/BillingFrequencyOverrideSelect', () => ({
  BillingFrequencyOverrideSelect: () => null,
}));

vi.mock('../src/components/billing-dashboard/contracts/BucketOverlayFields', () => ({
  BucketOverlayFields: () => null,
}));

vi.mock('../src/components/billing-dashboard/contracts/recurringAuthoringPreview', () => ({
  getRecurringAuthoringPreview: () => ({
    cadenceOwnerLabel: '',
    cadenceOwnerSummary: '',
    billingTimingLabel: '',
    billingTimingSummary: '',
    firstInvoiceSummary: '',
    partialPeriodSummary: '',
    materializedPeriodsHeading: '',
    materializedPeriodsSummary: '',
    materializedPeriods: [],
  }),
}));

vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({
  SwitchWithLabel: () => null,
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useFormatBillingFrequency: () => (value: string) => value,
}));

vi.mock('@alga-psa/core', () => ({
  getCurrencySymbol: () => '$',
}));

// The merged step formats currency through the shared hook; stub it so the
// suite does not depend on the core currency-formatting module.
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (cents: number) => `$${((cents ?? 0) / 100).toFixed(2)}`,
    symbol: () => '$',
  }),
}));

const translate = (key: string, options?: Record<string, unknown>) => {
  let value = String(options?.defaultValue ?? key);
  for (const [name, replacement] of Object.entries(options ?? {})) {
    value = value.replace(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate }),
  // The merged step uses the shared currency formatter, which reads the
  // optional i18n locale; provide it alongside the translation hook.
  useOptionalI18n: () => ({ locale: 'en' }),
}));

import { FixedFeeServicesStep } from '../src/components/billing-dashboard/contracts/wizard-steps/FixedFeeServicesStep';

const baseData = (): any => ({
  client_id: 'client-1',
  contract_name: 'Managed',
  start_date: '2026-01-01',
  billing_frequency: 'monthly',
  currency_code: 'USD',
  fixed_lines: [{ line_key: 'line-1', enable_proration: true, base_rate: null, services: [] }],
  enable_proration: true,
  cadence_owner: 'client',
  billing_timing: 'arrears',
});

function Harness({ initial = baseData() }: { initial?: any }) {
  const [data, setData] = useState(initial);
  return (
    <FixedFeeServicesStep
      data={data}
      updateData={(patch) => setData((prev) => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))}
    />
  );
}

const addServiceRow = () => fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
const baseRateInput = () => document.getElementById('fixed-line-0-base-rate') as HTMLInputElement;
const quantityInput = (index: number) =>
  document.getElementById(`fixed-line-0-quantity-${index}`) as HTMLInputElement;

describe('FixedFeeServicesStep base rate suggestion', () => {
  beforeEach(() => {
    picker.nextItem = null;
  });

  it('T005: seeds the recurring base rate with the quantity-weighted resolved-rate sum and refreshes it', async () => {
    render(<Harness />);

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Endpoint',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 5000,
      currency_rate: 10000,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-0')!);
    await waitFor(() => expect(baseRateInput().value).toBe('100.00'));

    fireEvent.change(quantityInput(0), { target: { value: '2' } });
    await waitFor(() => expect(baseRateInput().value).toBe('200.00'));

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-2',
      service_name: 'Backup',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 7000,
      currency_rate: undefined,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-1')!);
    await waitFor(() => expect(baseRateInput().value).toBe('270.00'));

    fireEvent.change(quantityInput(1), { target: { value: '3' } });
    await waitFor(() => expect(baseRateInput().value).toBe('410.00'));
  });

  it('T005: recomputes when a selected service is removed', async () => {
    render(<Harness />);

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Endpoint',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 9000,
      currency_rate: undefined,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-0')!);
    await waitFor(() => expect(baseRateInput().value).toBe('90.00'));

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-2',
      service_name: 'Backup',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 4000,
      currency_rate: undefined,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-1')!);
    await waitFor(() => expect(baseRateInput().value).toBe('130.00'));

    fireEvent.click(document.getElementById('fixed-line-0-remove-service-1')!);
    await waitFor(() => expect(baseRateInput().value).toBe('90.00'));
  });

  it('T006: preserves a manually edited base rate across later quantity changes', async () => {
    render(<Harness />);

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Endpoint',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 10000,
      currency_rate: undefined,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-0')!);
    await waitFor(() => expect(baseRateInput().value).toBe('100.00'));

    fireEvent.change(baseRateInput(), { target: { value: '999.00' } });
    fireEvent.change(quantityInput(0), { target: { value: '5' } });

    await waitFor(() => expect(baseRateInput().value).toBe('999.00'));
  });

  it('T006: treats a resumed populated base rate as authoritative from mount', async () => {
    const initial = baseData();
    initial.fixed_lines[0].base_rate = 55000;
    render(<Harness initial={initial} />);

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Endpoint',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 10000,
      currency_rate: undefined,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-0')!);

    await waitFor(() => expect(baseRateInput().value).toBe('550.00'));
  });

  it('T006: leaves the base rate empty when no selected service resolves a positive rate', async () => {
    render(<Harness />);

    addServiceRow();
    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Unpriced',
      billing_method: 'fixed',
      unit_of_measure: 'unit',
      item_kind: 'service',
      sku: null,
      default_rate: 0,
      currency_rate: null,
      description: null,
    };
    fireEvent.click(document.getElementById('fixed-line-0-service-select-0')!);

    await waitFor(() => expect(baseRateInput().value).toBe(''));
  });

  it('renders two lines with independent base rates', async () => {
    const initial = baseData();
    initial.fixed_lines = [
      { line_key: 'a', enable_proration: true, base_rate: 100000, services: [] },
      { line_key: 'b', enable_proration: true, base_rate: 250000, services: [] },
    ];
    render(<Harness initial={initial} />);

    const first = document.getElementById('fixed-line-0-base-rate') as HTMLInputElement;
    const second = document.getElementById('fixed-line-1-base-rate') as HTMLInputElement;
    expect(first.value).toBe('1,000.00');
    expect(second.value).toBe('2,500.00');

    fireEvent.change(second, { target: { value: '300.00' } });
    await waitFor(() => expect(second.value).toBe('300.00'));
    expect(first.value).toBe('1,000.00');
  });

  it('keeps the base rate of a line without services while it is emptied and typed again', async () => {
    const initial = baseData();
    initial.fixed_lines[0].base_rate = 12000;
    render(<Harness initial={initial} />);

    const field = baseRateInput();
    while (field.value) fireEvent.change(field, { target: { value: field.value.slice(0, -1) } });
    expect(baseRateInput()).toBe(field);
    expect(field.value).toBe('');

    fireEvent.change(field, { target: { value: '95' } });
    fireEvent.blur(field);
    await waitFor(() => expect(baseRateInput().value).toBe('95.00'));
  });
});
