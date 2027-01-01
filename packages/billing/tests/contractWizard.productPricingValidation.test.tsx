// @vitest-environment jsdom

import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { selectEffectiveCatalogRate } from '../src/lib/catalog/effectiveCatalogRate';

const mocks = vi.hoisted(() => ({
  createClientContractFromWizard: vi.fn(),
  getServiceCatalogRatesForCurrency: vi.fn(),
  getServiceCatalogCostInfo: vi.fn(),
}));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@product/billing/entry', () => ({ ContractDraftSimulator: () => null }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
    if (!fallback) return key;
    if (typeof fallback === 'string') return fallback;
    const base = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
    return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
  };
  const translation = { t };
  const formatters = {
    locale: 'en-US',
    formatDate: (value: unknown) => String(value),
    formatCurrency: (value: number, code: string) => `${code} ${value.toFixed(2)}`,
  };
  return {
    useOptionalI18n: () => null,
    useTranslation: () => translation,
    useFormatters: () => formatters,
  };
});

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (cents: number, currency = 'AUD') => `${currency} ${(cents / 100).toFixed(2)}`,
  }),
}));

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrencySymbol: () => '$',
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

vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getProductCatalogRateRevision: async () => ({ tenant: 'test-tenant', userId: 'test-user', revision: '0', canViewCost: true }),
  getServiceCatalogRatesForCurrency: mocks.getServiceCatalogRatesForCurrency,
  getServiceCatalogCostInfo: mocks.getServiceCatalogCostInfo,
}));

vi.mock('@alga-psa/billing/actions/contractWizardActions', () => ({
  createClientContractFromWizard: mocks.createClientContractFromWizard,
  listContractTemplatesForWizard: vi.fn().mockResolvedValue([]),
  getContractTemplateLinesForClientWizard: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/contractWizardActionErrors', () => ({
  isRecurringChangeConfirmation: () => false,
}));

vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: vi.fn().mockResolvedValue({
    defaultRenewalMode: 'manual',
    defaultNoticePeriodDays: 30,
  }),
}));

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
  getClientByIdForBilling: vi.fn().mockResolvedValue({
    client_id: 'client-1',
    billing_cycle: 'monthly',
    default_currency_code: 'AUD',
  }),
}));

const CATALOG_RATES: Record<string, Record<string, number | null>> = {
  AUD: {
    'svc-priced': 10000,
    'svc-aud-only': 20000,
    'svc-unpriced': selectEffectiveCatalogRate({
      serviceId: 'svc-unpriced',
      priceRows: [],
      currencyCode: 'AUD',
      tenantCurrency: 'AUD',
      defaultRate: 0,
      createdByPriceBook: false,
      today: '2026-12-27',
    }),
  },
  NZD: {
    'svc-priced': 11000,
    'svc-aud-only': null,
    'svc-unpriced': null,
  },
};

const PICKER_PRODUCTS = [
  { service_id: 'svc-priced', service_name: 'Priced Product', default_rate: 0 },
  { service_id: 'svc-aud-only', service_name: 'AUD Only Product', default_rate: 0 },
  { service_id: 'svc-unpriced', service_name: 'Unpriced Product', default_rate: 0 },
];

