/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

(globalThis as unknown as { React?: typeof React }).React = React;

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? _key,
  }),
  useFormatters: () => ({
    formatCurrency: (amount: number, currencyCode: string = 'USD') =>
      new Intl.NumberFormat('en-US', { style: 'currency', currency: currencyCode }).format(amount),
  }),
}));

import { PurchaseOrderSummaryBanner } from '../../../../../packages/billing/src/components/billing-dashboard/invoicing/PurchaseOrderSummaryBanner';

describe('PurchaseOrderSummaryBanner', () => {
  it('T009: invoice metadata displays invoice-level PO number and PO summary (authorized/consumed/remaining)', () => {
    render(
      <PurchaseOrderSummaryBanner
        currencyCode="USD"
        poSummary={{
          po_number: 'PO-123',
          po_amount_cents: 10000,
          consumed_cents: 4000,
          remaining_cents: 6000,
        } as any}
      />
    );

    expect(screen.getByText('PO number')).toBeInTheDocument();
    expect(screen.getByText('PO-123')).toBeInTheDocument();
    expect(screen.getByText('PO authorized')).toBeInTheDocument();
    expect(screen.getByText('PO consumed (finalized)')).toBeInTheDocument();
    expect(screen.getByText('PO remaining')).toBeInTheDocument();

    expect(screen.getByText('$100.00')).toBeInTheDocument();
    expect(screen.getByText('$40.00')).toBeInTheDocument();
    expect(screen.getByText('$60.00')).toBeInTheDocument();
  });
});
