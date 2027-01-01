/**
 * @vitest-environment jsdom
 *
 * The hourly step's summary printed the raw numbers, so an explicit 0 read as
 * "0 minutes" / "Every 0 minutes" instead of saying there is no minimum and no
 * rounding — and said nothing at all when a field was untouched.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
      if (!fallback) return key;
      if (typeof fallback === 'string') return fallback;
      const base = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
      return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
    },
  }),
  useFormatters: () => ({ locale: 'en-US' }),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useFormatBillingFrequency: () => (value: string) => value,
  useFormatContractLineType: () => (value: string) => value,
}));

vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({
  listBucketBusinessHoursSchedules: vi.fn(async () => []),
}));

vi.mock('../ServiceCatalogPicker', () => ({ ServiceCatalogPicker: () => null }));
vi.mock('./BucketPoolDraftEditor', () => ({ BucketPoolDraftEditor: () => null }));
vi.mock('../PrepaidBlockLinesEditor', () => ({ PrepaidBlockLinesEditor: () => null }));
vi.mock('../BillingFrequencyOverrideSelect', () => ({ BillingFrequencyOverrideSelect: () => null }));
vi.mock('../BillingTimingField', () => ({ BillingTimingField: () => null }));

import { DEFAULT_HOURLY_MINUTES } from '../../../../constants/billing';
import { HourlyServicesStep } from './HourlyServicesStep';

const wizardData = (over: Record<string, unknown> = {}) => ({
  contract_name: 'Support',
  billing_frequency: 'monthly',
  currency_code: 'USD',
  hourly_services: [{ service_id: 's1', service_name: 'Remote support', hourly_rate: 12000 }],
  fixed_lines: [],
  product_services: [],
  usage_services: [],
  minimum_billable_time: DEFAULT_HOURLY_MINUTES,
  round_up_to_nearest: DEFAULT_HOURLY_MINUTES,
  ...over,
}) as never;

describe('HourlyServicesStep summary terms', () => {
  afterEach(() => cleanup());

  it('states the prefilled default', () => {
    render(<HourlyServicesStep data={wizardData()} updateData={vi.fn()} />);

    expect(screen.getByText(`${DEFAULT_HOURLY_MINUTES} minutes`)).toBeInTheDocument();
    expect(screen.getByText(`Every ${DEFAULT_HOURLY_MINUTES} minutes`)).toBeInTheDocument();
  });

  it('states no minimum and no rounding for an explicit 0', () => {
    render(
      <HourlyServicesStep
        data={wizardData({ minimum_billable_time: 0, round_up_to_nearest: 0 })}
        updateData={vi.fn()}
      />,
    );

    expect(screen.getByText('No minimum')).toBeInTheDocument();
    expect(screen.getByText('No rounding')).toBeInTheDocument();
    expect(screen.queryByText('0 minutes')).not.toBeInTheDocument();
    expect(screen.queryByText('Every 0 minutes')).not.toBeInTheDocument();
  });

  it('truncates a typed decimal to whole minutes', () => {
    const updateData = vi.fn();
    const { container } = render(<HourlyServicesStep data={wizardData()} updateData={updateData} />);

    fireEvent.change(container.querySelector('#minimum-billable-time') as HTMLInputElement, {
      target: { value: '7.5' },
    });

    expect(updateData).toHaveBeenCalledWith({ minimum_billable_time: 7 });
  });
});

describe('HourlyServicesStep hourly rates', () => {
  afterEach(() => cleanup());

  it.each([
    ['', undefined],
    ['  ', undefined],
    ['.', undefined],
    ['0', 0],
    [' 0.00 ', 0],
    ['75.25', 7525],
  ])('serializes %j as %s even before blur', (input, rate) => {
    const updateData = vi.fn();
    render(<HourlyServicesStep data={wizardData()} updateData={updateData} />);

    const field = screen.getByLabelText('Hourly rate');
    fireEvent.change(field, { target: { value: input } });
    const [patch] = updateData.mock.lastCall!;
    const [serialized] = JSON.parse(JSON.stringify(patch.hourly_services));
    expect(serialized.hourly_rate).toBe(rate);
    expect(serialized.follows_catalog_hourly_rate).toBe(rate === undefined);
    fireEvent.blur(field);
    expect(updateData).toHaveBeenCalledTimes(1);
  });

  it.each([
    { currency: 'JPY', input: '125', stored: 125, label: '¥125/hour' },
    { currency: 'USD', input: '125.25', stored: 12525, label: '$125.25/hour' },
  ])('round-trips a $currency hourly rate in its own minor units', ({ currency, input, stored, label }) => {
    const updateData = vi.fn();
    const data = wizardData({ currency_code: currency });
    const { rerender } = render(<HourlyServicesStep data={data} updateData={updateData} />);

    const field = screen.getByLabelText('Hourly rate');
    fireEvent.change(field, { target: { value: input } });
    const [patch] = updateData.mock.lastCall!;
    expect(patch.hourly_services[0]).toMatchObject({
      hourly_rate: stored,
      follows_catalog_hourly_rate: false,
    });

    fireEvent.blur(field);
    rerender(<HourlyServicesStep data={wizardData({ currency_code: currency, ...patch })} updateData={updateData} />);
    expect(field).toHaveValue(input);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('shows a reopened explicit zero as an hourly rate', () => {
    render(<HourlyServicesStep data={wizardData({
      hourly_services: [{ service_id: 's1', hourly_rate: 0, follows_catalog_hourly_rate: false }],
    })} updateData={vi.fn()} />);
    expect(screen.getByLabelText('Hourly rate')).toHaveValue('0.00');
    expect(screen.getByText('$0.00/hour')).toBeInTheDocument();
  });
});
