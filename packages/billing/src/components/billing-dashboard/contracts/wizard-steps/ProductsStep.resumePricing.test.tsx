// @vitest-environment jsdom
//
// Regression coverage for resuming a saved contract wizard draft on the
// Products step in a configured non-USD currency: catalog prices hydrate
// asynchronously via useProductCatalogRates without flashing false missing-price
// or cannot-be-billed alerts, genuinely missing catalog rates still alert in
// the contract currency, and explicit overrides (including 0) suppress the
// cannot-be-billed alert.

import React, { useState } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  getServiceCatalogRatesForCurrency: vi.fn(),
  getServiceCatalogCostInfo: vi.fn(),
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
  getServiceCatalogRatesForCurrency: actionMocks.getServiceCatalogRatesForCurrency,
  getServiceCatalogCostInfo: actionMocks.getServiceCatalogCostInfo,
}));

const translate = (key: string, options?: Record<string, unknown>) => {
  let value = String(options?.defaultValue ?? key);
  for (const [name, replacement] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    value = value.replaceAll(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate }),
  useOptionalI18n: () => null,
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    money: (cents: number, currency: string) => `${currency} ${(cents / 100).toFixed(2)}`,
  }),
}));

vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core')>()),
  getCurrencySymbol: (currencyCode?: string) => currencyCode ?? '',
}));

vi.mock('../ServiceCatalogPicker', () => ({
  ServiceCatalogPicker: ({
    id,
    selectedLabel,
    currencyCode,
  }: {
    id: string;
    selectedLabel?: string;
    currencyCode?: string;
  }) => (
    <div data-testid={id} data-currency-code={currencyCode ?? ''}>
      <span>{selectedLabel}</span>
    </div>
  ),
}));

import { ProductsStep } from './ProductsStep';
import { resetProductCatalogRatesCache } from '../../../../hooks/useProductCatalogRates';
import type { ContractWizardData } from '../ContractWizard';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ResumedProductsHarness({
  currencyCode,
  products,
}: {
  currencyCode: string;
  products: ContractWizardData['product_services'];
}) {
  const [data, setData] = useState<ContractWizardData>(
    () =>
      ({
        contract_id: 'draft-contract-1',
        is_draft: true,
        currency_code: currencyCode,
        product_services: products,
      }) as ContractWizardData,
  );

  return (
    <ProductsStep
      data={data}
      updateData={(patch) => setData((prev) => ({ ...prev, ...patch }))}
    />
  );
}

const CANNOT_BE_BILLED = /cannot be billed/i;
const NO_DEFAULT_PRICE = /no default price and no override/i;

