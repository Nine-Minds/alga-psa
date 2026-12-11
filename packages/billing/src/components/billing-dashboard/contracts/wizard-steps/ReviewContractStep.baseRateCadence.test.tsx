// @vitest-environment jsdom
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Review step: the fixed-line base rate says which period it is charged for.
 *
 * It used to read "Monthly Base Rate" whatever the cadence, which told a
 * quarterly client that a 900.00 line bills 900.00 a month — the exact
 * confusion this card exists to remove. Under client cadence the period is the
 * CLIENT's cycle (the engine never reads the line frequency there); under
 * contract cadence it is the line's own frequency.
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

const member = { service_id: 's1', service_name: 'Managed', quantity: 1, pricing_basis: 'bundle' as const };

function renderStep(overrides: Record<string, unknown> = {}, lineOverrides: Record<string, unknown> = {}) {
  const data: any = {
    client_id: 'client-1',
    contract_name: 'Cadence Contract',
    billing_frequency: 'quarterly',
    currency_code: 'USD',
    start_date: '2026-12-01',
    cadence_owner: 'client',
    billing_timing: 'arrears',
    fixed_lines: [{ line_key: 'l0', enable_proration: false, base_rate: 90000, services: [member], ...lineOverrides }],
    product_services: [],
    hourly_services: [],
    usage_services: [],
    ...overrides,
  };
  return render(<ReviewContractStep data={data} />);
}

const baseRateText = () => document.getElementById('review-fixed-line-0-base-rate')?.textContent ?? '';

describe('ReviewContractStep base rate period', () => {
  afterEach(() => cleanup());

  it('client cadence names the client billing cycle, not "monthly"', () => {
    renderStep({ client_billing_cycle: 'quarterly' });
    expect(baseRateText()).toContain('Recurring Base Rate:');
    expect(baseRateText()).toContain('$900.00');
    expect(baseRateText()).toContain('per client billing period (quarterly)');
    expect(baseRateText()).not.toContain('Monthly');
  });

  it('client cadence without a known cycle still avoids naming a period the engine ignores', () => {
    renderStep({ client_billing_cycle: undefined });
    expect(baseRateText()).toContain('per client billing period');
    expect(baseRateText()).not.toContain('Monthly');
  });

  it('contract cadence names the period of the line frequency', () => {
    renderStep({ client_billing_cycle: 'monthly', cadence_owner: 'contract' }, { cadence_owner: 'contract' });
    expect(baseRateText()).toContain('per quarter');
    expect(baseRateText()).not.toContain('per client billing period');
  });

  it('a per-line frequency under contract cadence wins over the contract default', () => {
    renderStep(
      { client_billing_cycle: 'monthly', cadence_owner: 'contract' },
      { cadence_owner: 'contract', billing_frequency: 'annually' },
    );
    expect(baseRateText()).toContain('per year');
  });
});
