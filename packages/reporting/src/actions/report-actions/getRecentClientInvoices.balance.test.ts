/**
 * What the client's Billing Dashboard tab says is still owed on an invoice.
 *
 * This is the fifth reader of the same AR fact as the AR aging report, the
 * client command centre's AR card, the per-profile AR summary and the REST
 * aging endpoint, and both tabs of the client page are read side by side — so a
 * refunded invoice showing "nothing due" here while the AR card next door shows
 * it owed is a defect the user sees, not an internal inconsistency.
 *
 * No database: the rows the join would return are stubbed, so the money rule
 * itself is under test.
 */
import { describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

const createTenantKnexMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) =>
    fn(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: '11111111-1111-1111-1111-111111111111' },
      ...args,
    ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async () => true,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  resolveEffectiveTimeZone: async () => 'America/New_York',
  localDateForInstant: () => '2026-12-06',
  withTransaction: async (db: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(db),
  tenantDb: () => {
    throw new Error('internal callers must not take the portal path');
  },
}));

vi.mock('../../lib/reports/clientScope/reportClientScope', () => ({
  resolveReportClientScope: async () => ({ narrowed: false, permitsClient: async () => true }),
}));

import { getRecentClientInvoices } from './getRecentClientInvoices';

/** `total_amount`, `credit_applied` and `paid_amount` in cents, as the join returns them. */
const INVOICE_ROWS = [
  // Paid in full, then refunded: the original 'completed' row and a NEGATIVE
  // 'refunded' row net to zero paid, so the full amount is owed again.
  {
    invoice_id: 'inv-refunded',
    invoice_number: 'INV-001',
    invoice_date: '2026-01-01',
    due_date: '2026-01-31',
    total_amount: 10000,
    credit_applied: 0,
    status: 'sent',
    currency_code: 'USD',
    finalized_at: '2026-01-01T00:00:00.000Z',
    paid_amount: 0,
  },
  // Half paid.
  {
    invoice_id: 'inv-partial',
    invoice_number: 'INV-002',
    invoice_date: '2026-01-02',
    due_date: '2026-02-01',
    total_amount: 10000,
    credit_applied: 0,
    status: 'sent',
    currency_code: 'USD',
    finalized_at: '2026-01-02T00:00:00.000Z',
    paid_amount: 4000,
  },
  // Voided: void keeps finalized_at and the gross total, so the arithmetic alone
  // would bill the client for it.
  {
    invoice_id: 'inv-voided',
    invoice_number: 'INV-003',
    invoice_date: '2026-01-03',
    due_date: '2026-02-02',
    total_amount: 25000,
    credit_applied: 0,
    status: 'cancelled',
    currency_code: 'USD',
    finalized_at: '2026-01-03T00:00:00.000Z',
    paid_amount: null,
  },
  // Older spelling of the same void.
  {
    invoice_id: 'inv-void-legacy',
    invoice_number: 'INV-004',
    invoice_date: '2026-01-04',
    due_date: '2026-02-03',
    total_amount: 7000,
    credit_applied: 0,
    status: 'Voided',
    currency_code: 'USD',
    finalized_at: '2026-01-04T00:00:00.000Z',
    paid_amount: null,
  },
  // Not finalized: nothing is owed yet.
  {
    invoice_id: 'inv-draft',
    invoice_number: 'INV-005',
    invoice_date: '2026-01-05',
    due_date: '2026-02-04',
    total_amount: 3000,
    credit_applied: 0,
    status: 'draft',
    currency_code: 'USD',
    finalized_at: null,
    paid_amount: null,
  },
  // A credit covering the whole invoice: owed, but nothing left to collect.
  {
    invoice_id: 'inv-credited',
    invoice_number: 'INV-006',
    invoice_date: '2026-01-06',
    due_date: '2026-02-05',
    total_amount: 5000,
    credit_applied: 5000,
    status: 'sent',
    currency_code: 'USD',
    finalized_at: '2026-01-06T00:00:00.000Z',
    paid_amount: null,
  },
  // Partly paid, then marked paid by webhook, which records no payment row.
  {
    invoice_id: 'inv-webhook-paid',
    invoice_number: 'INV-007',
    invoice_date: '2026-01-07',
    due_date: '2026-02-06',
    total_amount: 9000,
    credit_applied: 0,
    status: 'paid',
    currency_code: 'USD',
    finalized_at: '2026-01-07T00:00:00.000Z',
    paid_amount: 2000,
  },
];

async function balancesByInvoiceNumber(): Promise<Record<string, number | null>> {
  const knex = knexFactory({ client: 'pg' });
  (knex.client as any).runner = (builder: any) => ({
    run: async () => (builder.toSQL().sql.includes('from "invoices" as "i"') ? INVOICE_ROWS : []),
  });
  createTenantKnexMock.mockResolvedValue({ knex });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});

  const result = await getRecentClientInvoices({ clientId: '22222222-2222-2222-2222-222222222222' });
  log.mockRestore();

  expect(Array.isArray(result)).toBe(true);
  return Object.fromEntries((result as any[]).map((row) => [row.invoice_number, row.balance_due]));
}

describe('getRecentClientInvoices balance due', () => {
  it('owes the money back when a payment was refunded', async () => {
    const balances = await balancesByInvoiceNumber();
    expect(balances['INV-001']).toBe(10000);
    expect(balances['INV-002']).toBe(6000);
  });

  it('shows nothing due on a voided invoice, however the void is spelled', async () => {
    const balances = await balancesByInvoiceNumber();
    expect(balances['INV-003']).toBeNull();
    expect(balances['INV-004']).toBeNull();
  });

  it('shows nothing due on a draft and zero once a credit covers the invoice', async () => {
    const balances = await balancesByInvoiceNumber();
    expect(balances['INV-005']).toBeNull();
    expect(balances['INV-006']).toBe(0);
  });

  it('shows nothing left to pay on an invoice marked paid without a payment row', async () => {
    const balances = await balancesByInvoiceNumber();
    expect(balances['INV-007']).toBe(0);
  });
});