describe('ProductsStep draft resume pricing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProductCatalogRatesCache();
  });

  afterEach(() => {
    cleanup();
  });

  it('hydrates and reloads a resumed non-USD catalog-priced product without false alerts', async () => {
    const ratesDeferred = createDeferred<Record<string, number | null>>();
    const costDeferred = createDeferred<{
      canViewCost: boolean;
      items: Record<string, { default_rate: number | null; cost: number | null; cost_currency: string | null }>;
    }>();

    actionMocks.getServiceCatalogRatesForCurrency.mockReturnValueOnce(ratesDeferred.promise);
    actionMocks.getServiceCatalogCostInfo.mockReturnValueOnce(costDeferred.promise);

    const resumedProducts: ContractWizardData['product_services'] = [
      {
        service_id: 'prod-eur-1',
        service_name: 'Managed Firewall',
        quantity: 2,
        custom_rate: undefined,
      },
    ];

    const firstMount = render(
      <ResumedProductsHarness currencyCode="EUR" products={resumedProducts} />,
    );

    // While the catalog lookup is in flight on a cold cache, neither alert flashes.
    expect(screen.queryByTestId('product-catalog-price-0')).toBeNull();
    expect(screen.queryByText(/No EUR price in the catalog/i)).toBeNull();
    expect(screen.queryByText(CANNOT_BE_BILLED)).toBeNull();
    expect(screen.queryByText(NO_DEFAULT_PRICE)).toBeNull();

    await act(async () => {
      ratesDeferred.resolve({ 'prod-eur-1': 14900 });
      costDeferred.resolve({
        canViewCost: false,
        items: {
          'prod-eur-1': { default_rate: null, cost: null, cost_currency: null },
        },
      });
      await Promise.all([ratesDeferred.promise, costDeferred.promise]);
    });

    await waitFor(() => {
      expect(screen.getByTestId('product-catalog-price-0').textContent).toBe(
        'Catalog price in EUR: EUR 149.00',
      );
    });
    expect(actionMocks.getServiceCatalogRatesForCurrency).toHaveBeenCalledWith(
      ['prod-eur-1'],
      'EUR',
    );
    expect(screen.queryByText(/No EUR price in the catalog/i)).toBeNull();
    expect(screen.queryByText(CANNOT_BE_BILLED)).toBeNull();
    expect(screen.queryByText(NO_DEFAULT_PRICE)).toBeNull();
    expect((document.getElementById('product-rate-0') as HTMLInputElement).value).toBe('');

    firstMount.unmount();
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValueOnce({ 'prod-eur-1': 16900 });
    actionMocks.getServiceCatalogCostInfo.mockResolvedValueOnce({
      canViewCost: false,
      items: { 'prod-eur-1': { default_rate: null, cost: null, cost_currency: null } },
    });
    render(<ResumedProductsHarness currencyCode="EUR" products={resumedProducts} />);

    expect(screen.queryByTestId('product-catalog-price-0')).toBeNull();
    expect((await screen.findByTestId('product-catalog-price-0')).textContent).toBe(
      'Catalog price in EUR: EUR 169.00',
    );
    expect(screen.queryByText(/No EUR price in the catalog/i)).toBeNull();
    expect(screen.queryByText(CANNOT_BE_BILLED)).toBeNull();
    expect(screen.queryByText(NO_DEFAULT_PRICE)).toBeNull();
  });

  it('alerts in the configured non-USD currency when a resumed product has a resolved null catalog rate and no override', async () => {
    const ratesDeferred = createDeferred<Record<string, number | null>>();
    const costDeferred = createDeferred<{
      canViewCost: boolean;
      items: Record<string, { default_rate: number | null; cost: number | null; cost_currency: string | null }>;
    }>();

    actionMocks.getServiceCatalogRatesForCurrency.mockReturnValueOnce(ratesDeferred.promise);
    actionMocks.getServiceCatalogCostInfo.mockReturnValueOnce(costDeferred.promise);

    render(
      <ResumedProductsHarness
        currencyCode="CAD"
        products={[
          {
            service_id: 'prod-cad-missing',
            service_name: 'Unpriced Endpoint License',
            quantity: 5,
            custom_rate: undefined,
          },
        ]}
      />,
    );

    // Still silent before lookup resolves.
    expect(screen.queryByText(/No CAD price in the catalog/i)).toBeNull();
    expect(screen.queryByText(CANNOT_BE_BILLED)).toBeNull();

    await act(async () => {
      ratesDeferred.resolve({ 'prod-cad-missing': null });
      costDeferred.resolve({
        canViewCost: false,
        items: {
          'prod-cad-missing': { default_rate: null, cost: null, cost_currency: null },
        },
      });
      await Promise.all([ratesDeferred.promise, costDeferred.promise]);
    });

    await waitFor(() => {
      expect(
        screen.getByText('No CAD price in the catalog. Enter a unit price.'),
      ).not.toBeNull();
    });
    expect(actionMocks.getServiceCatalogRatesForCurrency).toHaveBeenCalledWith(
      ['prod-cad-missing'],
      'CAD',
    );
    expect(screen.queryByTestId('product-catalog-price-0')).toBeNull();
    expect(
      screen.getByText(
        'This product has no default price and no override. It cannot be billed until you enter a unit price.',
      ),
    ).not.toBeNull();
  });

  it('suppresses both missing-price messages when resumed products carry explicit overrides (positive and 0) despite null catalog rates', async () => {
    actionMocks.getServiceCatalogRatesForCurrency.mockResolvedValue({
      'prod-override-pos': null,
      'prod-override-zero': null,
      'prod-catalog': 14900,
    });
    actionMocks.getServiceCatalogCostInfo.mockResolvedValue({
      canViewCost: false,
      items: {
        'prod-override-pos': { default_rate: null, cost: null, cost_currency: null },
        'prod-override-zero': { default_rate: null, cost: null, cost_currency: null },
        'prod-catalog': { default_rate: null, cost: null, cost_currency: null },
      },
    });

    render(
      <ResumedProductsHarness
        currencyCode="EUR"
        products={[
          {
            service_id: 'prod-override-pos',
            service_name: 'Custom Router',
            quantity: 1,
            custom_rate: 2500,
          },
          {
            service_id: 'prod-override-zero',
            service_name: 'Complimentary Onboarding Kit',
            quantity: 3,
            custom_rate: 0,
          },
          {
            service_id: 'prod-catalog',
            service_name: 'Catalog Router',
            quantity: 1,
            custom_rate: undefined,
          },
        ]}
      />,
    );

    // A priced row in the same lookup proves the catalog response has rendered.
    expect((await screen.findByTestId('product-catalog-price-2')).textContent).toBe(
      'Catalog price in EUR: EUR 149.00',
    );
    expect(screen.queryAllByText(/No EUR price in the catalog/i)).toHaveLength(0);
    expect(actionMocks.getServiceCatalogRatesForCurrency).toHaveBeenCalledWith(
      ['prod-catalog', 'prod-override-pos', 'prod-override-zero'],
      'EUR',
    );
    expect(screen.queryByText(CANNOT_BE_BILLED)).toBeNull();
    expect(screen.queryByText(NO_DEFAULT_PRICE)).toBeNull();
    expect((document.getElementById('product-rate-0') as HTMLInputElement).value).toBe('25.00');
    expect((document.getElementById('product-rate-1') as HTMLInputElement).value).toBe('0.00');
  });
});
