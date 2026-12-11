// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import InvoiceHistorySection from './InvoiceHistorySection';

const historyMock = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/billing/actions/invoiceHistoryActions', () => ({ getInvoiceHistory: historyMock }));

const base = {
  user_id: null, actor_name: null, timestamp: '2026-12-10T10:00:00Z', invoice_number: 'INV-1',
  before: { status: 'sent', finalized_at: '2026-12-09' }, after: { status: 'sent', finalized_at: '2026-12-09' },
};

describe('InvoiceHistorySection tax-change record', () => {
  afterEach(() => cleanup());

  it('T080: shows "Tax updated from Xero: $X → $Y" for an external tax refresh', async () => {
    historyMock.mockResolvedValue([
      { ...base, audit_id: 'a1', operation: 'invoice_finalized', tax_change: null,
        before: { status: 'draft', finalized_at: null } },
      { ...base, audit_id: 'a2', operation: 'invoice_tax_refreshed_external',
        tax_change: { adapterType: 'xero', fromTax: 500, toTax: 250, currencyCode: 'USD', source: 'scheduled' } },
    ]);
    render(<InvoiceHistorySection invoiceId="inv-1" />);
    const record = await screen.findByText('Tax updated from Xero: $5.00 → $2.50');
    expect(record.id).toBe('invoice-history-tax-change-a2');
    expect(screen.getByText('Tax updated')).toBeTruthy();
    // Lifecycle rows keep their status change.
    expect(document.getElementById('invoice-history-a1')?.textContent).toContain('draft → sent');
  });

  it('T080b: names the accepting user and formats the invoice currency', async () => {
    historyMock.mockResolvedValue([
      { ...base, audit_id: 'a3', operation: 'invoice_tax_refreshed_external', user_id: 'u1', actor_name: 'Pat Finance',
        tax_change: { adapterType: 'xero', fromTax: 0, toTax: 1234, currencyCode: 'EUR', source: 'accepted' } },
    ]);
    render(<InvoiceHistorySection invoiceId="inv-1" />);
    expect(await screen.findByText(/Tax updated from Xero: €0\.00 → €12\.34/)).toBeTruthy();
    expect(screen.getByText(/Pat Finance/)).toBeTruthy();
  });
});
