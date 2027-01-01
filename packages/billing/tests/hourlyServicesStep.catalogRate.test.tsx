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

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor', () => ({
  BucketPoolDraftEditor: () => null,
}));

vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({
  listBucketBusinessHoursSchedules: vi.fn(async () => []),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useFormatBillingFrequency: () => (value: string) => value,
}));

const translate = (key: string, options?: Record<string, unknown>) => {
  let value = String(options?.defaultValue ?? key);
  for (const [name, replacement] of Object.entries(options ?? {})) {
    value = value.replace(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t: translate }),
  useOptionalI18n: () => null,
}));

import { HourlyServicesStep } from '../src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep';

const baseData = (): any => ({
  client_id: 'client-1',
  contract_name: 'Managed',
  start_date: '2026-01-01',
  billing_frequency: 'monthly',
  currency_code: 'USD',
  fixed_lines: [],
  hourly_services: [],
  enable_proration: true,
  cadence_owner: 'client',
  billing_timing: 'arrears',
});

function Harness({ initial = baseData(), rates = {} }: { initial?: any; rates?: Record<string, number | null> }) {
  const [data, setData] = useState(initial);
  return (
    <HourlyServicesStep
      data={data}
      catalogRates={rates}
      updateData={(patch) => setData((prev) => ({ ...prev, ...patch }))}
    />
  );
}

const addServiceRow = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Add hourly service' }));
const rateInput = (index: number) =>
  document.getElementById(`hourly-rate-${index}`) as HTMLInputElement;

describe('HourlyServicesStep catalog rate resolution', () => {
  beforeEach(() => {
    picker.nextItem = null;
  });

  it('leaves inheritance blank when only an untagged default exists', async () => {
    render(<Harness />);
    addServiceRow();

    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Endpoint',
      billing_method: 'hourly',
      unit_of_measure: 'hour',
      item_kind: 'service',
      sku: null,
      default_rate: 18000,
      currency_rate: undefined,
      description: null,
    };
    fireEvent.click(document.getElementById('hourly-service-0')!);

    await waitFor(() => expect(rateInput(0).value).toBe(''));
    expect(
      screen.getByText('Enter an hourly rate for Endpoint or publish a current USD catalog price.'),
    ).not.toBeNull();
  });

  it('uses the effective catalog rate for blank, whitespace and a lone decimal', async () => {
    render(<Harness rates={{ 'service-1': 25000 }} />);
    addServiceRow();

    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Endpoint',
      billing_method: 'hourly',
      unit_of_measure: 'hour',
      default_rate: 18000,
      currency_rate: 90000,
    };
    fireEvent.click(document.getElementById('hourly-service-0')!);

    expect(rateInput(0).value).toBe('');
    for (const value of ['', '   ', '.']) {
      fireEvent.change(rateInput(0), { target: { value: '75.00' } });
      fireEvent.change(rateInput(0), { target: { value } });
      fireEvent.blur(rateInput(0));
      expect(rateInput(0).value).toBe('');
      expect(screen.getByText('Leave blank to use the catalog price of $250.00/hour.')).toBeTruthy();
    }
  });

  it('shows a current JPY price with zero decimal places', () => {
    render(<Harness initial={{
      ...baseData(), currency_code: 'JPY',
      hourly_services: [{ service_id: 'service-1', service_name: 'Support' }],
    }} rates={{ 'service-1': 125 }} />);
    expect(rateInput(0).value).toBe('');
    expect(screen.getByText(/catalog price of .*125\/hour/)).toBeTruthy();
  });

  it('requires a rate for an unpriced service and accepts deliberate zero', async () => {
    render(<Harness />);
    addServiceRow();

    picker.nextItem = {
      service_id: 'service-1',
      service_name: 'Unpriced',
      billing_method: 'hourly',
      unit_of_measure: 'hour',
      item_kind: 'service',
      sku: null,
      default_rate: null,
      currency_rate: null,
      description: null,
    };
    fireEvent.click(document.getElementById('hourly-service-0')!);

    await waitFor(() =>
      expect(
        screen.getByText('Enter an hourly rate for Unpriced or publish a current USD catalog price.'),
      ).not.toBeNull(),
    );

    fireEvent.change(rateInput(0), { target: { value: '0' } });
    fireEvent.blur(rateInput(0));

    await waitFor(() =>
      expect(screen.getByText('$0.00/hour')).toBeTruthy(),
    );
  });
});