vi.mock('../src/components/billing-dashboard/contracts/ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: ({ id, selectedLabel, currencyCode, onSelect, priceStamp }: any) => (
    <div data-testid={id}>
      <span>{selectedLabel}</span>
      {PICKER_PRODUCTS.map((item) => (
        <button
          key={item.service_id}
          type="button"
          onClick={() =>
            onSelect({
              ...item,
              currency_rate: CATALOG_RATES[currencyCode]?.[item.service_id] ?? null,
            }, priceStamp)
          }
        >
          {`pick ${id} ${item.service_id}`}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep', () => ({
  ContractBasicsStep: ({ data, updateData }: any) => (
    <div data-testid="step-basics" data-currency={data.currency_code}>
      <button type="button" onClick={() => updateData({ currency_code: 'NZD' })}>
        switch-currency-NZD
      </button>
      <button type="button" onClick={() => updateData({ currency_code: 'AUD' })}>
        switch-currency-AUD
      </button>
    </div>
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/FixedFeeServicesStep', () => ({
  FixedFeeServicesStep: () => <div data-testid="step-fixed" />,
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep', () => ({
  HourlyServicesStep: () => <div data-testid="step-hourly" />,
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/UsageBasedServicesStep', () => ({
  UsageBasedServicesStep: () => <div data-testid="step-usage" />,
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/ReviewContractStep', () => ({
  ReviewContractStep: ({ data }: any) => (
    <div data-testid="step-review" data-currency={data.currency_code} />
  ),
}));

vi.mock('../src/components/billing-dashboard/contracts/wizard-steps/ContractCreatedConfirmation', () => ({
  ContractCreatedConfirmation: () => <div data-testid="step-created" />,
}));

import { notifyCatalogRateChange } from '@alga-psa/ui/lib/catalogRateNotifications';
import { resetProductCatalogRatesCache } from '../src/hooks/useProductCatalogRates';
import type { ContractWizardData } from '../src/components/billing-dashboard/contracts/ContractWizard';

const baseDraft = (overrides: Partial<ContractWizardData> = {}): ContractWizardData => ({
  client_id: 'client-1',
  contract_name: 'CloudVBS Contract',
  start_date: '2026-01-01',
  billing_frequency: 'monthly',
  currency_code: 'AUD',
  enable_proration: true,
  fixed_lines: [],
  product_services: [],
  hourly_services: [],
  usage_services: [],
  ...overrides,
});

const NO_PRICE_HINT = /No (?:AUD|NZD) price in the catalog/;
const RED_ALERT = /no default price and no override/;
const MISSING_BANNER = /No (?:AUD|NZD) catalog price or unit price override for/;
const UNKNOWN_BANNER = /Catalog prices in (?:AUD|NZD) are still loading or could not be verified for/;

describe('ContractWizard product pricing validation', () => {
  let ContractWizard: typeof import('../src/components/billing-dashboard/contracts/ContractWizard')['ContractWizard'];

  beforeAll(async () => {
    ({ ContractWizard } = await import('../src/components/billing-dashboard/contracts/ContractWizard'));
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    resetProductCatalogRatesCache();
    mocks.createClientContractFromWizard.mockResolvedValue({ contract_id: 'new-contract-1' });
    mocks.getServiceCatalogRatesForCurrency.mockImplementation(
      async (ids: string[], currency: string) =>
        Object.fromEntries(ids.map((id) => [id, CATALOG_RATES[currency]?.[id] ?? null])),
    );
    mocks.getServiceCatalogCostInfo.mockImplementation(async (ids: string[]) => ({
      canViewCost: false,
      items: Object.fromEntries(ids.map((id) => [id, { default_rate: 0, cost: null, cost_currency: null }])),
    }));
  });

  afterEach(() => {
    cleanup();
  });

  async function openAtProductsStep(draft: ContractWizardData = baseDraft()) {
    render(<ContractWizard open onOpenChange={() => {}} editingContract={draft} />);
    await screen.findByTestId('step-basics');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    // Step 0 -> Step 1 (Fixed) -> Step 2 (Products)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-fixed');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('button', { name: 'Add product' });
  }

  it('blocks Next and Skip on Products for an unset legacy zero, unblocks after a manual zero override, and re-blocks if cleared', async () => {
    await openAtProductsStep();

    // Empty product list keeps Skip available.
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled();

    // Add a row without picking a product: Skip is blocked.
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();

    // Pick a product whose only source in AUD is its unset legacy zero.
    fireEvent.click(screen.getByText('pick product-select-0 svc-unpriced'));

    await waitFor(() => expect(screen.getByText(RED_ALERT)).toBeInTheDocument());
    expect(screen.getByText(NO_PRICE_HINT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();

    // Clicking Next stays on Products step and surfaces the validation banner.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(
      screen.getByText(/No AUD catalog price or unit price override for Unpriced Product/),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('step-hourly')).toBeNull();

    // Entering an override hides both the amber hint and the red alert, re-enables Skip, and lets Next advance.
    const rateInput = document.getElementById('product-rate-0') as HTMLInputElement;
    fireEvent.change(rateInput, { target: { value: '0.00' } });

    expect(screen.queryByText(NO_PRICE_HINT)).toBeNull();
    expect(screen.queryByText(RED_ALERT)).toBeNull();
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-hourly');

    // A catalog refresh keeps the draft's intentional zero.
    await act(async () => notifyCatalogRateChange('test-tenant', 'svc-unpriced'));

    // Return to Products and clear the override: amber hint, red alert, Skip block, and Next block all return.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByRole('button', { name: 'Add product' });

    const returnedInput = document.getElementById('product-rate-0') as HTMLInputElement;
    expect(returnedInput).toHaveValue('0.00');
    expect(screen.queryByText(NO_PRICE_HINT)).toBeNull();
    fireEvent.change(returnedInput, { target: { value: '' } });

    expect(screen.getByText(NO_PRICE_HINT)).toBeInTheDocument();
    expect(screen.getByText(RED_ALERT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(MISSING_BANNER)).toBeInTheDocument();
    expect(screen.queryByTestId('step-hourly')).toBeNull();
  });

  it('never blocks products that have a catalog price in the contract currency on Next or Finish Setup', async () => {
    await openAtProductsStep();

    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    fireEvent.click(screen.getByText('pick product-select-0 svc-priced'));

    expect(screen.getByTestId('product-catalog-price-0')).toHaveTextContent('Catalog price in AUD: AUD 100.00');
    expect(screen.queryByText(NO_PRICE_HINT)).toBeNull();
    expect(screen.queryByText(RED_ALERT)).toBeNull();
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled();

    // Advance Products -> Hourly -> Usage -> Review
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-hourly');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-usage');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-review');

    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    await waitFor(() => expect(mocks.createClientContractFromWizard).toHaveBeenCalledTimes(1));
  });

  it('blocks Next and Finish Setup with a clear reason while catalog pricing lookup is pending or failed, and unblocks when overridden', async () => {
    // Pending lookup (never resolves)
    mocks.getServiceCatalogRatesForCurrency.mockImplementation(() => new Promise(() => {}));

    await openAtProductsStep(
      baseDraft({
        product_services: [{ service_id: 'svc-unpriced', service_name: 'Unpriced Product', quantity: 1 }],
      }),
    );

    // While lookup is in flight: no false missing-price hint/alert, but Next and Skip are blocked.
    expect(screen.queryByText(NO_PRICE_HINT)).toBeNull();
    expect(screen.queryByText(RED_ALERT)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(UNKNOWN_BANNER)).toBeInTheDocument();
    expect(screen.queryByTestId('step-hourly')).toBeNull();

    // Explicit $0.00 override unblocks even while lookup is pending.
    fireEvent.change(document.getElementById('product-rate-0')!, { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-hourly');

    cleanup();
    resetProductCatalogRatesCache();

    // Failed lookup (returns actionError) also blocks Next on step 2.
    mocks.getServiceCatalogRatesForCurrency.mockResolvedValue({ actionError: 'Database unavailable' });
    await openAtProductsStep(
      baseDraft({
        product_services: [{ service_id: 'svc-unpriced', service_name: 'Unpriced Product', quantity: 1 }],
      }),
    );
    await waitFor(() => expect(mocks.getServiceCatalogRatesForCurrency).toHaveBeenCalled());

    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(UNKNOWN_BANNER)).toBeInTheDocument();
    expect(screen.queryByTestId('step-hourly')).toBeNull();
  });

  it('blocks Finish Setup on Review when changing currency in Basics leaves a product unpriced (and when lookup is pending on Review)', async () => {
    await openAtProductsStep(
      baseDraft({
        currency_code: 'AUD',
        product_services: [{ service_id: 'svc-aud-only', service_name: 'AUD Only Product', quantity: 1 }],
      }),
    );

    await waitFor(() =>
      expect(screen.getByTestId('product-catalog-price-0')).toHaveTextContent('Catalog price in AUD: AUD 200.00'),
    );

    // Advance all the way to Review (step 5) while in AUD.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-hourly');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-usage');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-review');

    // Jump back to Basics via the step progress bar and switch currency to NZD (where svc-aud-only has no price).
    fireEvent.click(document.getElementById('wizard-progress-revisit-1')!);
    await screen.findByTestId('step-basics');
    fireEvent.click(screen.getByText('switch-currency-NZD'));

    await waitFor(() =>
      expect(mocks.getServiceCatalogRatesForCurrency).toHaveBeenCalledWith(['svc-aud-only'], 'NZD'),
    );

    // Jump straight back to Review (step 6 button, index 5) and click Finish Setup.
    fireEvent.click(document.getElementById('wizard-progress-revisit-6')!);
    await screen.findByTestId('step-review');

    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    expect(await screen.findByText(/No NZD catalog price or unit price override for AUD Only Product/)).toBeInTheDocument();
    expect(mocks.createClientContractFromWizard).not.toHaveBeenCalled();

    // Now simulate switching back to a currency whose lookup is pending before clicking Finish Setup.
    let resolvePending: ((value: Record<string, number | null>) => void) | null = null;
    mocks.getServiceCatalogRatesForCurrency.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );
    act(() => notifyCatalogRateChange('test-tenant', 'svc-aud-only'));

    fireEvent.click(document.getElementById('wizard-progress-revisit-1')!);
    await screen.findByTestId('step-basics');
    fireEvent.click(screen.getByText('switch-currency-AUD'));

    fireEvent.click(document.getElementById('wizard-progress-revisit-6')!);
    await screen.findByTestId('step-review');

    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    expect(
      await screen.findByText(/Catalog prices in AUD are still loading or could not be verified for AUD Only Product/),
    ).toBeInTheDocument();
    expect(mocks.createClientContractFromWizard).not.toHaveBeenCalled();

    // Resolve the lookup to avoid dangling promise warnings.
    resolvePending?.({ 'svc-aud-only': 20000 });
  });

  it('blocks Finish Setup on Review for a resumed draft whose product loses its override before returning to Review', async () => {
    await openAtProductsStep(
      baseDraft({
        currency_code: 'NZD',
        product_services: [
          { service_id: 'svc-unpriced', service_name: 'Unpriced Product', quantity: 1, custom_rate: 5000 },
        ],
      }),
    );

    // Advance to Review (step 5) while override is set.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-hourly');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-usage');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('step-review');

    // Revisit Products, clear the override, then jump straight back to Review via the progress bar.
    fireEvent.click(document.getElementById('wizard-progress-revisit-3')!);
    await screen.findByRole('button', { name: 'Add product' });
    fireEvent.change(document.getElementById('product-rate-0')!, { target: { value: '' } });

    fireEvent.click(document.getElementById('wizard-progress-revisit-6')!);
    await screen.findByTestId('step-review');

    fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    expect(
      await screen.findByText(/No NZD catalog price or unit price override for Unpriced Product/),
    ).toBeInTheDocument();
    expect(mocks.createClientContractFromWizard).not.toHaveBeenCalled();
  });

  it('still allows Save as Draft when a product has no catalog price and no override', async () => {
    await openAtProductsStep(
      baseDraft({
        currency_code: 'NZD',
        product_services: [{ service_id: 'svc-unpriced', service_name: 'Unpriced Product', quantity: 1 }],
      }),
    );

    await waitFor(() => expect(screen.getByText(RED_ALERT)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }));

    await waitFor(() =>
      expect(mocks.createClientContractFromWizard).toHaveBeenCalledWith(
        expect.objectContaining({
          currency_code: 'NZD',
          product_services: [expect.objectContaining({ service_id: 'svc-unpriced', quantity: 1 })],
        }),
        { isDraft: true },
      ),
    );
  });
});
