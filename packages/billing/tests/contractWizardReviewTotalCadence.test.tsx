// @vitest-environment jsdom
/**
 * Wizard Review total: the amount is shown in the cadence the contract bills
 * (annual contracts read "per year" with a monthly equivalent), mixed contracts
 * list one row per frequency, and the monthly figure never drifts from the
 * legacy per-line "normalize, then sum" total.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { getServiceCatalogCostInfo, getServiceCatalogRatesForCurrency } from '@alga-psa/billing/actions/serviceActions';
import { selectEffectiveCatalogRate } from '../src/lib/catalog/effectiveCatalogRate';
import { notifyCatalogRateChange } from '@alga-psa/ui/lib/catalogRateNotifications';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, opts?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
    if (typeof opts === 'string') return opts;
    const base = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    return base.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String((opts as Record<string, unknown>)?.[name] ?? ''));
  };
  return {
    useTranslation: () => ({ t }),
    useOptionalI18n: () => ({ locale: 'en' }),
    useFormatters: () => ({
      formatDate: (value: unknown) => String(value),
      formatCurrency: (value: number, currency: string) =>
        new Intl.NumberFormat('en-AU', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
          .format(value)
          .replace('$', currency === 'AUD' ? 'A$' : '$'),
      formatNumber: (value: unknown) => String(value),
      formatRelativeTime: (value: unknown) => String(value),
    }),
  };
});

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: vi.fn(async () => ({ client_name: 'Cool Cars' })),
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(async () => []),
}));
vi.mock('next-auth/react', async () => {
  const { createContext } = await import('react');
  return {
    SessionContext: createContext({
      status: 'authenticated',
      data: { user: { tenant: 'test-tenant', id: 'test-user' }, session_id: 'test-session' },
    }),
  };
});
const catalogClock = vi.hoisted(() => ({ effectiveDate: '2026-12-27' }));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getProductCatalogRateRevision: async () => ({ tenant: 'test-tenant', userId: 'test-user', revision: '0', effectiveDate: catalogClock.effectiveDate, canViewCost: false }),
  getServiceCatalogRatesForCurrency: vi.fn(async () => ({ m365: 16098, defender: 18000, backup: 9000 })),
  getServiceCatalogCostInfo: vi.fn(async () => ({ canViewCost: false, items: {} })),
}));

import type { ContractWizardData } from '../src/components/billing-dashboard/contracts/ContractWizard';
import { ReviewContractStep } from '../src/components/billing-dashboard/contracts/wizard-steps/ReviewContractStep';
import { resetProductCatalogRatesCache, useProductCatalogRates } from '../src/hooks/useProductCatalogRates';

const build = (overrides: Partial<ContractWizardData> = {}): ContractWizardData =>
  ({
    client_id: 'client-1',
    contract_name: 'Licensing',
    start_date: '2026-09-01',
    billing_frequency: 'monthly',
    currency_code: 'AUD',
    fixed_lines: [],
    product_services: [],
    hourly_services: [],
    usage_services: [],
    enable_proration: true,
    ...overrides,
  }) as ContractWizardData;

// 4 × 160.98 + 4 × 180.00 + 4 × 90.00 = 1,723.92
const lyndasProducts = [
  { service_id: 'm365', quantity: 4, currency_rate: 16098 },
  { service_id: 'defender', quantity: 4, currency_rate: 18000 },
  { service_id: 'backup', quantity: 4, currency_rate: 9000 },
];

const fixedLine = (billing_frequency: string | undefined, unit_rate: number, quantity = 1): any => ({
  line_key: `line-${billing_frequency}-${unit_rate}`,
  contract_line_name: 'Managed services',
  enable_proration: true,
  base_rate: null,
  billing_frequency,
  services: [{ service_id: 'svc', service_name: 'Seat', pricing_basis: 'unit', quantity, unit_rate }],
});

describe('Review step total cadence', () => {
  afterEach(() => {
    cleanup();
    catalogClock.effectiveDate = '2026-12-27';
    resetProductCatalogRatesCache();
  });

  it('annual AUD products-only: headline is the annual amount with a monthly equivalent', async () => {
    render(<ReviewContractStep data={build({ billing_frequency: 'annually', product_services: lyndasProducts })} />);
    expect(await screen.findByText('A$1,723.92')).toBeInTheDocument();
    expect(screen.getByText('per year')).toBeInTheDocument();
    expect(screen.getByText('about A$143.66 a month')).toBeInTheDocument();
    expect(screen.getByText('Estimated total')).toBeInTheDocument();
    expect(screen.queryByText('per month')).not.toBeInTheDocument();
  });

  it('mixed monthly fixed + annual products: one row per frequency and the legacy monthly total', async () => {
    render(
      <ReviewContractStep
        data={build({
          billing_frequency: 'annually',
          fixed_lines: [fixedLine('monthly', 45000)],
          product_services: lyndasProducts,
        })}
      />,
    );
    expect(await screen.findByText('about A$593.66 a month')).toBeInTheDocument();
    expect(screen.getByTestId('review-total-row-monthly')).toHaveTextContent('A$450.00 per month');
    expect(screen.getByTestId('review-total-row-annually')).toHaveTextContent('A$1,723.92 per year');
    // legacy calculateTotalMonthly: 45000 + round(172392 / 12) = 59366
    expect(screen.getByText('about A$593.66 a month')).toBeInTheDocument();
    expect(screen.getByText('Estimated total by billing frequency')).toBeInTheDocument();
  });

  it('updates the scheduled product contribution at UTC rollover and retains overrides', async () => {
    render(<ReviewContractStep data={build({
      billing_frequency: 'annually',
      fixed_lines: [fixedLine('monthly', 45000)],
      product_services: [
        { service_id: 'm365', quantity: 1, service_name: 'Microsoft 365' },
        { service_id: 'defender', quantity: 3, service_name: 'Defender', custom_rate: 2500 },
      ],
    })} />);
    expect(await screen.findByTestId('review-total-row-annually')).toHaveTextContent('A$235.98');
    catalogClock.effectiveDate = '2026-12-28';
    vi.mocked(getServiceCatalogRatesForCurrency).mockResolvedValueOnce({ m365: 24000, defender: 21000 });
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(screen.getByTestId('review-total-row-annually')).toHaveTextContent('A$315.00');
    expect(screen.getByTestId('review-total-row-monthly')).toHaveTextContent('A$450.00 per month');
  });

  it('hides the estimated total while invalidated product prices are loading or unavailable', async () => {
    render(<ReviewContractStep data={build({
      billing_frequency: 'annually',
      fixed_lines: [fixedLine('monthly', 45000)],
      product_services: [{ service_id: 'm365', quantity: 1, service_name: 'Microsoft 365' }],
    })} />);
    expect(await screen.findByTestId('review-total-row-annually')).toHaveTextContent('A$160.98');
    expect(screen.getByText('about A$463.42 a month')).toBeInTheDocument();

    let failLookup!: (error: Error) => void;
    vi.mocked(getServiceCatalogRatesForCurrency).mockImplementationOnce(
      () => new Promise((_resolve, reject) => { failLookup = reject; }),
    );
    await act(async () => notifyCatalogRateChange('test-tenant', 'm365'));

    expect(screen.getByRole('status')).toHaveTextContent('Loading product prices');
    expect(screen.queryByTestId('review-total-row-monthly')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-total-row-annually')).not.toBeInTheDocument();
    expect(document.getElementById('review-total-headline')).toBeNull();
    expect(document.getElementById('review-total-monthly-equivalent')).toBeNull();

    await act(async () => failLookup(new Error('Catalog lookup failed')));
    expect(screen.getByRole('status')).toHaveTextContent('Product prices unavailable');
    expect(document.getElementById('review-total-monthly-equivalent')).toBeNull();

    vi.mocked(getServiceCatalogRatesForCurrency).mockResolvedValueOnce({ m365: 24000 });
    act(() => window.dispatchEvent(new Event('focus')));
    expect(await screen.findByTestId('review-total-row-annually')).toHaveTextContent('A$240.00');
    expect(screen.getByText('about A$470.00 a month')).toBeInTheDocument();
  });

  it('withholds the entire estimate when a parts-priced kit has no override', async () => {
    vi.mocked(getServiceCatalogRatesForCurrency).mockResolvedValueOnce({ 'parts-kit': null });
    render(<ReviewContractStep data={build({
      billing_frequency: 'annually',
      fixed_lines: [fixedLine('monthly', 45000)],
      product_services: [{ service_id: 'parts-kit', quantity: 1, service_name: 'Parts-priced kit' }],
    })} />);
    expect(await screen.findByText('Product prices unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('review-total-row-monthly')).not.toBeInTheDocument();
    expect(document.getElementById('review-total-headline')).toBeNull();
    expect(document.getElementById('review-total-monthly-equivalent')).toBeNull();
  });

  it('includes a zero override immediately while its catalog price is unresolved', () => {
    render(<ReviewContractStep data={build({
      product_services: [{ service_id: 'm365', quantity: 1, service_name: 'Microsoft 365', custom_rate: 0 }],
    })} />);
    expect(document.getElementById('review-total-headline')).toHaveTextContent('A$0.00');
    expect(screen.queryByText('Loading product prices…')).not.toBeInTheDocument();
  });

  it.each([
    { description: 'an ineligible legacy default', defaultRate: 16098, tenantCurrency: 'NZD' },
    { description: 'an unset legacy zero', defaultRate: 0, tenantCurrency: 'AUD' },
  ])('withholds the entire estimate with $description and restores it when the price returns', async ({ defaultRate, tenantCurrency }) => {
    render(<ReviewContractStep data={build({
      billing_frequency: 'annually',
      fixed_lines: [fixedLine('monthly', 45000)],
      product_services: [{ service_id: 'm365', quantity: 1, service_name: 'Microsoft 365' }],
    })} />);
    const { result: catalog } = renderHook(() => useProductCatalogRates('AUD', ['m365']));
    expect(await screen.findByTestId('review-total-row-annually')).toHaveTextContent('A$160.98 per year');
    expect(screen.getByTestId('review-total-row-monthly')).toHaveTextContent('A$450.00 per month');
    expect(screen.getByText('about A$463.42 a month')).toBeInTheDocument();

    vi.mocked(getServiceCatalogRatesForCurrency).mockResolvedValueOnce({
      m365: selectEffectiveCatalogRate({
        serviceId: 'm365',
        priceRows: [],
        currencyCode: 'AUD',
        tenantCurrency,
        defaultRate,
        createdByPriceBook: false,
        today: '2026-12-27',
      }),
    });
    const legacyCostPayload = {
      canViewCost: false,
      items: { m365: { default_rate: defaultRate, cost: null, cost_currency: null } },
    };
    vi.mocked(getServiceCatalogCostInfo).mockResolvedValueOnce(legacyCostPayload);
    await act(async () => notifyCatalogRateChange('test-tenant', 'm365'));

    expect(catalog.current.isLoading).toBe(false);
    expect(catalog.current.rates.m365).toMatchObject({ currency_rate: null });
    expect(screen.getByRole('status')).toHaveTextContent('Product prices unavailable');
    expect(screen.queryByTestId('review-total-row-monthly')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-total-row-annually')).not.toBeInTheDocument();
    expect(document.getElementById('review-total-headline')).toBeNull();
    expect(document.getElementById('review-total-monthly-equivalent')).toBeNull();

    vi.mocked(getServiceCatalogRatesForCurrency).mockResolvedValueOnce({ m365: 24000 });
    await act(async () => notifyCatalogRateChange('test-tenant', 'm365'));
    expect(screen.getByTestId('review-total-row-annually')).toHaveTextContent('A$240.00 per year');
    expect(screen.getByTestId('review-total-row-monthly')).toHaveTextContent('A$450.00 per month');
    expect(screen.getByText('about A$470.00 a month')).toBeInTheDocument();
  });

  it.each([
    { description: 'a zero override with no catalog rate', customRate: 0, rate: null, estimate: 'A$0.00' },
    { description: 'a manual override with a catalog rate', customRate: 2500, rate: 21000, estimate: 'A$25.00' },
    { description: 'an eligible legacy rate resolved by the lookup', customRate: undefined, rate: 21000, estimate: 'A$210.00' },
    { description: 'an explicit zero catalog rate', customRate: undefined, rate: 0, estimate: 'A$0.00' },
  ])('uses $description', async ({ customRate, rate, estimate }) => {
    vi.mocked(getServiceCatalogRatesForCurrency).mockResolvedValueOnce({ m365: rate });
    await act(async () => {
      render(<ReviewContractStep data={build({
        product_services: [{ service_id: 'm365', quantity: 1, service_name: 'Microsoft 365', custom_rate: customRate }],
      })} />);
    });

    expect(document.getElementById('review-total-headline')).toHaveTextContent(estimate);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('monthly-only contract renders as before', () => {
    render(<ReviewContractStep data={build({ fixed_lines: [fixedLine(undefined, 45000)] })} />);
    expect(screen.getByText('Estimated monthly total')).toBeInTheDocument();
    expect(screen.getByText('A$450.00')).toBeInTheDocument();
    expect(screen.getByText('per month')).toBeInTheDocument();
    expect(screen.queryByText(/a month$/)).not.toBeInTheDocument();
  });

  it('saved draft value keeps saying per month on an annual contract', async () => {
    render(
      <ReviewContractStep
        data={build({
          billing_frequency: 'annually',
          product_services: lyndasProducts,
          recurring_baseline: { monthly_cents: 14366 },
        })}
      />,
    );
    await screen.findByText('per year');
    expect(document.getElementById('review-saved-draft-value')).toHaveTextContent(
      'Saved draft value: A$143.66 per month',
    );
    expect(screen.getByText('per year')).toBeInTheDocument();
  });

  it('saved draft value on a monthly contract reads as before (the headline already says per month)', () => {
    render(
      <ReviewContractStep
        data={build({ fixed_lines: [fixedLine(undefined, 45000)], recurring_baseline: { monthly_cents: 45000 } })}
      />,
    );
    expect(document.getElementById('review-saved-draft-value')).toHaveTextContent(/^Saved draft value: A\$450\.00$/);
  });

  it('a line on its own stored semi_annually cadence is shown per half-year', () => {
    render(<ReviewContractStep data={build({ fixed_lines: [fixedLine('semi_annually', 60000)] })} />);
    expect(screen.getByText('A$600.00')).toBeInTheDocument();
    expect(screen.getByText('per half-year')).toBeInTheDocument();
    expect(screen.getByText('about A$100.00 a month')).toBeInTheDocument();
  });
});
