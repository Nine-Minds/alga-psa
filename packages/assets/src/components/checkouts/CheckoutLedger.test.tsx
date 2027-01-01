/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ list: vi.fn(), exp: vi.fn(), download: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../../actions/checkoutLedgerActions', () => ({
  listCheckoutLedger: (...a: unknown[]) => h.list(...a),
  exportCheckoutLedger: (...a: unknown[]) => h.exp(...a),
}));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/csv', async (orig) => ({ ...(await orig<typeof import('@alga-psa/ui/lib/csv')>()), downloadCsv: (d: unknown) => h.download(d) }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, onSelect }: any) => <button id={id} type="button" onClick={() => onSelect('11111111-1111-4111-8111-111111111111')}>client-picker</button>,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, onChange }: any) => <button id={id} type="button" onClick={() => onChange(new Date(2026, 10, 1))}>date</button>,
}));
vi.mock('@alga-psa/ui', () => ({ useContactDrawer: () => null, useClientDrawer: () => null }));
vi.mock('swr', async (orig) => orig());
const stableT = (key: string, o?: Record<string, unknown>) => {
  let text = String(o?.defaultValue ?? key);
  for (const [n, v] of Object.entries(o ?? {})) if (n !== 'defaultValue') text = text.replace(`{{${n}}}`, String(v));
  return text;
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: stableT }),
}));
vi.mock('next/link', () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));

import { CheckoutLedger } from './CheckoutLedger';

const row = (over: Record<string, unknown> = {}) => ({
  checkout_id: 'co-1', item_kind: 'asset', item_id: 'as-1', item_name: 'Laptop 14', quantity: 1,
  holder_kind: 'contact', holder_id: 'h-1', holder_name: 'Ada Lovelace', holder_client_id: null,
  client_id: 'c-1', client_name: 'Acme Corp', checked_out_at: '2026-11-01T10:00:00.000Z', checked_out_by_name: 'Dee Dispatcher',
  expected_checkin_at: '2026-11-05T00:00:00.000Z', checked_in_at: null, checkout_note: 'Spare', source: 'manual',
  state: 'open', acceptance_state: 'pending', is_overdue: true, ...over,
});

function renderLedger() {
  return render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><CheckoutLedger /></SWRConfig>);
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('CheckoutLedger (F068 / F069)', () => {
  beforeEach(() => {
    h.list.mockReset().mockResolvedValue({ rows: [row()], total: 1, page: 1, limit: 25 });
    h.exp.mockReset().mockResolvedValue({ rows: [], total: 0, truncated: false, cap: 5000 });
    h.download.mockReset();
  });
  afterEach(() => cleanup());

  it('renders every filter, the column headers and the row names (no ids)', async () => {
    renderLedger();
    await screen.findByText('Laptop 14');
    for (const id of ['item-kind', 'holder-kind', 'client-id', 'status', 'acceptance', 'from', 'to']) {
      expect(document.getElementById(`checkout-ledger-filter-${id}`)).not.toBeNull();
    }
    expect(document.getElementById('checkout-ledger-export')).not.toBeNull();
    for (const header of ['Item', 'Holder', 'Client', 'Checked out', 'Due', 'Checked in', 'Acceptance', 'Source', 'Note']) {
      expect(screen.getAllByText(header).length).toBeGreaterThan(0);
    }
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Acme Corp')).toBeInTheDocument();
    expect(document.getElementById('checkout-ledger-overdue-co-1')).not.toBeNull();
    expect(document.getElementById('checkout-ledger-item-co-1')).toHaveAttribute('href', '/msp/assets/as-1');
    expect(document.body.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('shows the empty state', async () => {
    h.list.mockResolvedValue({ rows: [], total: 0, page: 1, limit: 25 });
    renderLedger();
    expect(await screen.findByText('No checkouts have been recorded yet.')).toBeInTheDocument();
  });

  it('sends the chosen filters to the action', async () => {
    renderLedger();
    await screen.findByText('Laptop 14');
    fireEvent.click(document.getElementById('checkout-ledger-filter-client-id')!);
    await waitFor(() => expect(h.list).toHaveBeenLastCalledWith(expect.objectContaining({ client_id: '11111111-1111-4111-8111-111111111111', page: 1 })));
    fireEvent.click(document.getElementById('checkout-ledger-filter-from')!);
    await waitFor(() => expect(h.list).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-11-01' })));
  });

  it('exports the filtered set as a CSV through the export action', async () => {
    h.exp.mockResolvedValue({ rows: [{ item_kind: 'asset', item_name: 'Laptop 14', quantity: 1, holder_kind: 'contact', holder_name: 'Ada Lovelace', client_name: 'Acme Corp', checked_out_at: '2026-11-01T10:00:00.000Z', checked_out_by_name: null, expected_checkin_at: null, checked_in_at: null, state: 'open', acceptance_state: 'not_required', source: 'manual', checkout_note: null, is_overdue: false }], total: 1, truncated: false, cap: 5000 });
    renderLedger();
    await screen.findByText('Laptop 14');
    fireEvent.click(document.getElementById('checkout-ledger-filter-client-id')!);
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
    fireEvent.click(document.getElementById('checkout-ledger-export')!);
    await waitFor(() => expect(h.download).toHaveBeenCalledTimes(1));
    expect(h.exp).toHaveBeenCalledWith(expect.objectContaining({ client_id: '11111111-1111-4111-8111-111111111111' }));
    const doc = h.download.mock.calls[0][0];
    expect(doc.filename).toMatch(/^checkouts-\d{4}-\d{2}-\d{2}$/);
    expect(doc.sections[0].rows[0]).toContain('Laptop 14');
  });
});
