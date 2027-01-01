// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Review step: an hourly line always states the minimum and rounding it will be created
 * with. A blank field is the shared default (the server writes it either way), and an
 * explicit 0 reads as "none" rather than disappearing.
 */

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: vi.fn(async () => ({ client_name: 'Example Client' })),
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(async () => []),
}));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/billing/hooks/useBillingEnumOptions')>()),
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useFormatBillingFrequency: () => (value: string) => value,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options: Record<string, unknown> = {}) => {
      const template = (options.defaultValue as string) ?? key;
      return template.replace(/{{(\w+)}}/g, (_m, token) => String(options[token] ?? ''));
    },
  }),
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) =>
      new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value),
    formatNumber: (value: number) => String(value),
    formatDate: (value: Date) => value.toISOString().slice(0, 10),
  }),
}));

const { ReviewContractStep } = await import('./ReviewContractStep');
const { DEFAULT_HOURLY_MINUTES } = await import('../../../../constants/billing');

function renderStep(overrides: Record<string, unknown> = {}, rates: Record<string, number | null> = {}) {
  const data: any = {
    client_id: 'client-1',
    contract_name: 'Hourly Terms Contract',
    billing_frequency: 'monthly',
    currency_code: 'USD',
    start_date: '2026-01-01',
    cadence_owner: 'client',
    billing_timing: 'arrears',
    fixed_lines: [],
    product_services: [],
    hourly_services: [{ service_id: 'h1', service_name: 'Support', hourly_rate: 12000 }],
    usage_services: [],
    ...overrides,
  };
  return render(<ReviewContractStep data={data} hourlyCatalogRates={rates} />);
}

const text = (id: string) => document.getElementById(id)?.textContent ?? '';

describe('ReviewContractStep hourly minimum and rounding', () => {
  afterEach(() => cleanup());

  it('shows the shared default when the wizard carries no explicit terms', () => {
    renderStep();
    expect(text('contract-wizard-review-hourly-minimum')).toContain(`${DEFAULT_HOURLY_MINUTES} minutes`);
    expect(text('contract-wizard-review-hourly-rounding')).toContain(`${DEFAULT_HOURLY_MINUTES} minutes`);
  });

  it('shows an explicit 0 as no minimum and no rounding', () => {
    renderStep({ minimum_billable_time: 0, round_up_to_nearest: 0 });
    expect(text('contract-wizard-review-hourly-minimum')).toContain('No minimum');
    expect(text('contract-wizard-review-hourly-minimum')).not.toContain('minutes');
    expect(text('contract-wizard-review-hourly-rounding')).toContain('No rounding');
    expect(text('contract-wizard-review-hourly-rounding')).not.toContain('minutes');
  });

  it('shows custom values as entered', () => {
    renderStep({ minimum_billable_time: 30, round_up_to_nearest: 6 });
    expect(text('contract-wizard-review-hourly-minimum')).toContain('30 minutes');
    expect(text('contract-wizard-review-hourly-rounding')).toContain('6 minutes');
  });
});

describe('ReviewContractStep hourly rate display', () => {
  afterEach(() => cleanup());

  it('labels a cleared hourly rate as inherited and displays a deliberate zero', () => {
    renderStep({
      hourly_services: [
        { service_id: 'h1', service_name: 'Inherited support', follows_catalog_hourly_rate: true },
        { service_id: 'h2', service_name: 'Free support', hourly_rate: 0, follows_catalog_hourly_rate: false },
      ],
    }, { h1: 13700, h2: null });
    expect(screen.getByText('Inherited support - $137.00/hour · Inherited from catalog')).toBeInTheDocument();
    expect(screen.getByText('Free support - $0.00/hour')).toBeInTheDocument();
  });

  it('requires a rate when inheritance could not be resolved', () => {
    renderStep({
      currency_code: 'JPY',
      hourly_services: [{ service_id: 'h1', service_name: 'Support', hourly_rate: 125, follows_catalog_hourly_rate: true }],
    }, { h1: null });
    expect(screen.getByText('Enter an hourly rate for Support or publish a current JPY catalog price.')).toBeInTheDocument();
    expect(screen.queryByText(/Inherited from catalog/)).toBeNull();
  });

  it.each([
    { currency: 'JPY', rate: 125, label: '¥125' },
    { currency: 'USD', rate: 12525, label: '$125.25' },
  ])('reviews hourly rates in $currency', ({ currency, rate, label }) => {
    renderStep({
      currency_code: currency,
      hourly_services: [{ service_id: 'h1', service_name: 'Support', hourly_rate: rate }],
    });
    expect(screen.getByText(`Support - ${label}/hour`)).toBeInTheDocument();
  });
});
