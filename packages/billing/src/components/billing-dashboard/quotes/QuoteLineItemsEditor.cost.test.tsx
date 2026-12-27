// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import QuoteLineItemsEditor from './QuoteLineItemsEditor';
import { createCustomDraftQuoteItem } from './quoteLineItemDraft';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options: { defaultValue?: string } = {}) => options.defaultValue ?? key,
  }),
  useFormatters: () => ({ formatCurrency: (value: number) => value.toFixed(2) }),
}));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [],
  useFormatBillingFrequency: () => () => '',
}));
vi.mock('@alga-psa/billing/actions/unitOfMeasureActions', () => ({
  listTenantUnitsOfMeasure: vi.fn(async () => []),
  registerTenantUnitOfMeasure: vi.fn(),
}));
vi.mock('../contracts/ServiceCatalogPicker', () => ({ default: () => null }));

afterEach(cleanup);

it('renders product prices without showing markup for a hidden cost snapshot', () => {
  const line = {
    ...createCustomDraftQuoteItem({ description: 'Switch' }),
    service_id: 'product', service_item_kind: 'product' as const, unit_price: 150,
  };
  const { rerender } = render(<QuoteLineItemsEditor items={[line]} currencyCode="USD" onChange={vi.fn()} />);
  expect(screen.queryByText(/markup/i)).toBeNull();
  expect(screen.getAllByText('1.50').length).toBeGreaterThan(0);
  rerender(<QuoteLineItemsEditor items={[{ ...line, cost: 100, cost_currency: 'USD' }]} currencyCode="USD" onChange={vi.fn()} />);
  expect(screen.getByText(/% markup/i)).toBeTruthy();
});
