/**
 * AR aging report against the real database.
 *
 * The figures here were hand-checked against the seeded ledger before the
 * screen was built, which is the point of the suite: a receivables report is
 * read against a statement, so every number it shows has to be defensible.
 *
 * Covers the bucket boundaries (exactly 30 / 31 / 60 / 61 / 90 / 91 days past
 * due), the as-of date moving an invoice between buckets and excluding a
 * payment recorded later, partial and fully-paid invoices, currencies never
 * summed together, the permission and tier rules, and the corrected REST aging
 * endpoint reading the same definition of "outstanding".
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

import { createBillingProfile } from '../../../../test-utils/billingProfileTestHelpers';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

let currentUser: any = null;
let mockDb: Knex;
let mockTenant: string;
/** Permissions the signed-in user holds, as `resource.action`. */
let grantedPermissions = new Set<string>(['reports.read', 'billing.read', 'financial.read']);
let tenantTier = 'pro';

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: any) => async (...args: any[]) => {
    if (!currentUser) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(currentUser.tenant, () =>
      action(currentUser, { tenant: currentUser.tenant }, ...args));
  };
  return {
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => ({ user: currentUser }),
    hasPermission: async (_user: any, resource: string, action: string) =>
      grantedPermissions.has(`${resource}.${action}`),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
    grantedPermissions.has(`${resource}.${action}`)),
}));

// The report's access rule is the catalog entry, asserted by `assertReportAccess`. Two of its inputs are
// not this suite's subject: the product principal (a lookup this seed has no row for) and the edition
// flag, which is what decides whether the plan floor is enforced at all. Both are supplied so the rule
// under test here is the real one — permissions, internal-only, tier and client scope — against real rows.
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa' })),
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isEnterprise: true,
}));

vi.mock('@alga-psa/licensing', () => ({
  resolveTenantTier: vi.fn(async () => tenantTier),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: mockDb, tenant: mockTenant })),
  };
});

vi.mock('server/src/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async (_context: any, resource: string, action: string) =>
    grantedPermissions.has(`${resource}.${action}`)),
}));

const DAY_MS = 86_400_000;
/** The as-of day every expectation is written against. */
const AS_OF = '2026-06-30';
const AS_OF_MS = Date.parse(`${AS_OF}T00:00:00Z`);

/** A due date exactly `days` past due as of AS_OF. */
const dueDaysPastDue = (days: number): string =>
  new Date(AS_OF_MS - days * DAY_MS).toISOString().slice(0, 10);

describe('AR aging report (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let userId: string;
  let historyClient: string;
  let historyProfile: string;
  let clientA: string;
  let clientB: string;
  let clientC: string;
  /** Holds the invoices finalized without a `finalized_at` stamp. */
  let clientD: string;
  /** A user a published bundle limits to clients A and B. */
  let restrictedUserId: string;
  let getArAgingReport: any;
  let FinancialService: typeof import('server/src/lib/api/services/FinancialService').FinancialService;
  let currencyProfile: string;

  const invoiceIds: Record<string, string> = {};

  async function seedInvoice(options: {
    key: string;
    clientId: string;
    /** `invoices.due_date` is NOT NULL in the schema, so every seeded invoice has one. */
    daysPastDue: number;
    total: number;
    credit?: number;
    currency?: string;
    finalized?: boolean;
    finalizedAt?: string;
    invoiceDate?: string;
    prepayment?: boolean;
    status?: string;
  }): Promise<string> {
    const invoiceId = randomUUID();
    invoiceIds[options.key] = invoiceId;
    await tenantDb(db, tenantId).table('invoices').insert({
      tenant: tenantId,
      invoice_id: invoiceId,
      client_id: options.clientId,
      invoice_number: `AR-${options.key}`,
      invoice_date: options.invoiceDate ?? '2026-01-01T00:00:00Z',
      due_date: dueDaysPastDue(options.daysPastDue),
      subtotal: options.total,
      tax: 0,
      total_amount: options.total,
      credit_applied: options.credit ?? 0,
      status: options.status ?? 'sent',
      currency_code: options.currency ?? 'USD',
      is_prepayment: options.prepayment ?? false,
      finalized_at: options.finalized === false ? null : (options.finalizedAt ?? '2026-01-02T00:00:00Z'),
      billing_profile_id: null,
    });
    return invoiceId;
  }

  async function seedPayment(invoiceKey: string, amount: number, paymentDate: string | null, status = 'completed') {
    await tenantDb(db, tenantId).table('invoice_payments').insert({
      tenant: tenantId,
      payment_id: randomUUID(),
      invoice_id: invoiceIds[invoiceKey],
      amount,
      payment_method: 'check',
      payment_date: paymentDate,
      status,
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    mockDb = db;
    tenantId = await createTenant(db, 'AR aging report tenant');
    mockTenant = tenantId;
    userId = await createUser(db, tenantId, {
      email: `ar-aging-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Ada',
      last_name: 'Receivable',
      user_type: 'internal',
    });
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };

    const scopedDb = tenantDb(db, tenantId);
    clientA = randomUUID();
    clientB = randomUUID();
    clientC = randomUUID();
    clientD = randomUUID();
    await scopedDb.table('clients').insert([
      { tenant: tenantId, client_id: clientA, client_name: 'Aging Client A' },
      { tenant: tenantId, client_id: clientB, client_name: 'Aging Client B' },
      { tenant: tenantId, client_id: clientC, client_name: 'Aging Client C' },
      { tenant: tenantId, client_id: clientD, client_name: 'Aging Client D' },
    ]);

    // Client A: one invoice on each side of every bucket boundary.
    await seedInvoice({ key: 'a-current', clientId: clientA, daysPastDue: 0, total: 1000 });
    await seedInvoice({ key: 'a-not-due', clientId: clientA, daysPastDue: -5, total: 500 });
    await seedInvoice({ key: 'a-d30', clientId: clientA, daysPastDue: 30, total: 2000 });
    await seedInvoice({ key: 'a-d31', clientId: clientA, daysPastDue: 31, total: 3000 });
    await seedInvoice({ key: 'a-d60', clientId: clientA, daysPastDue: 60, total: 4000 });
    await seedInvoice({ key: 'a-d61', clientId: clientA, daysPastDue: 61, total: 5000 });
    await seedInvoice({ key: 'a-d90', clientId: clientA, daysPastDue: 90, total: 6000 });
    await seedInvoice({ key: 'a-d91', clientId: clientA, daysPastDue: 91, total: 7000 });

    // Client B: what reduces a balance, and what does not.
    await seedInvoice({ key: 'b-partial', clientId: clientB, daysPastDue: 10, total: 10000 });
    await seedPayment('b-partial', 2500, '2026-06-01T00:00:00Z');
    await seedPayment('b-partial', 1000, '2026-06-02T00:00:00Z', 'failed');
    await seedPayment('b-partial', 2000, '2026-06-02T00:00:00Z', 'pending');
    await seedPayment('b-partial', 3000, null);
    await seedPayment('b-partial', 4000, '2099-12-07T00:00:00Z');
    await seedInvoice({ key: 'b-settled', clientId: clientB, daysPastDue: 40, total: 5000 });
    await seedPayment('b-settled', 5000, '2026-06-02T00:00:00Z');
    await seedInvoice({ key: 'b-credited', clientId: clientB, daysPastDue: 40, total: 5000, credit: 4000 });
    // Paid, then refunded in full: the refund is a NEGATIVE row stamped
    // 'refunded' beside the original 'completed' one, so the money is owed
    // again. The product derives the invoice's own status the same way, which is
    // why this invoice reads `sent`/`overdue` again on the invoice screen.
    await seedInvoice({ key: 'b-refunded', clientId: clientB, daysPastDue: 70, total: 3000 });
    await seedPayment('b-refunded', 3000, '2026-06-03T00:00:00Z');
    await seedPayment('b-refunded', -3000, '2026-06-04T00:00:00Z', 'refunded');
    // Paid, then PARTLY reversed by the accounting sync: 4000 taken, 1500 handed
    // back, so 1500 is owed — not 0, and not the full 4000.
    await seedInvoice({ key: 'b-reversed-part', clientId: clientB, daysPastDue: 20, total: 4000 });
    await seedPayment('b-reversed-part', 4000, '2026-06-05T00:00:00Z');
    await seedPayment('b-reversed-part', -1500, '2026-06-06T00:00:00Z', 'reversed');
    // Refunded AFTER the as-of date: settled as of AS_OF, owed again later.
    await seedInvoice({ key: 'b-refunded-later', clientId: clientB, daysPastDue: 25, total: 6000 });
    await seedPayment('b-refunded-later', 6000, '2026-06-07T00:00:00Z');
    await seedPayment('b-refunded-later', -6000, '2026-07-20T00:00:00Z', 'refunded');
    await seedInvoice({ key: 'b-paid-later', clientId: clientB, daysPastDue: 15, total: 2000 });
    // Settled AFTER the as-of date: still outstanding as of AS_OF.
    await seedPayment('b-paid-later', 2000, '2026-07-05T00:00:00Z');
    // Draft (never finalized) and prepayment invoices are not receivables.
    await seedInvoice({ key: 'b-draft', clientId: clientB, daysPastDue: 50, total: 9999, finalized: false, status: 'draft' });
    await seedInvoice({ key: 'b-prepay', clientId: clientB, daysPastDue: 50, total: 8888, prepayment: true });
    // Finalized after the as-of date: not a receivable on that date.
    await seedInvoice({ key: 'b-future', clientId: clientB, daysPastDue: 1, total: 7777, finalizedAt: '2026-07-10T00:00:00Z' });

    // Client C: a second currency, which must never be added to client A's USD.
    await seedInvoice({ key: 'c-eur', clientId: clientC, daysPastDue: 45, total: 1500, currency: 'EUR' });
    await seedInvoice({ key: 'c-usd', clientId: clientC, daysPastDue: 45, total: 2500, currency: 'USD' });

    currencyProfile = await createBillingProfile({ db, tenantId }, clientC, 'Multi-currency');
    await scopedDb.table('invoices').where({ client_id: clientC }).update({ billing_profile_id: currencyProfile });

    // Client D: finalized invoices that carry NO `finalized_at` stamp. An
    // invoice can leave draft by a path that never stamped the column — an
    // import, a bulk status transition, a row older than the column — and is
    // owed exactly the same. Reading `finalized_at IS NOT NULL` as the whole
    // test dropped all three of these: the report said "No outstanding
    // balances" for a client whose own AR card, from the same invoices, showed
    // the money overdue.
    await seedInvoice({ key: 'd-unstamped-95', clientId: clientD, daysPastDue: 95, total: 5000, finalized: false, status: 'Unpaid' });
    await seedInvoice({ key: 'd-unstamped-sent', clientId: clientD, daysPastDue: 40, total: 10000, finalized: false, status: 'sent' });
    await seedInvoice({ key: 'd-unstamped-overdue', clientId: clientD, daysPastDue: 95, total: 7500, finalized: false, status: 'overdue' });
    // Unstamped and dated AFTER the as-of day: the as-of cut falls back to the
    // invoice date, so this one is not a receivable on 30 June.
    await seedInvoice({
      key: 'd-unstamped-later',
      clientId: clientD,
      daysPastDue: -20,
      total: 4444,
      finalized: false,
      status: 'sent',
      invoiceDate: '2026-07-10T00:00:00Z',
    });

    // A voided invoice. Voiding keeps finalized_at and the gross total and
    // zeroes credit_applied, and a void is refused once any payment exists, so
    // by the net-of-payments formula alone this looks exactly like an unpaid
    // bill — and would be dunned for, in print, at 6666.
    await seedInvoice({ key: 'a-voided', clientId: clientA, daysPastDue: 20, total: 6666, status: 'cancelled' });

    historyClient = randomUUID();
    await scopedDb.table('clients').insert({ tenant: tenantId, client_id: historyClient, client_name: 'AR history' });
    historyProfile = await createBillingProfile({ db, tenantId }, historyClient, 'History');
    const history = {
      tenant: tenantId, client_id: historyClient, billing_profile_id: historyProfile,
      invoice_date: '2026-08-01T12:00:00Z', finalized_at: '2026-08-01T12:00:00Z',
      due_date: '2026-08-02T01:00:00Z', subtotal: 20000, total_amount: 20000, tax: 0,
      credit_applied: 0, currency_code: 'USD',
    };
    const voidedId = randomUUID();
    await scopedDb.table('invoices').insert([
      { ...history, invoice_id: voidedId, invoice_number: 'AR-history', status: 'cancelled', is_prepayment: false },
      { ...history, invoice_id: randomUUID(), invoice_number: 'AR-prepay', status: 'sent', is_prepayment: true },
    ]);
    const txn = {
      tenant: tenantId, client_id: historyClient, billing_profile_id: historyProfile,
      invoice_id: voidedId, status: 'completed',
    };
    const applicationId = randomUUID();
    await scopedDb.table('transactions').insert([
      { ...txn, transaction_id: applicationId, type: 'credit_application', amount: -8000,
        created_at: '2026-08-04T01:00:00Z', metadata: {} },
      { ...txn, transaction_id: randomUUID(), type: 'credit_adjustment', amount: 8000,
        created_at: '2026-08-06T12:00:00Z', metadata: { reversal_of: applicationId } },
      { ...txn, transaction_id: randomUUID(), type: 'invoice_cancelled', amount: -20000,
        created_at: '2026-08-07T12:00:00Z', metadata: {} },
    ]);
    await scopedDb.table('credit_allocations').insert({
      tenant: tenantId, billing_profile_id: historyProfile, transaction_id: applicationId,
      invoice_id: voidedId, amount: 8000, created_at: '2026-08-04T01:00:00Z',
    });

    // A client-restricted reader: a published bundle limits the `client`
    // resource to A and B, which is what both the report action and the REST
    // endpoint resolve their client scope from.
    restrictedUserId = await createUser(db, tenantId, {
      email: `ar-restricted-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Rhoda',
      last_name: 'Restricted',
      user_type: 'internal',
    });
    const bundle = await createAuthorizationBundle(db, {
      tenant: tenantId,
      name: `ar-clients-ab-${randomUUID().slice(0, 6)}`,
      actorUserId: userId,
    });
    await upsertBundleRule(db, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'client',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [clientA, clientB] },
      actorUserId: userId,
    });
    await publishBundleRevision(db as any, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: userId,
    });
    await createBundleAssignment(db, {
      tenant: tenantId,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: restrictedUserId,
      actorUserId: userId,
    });

    ({ getArAgingReport } = await import('@alga-psa/billing/actions/arAgingReportActions'));
    ({ FinancialService } = await import('server/src/lib/api/services/FinancialService'));
  }, 240_000);

  beforeEach(() => {
    grantedPermissions = new Set(['reports.read', 'billing.read', 'financial.read', 'financial_report.read']);
    tenantTier = 'pro';
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };
  });

  afterAll(async () => {
    await db?.destroy();
  });

  const usdSection = (report: any) => report.sections.find((section: any) => section.currencyCode === 'USD');
  const clientRow = (report: any, currency: string, clientId: string) =>
    report.sections
      .find((section: any) => section.currencyCode === currency)
      ?.clients.find((row: any) => row.clientId === clientId);

  it('ages each invoice into exactly one bucket, with the boundaries at 30/31, 60/61 and 90/91 days', async () => {
    const report = await getArAgingReport({ asOf: AS_OF });
    expect(report.asOf).toBe(AS_OF);

    const rowA = clientRow(report, 'USD', clientA);
    expect(rowA).toBeDefined();
    // current = due today (1000) + not yet due (500)
    expect(rowA.buckets).toEqual({
      current: 1500,
      d1To30: 2000,
      d31To60: 7000,
      d61To90: 11000,
      d90Plus: 7000,
    });
    expect(rowA.total).toBe(28500);
    expect(rowA.invoiceCount).toBe(8);
    // The parts sum to the whole — a breakdown that disagreed with the total
    // would leave a collector with no way to tell which number is wrong.
    expect(Object.values(rowA.buckets).reduce((sum: number, value: any) => sum + value, 0)).toBe(rowA.total);
  });

  it('nets applied credit and payments, and puts refunded money back on the balance', async () => {
    const report = await getArAgingReport({ asOf: AS_OF });
    const rowB = clientRow(report, 'USD', clientB);

    // 1-30:  partial 10000 - 2500 paid = 7500
    //      + reversed-part 4000 - (4000 paid - 1500 reversed) = 1500
    //      + paid-later 2000 (its payment lands after the as-of date) = 11000
    // 31-60: credited 5000 - 4000 = 1000
    // 61-90: refunded 3000 - (3000 paid - 3000 refunded) = 3000
    // refunded-later is settled as of this date: its refund is dated in July.
    expect(rowB.buckets).toEqual({
      current: 0,
      d1To30: 11000,
      d31To60: 1000,
      d61To90: 3000,
      d90Plus: 0,
    });
    expect(rowB.total).toBe(15000);

    // The full refund did not merely reduce the credit taken — it restored the
    // whole balance, which is what a status filter on the payment rows hid.
    const refunded = rowB.invoices.find((invoice: any) => invoice.invoiceNumber === 'AR-b-refunded');
    expect(refunded.balance).toBe(3000);
    const partlyReversed = rowB.invoices.find((invoice: any) => invoice.invoiceNumber === 'AR-b-reversed-part');
    expect(partlyReversed.balance).toBe(1500);
    expect(rowB.invoices.map((invoice: any) => invoice.invoiceNumber)).not.toContain('AR-b-refunded-later');

    const numbers = rowB.invoices.map((invoice: any) => invoice.invoiceNumber);
    // Fully settled, draft, prepayment and not-yet-finalized invoices are not receivables.
    expect(numbers).not.toContain('AR-b-settled');
    expect(numbers).not.toContain('AR-b-draft');
    expect(numbers).not.toContain('AR-b-prepay');
    expect(numbers).not.toContain('AR-b-future');
  });

  it('keeps currencies in their own sections and never totals them together', async () => {
    const report = await getArAgingReport({ asOf: AS_OF });
    const currencies = report.sections.map((section: any) => section.currencyCode);
    expect(currencies).toEqual(['EUR', 'USD']);

    const eur = report.sections.find((section: any) => section.currencyCode === 'EUR');
    expect(eur.total).toBe(1500);
    expect(eur.clients).toHaveLength(1);
    expect(clientRow(report, 'USD', clientC).total).toBe(2500);
    // The USD section total is the sum of its own clients only.
    expect(usdSection(report).total).toBe(28500 + 15000 + 2500 + 22500);
  });

  /**
   * The defect this pins, caught in the browser: a tenant whose finalized
   * invoices carry no `finalized_at` stamp — set by an import, a bulk status
   * transition, or written before the column existed — read as having no
   * receivables at all, on every as-of date, while the same client's command
   * centre AR card showed the balance overdue. "Finalized" is the product's own
   * rule, stamped OR no longer a draft, and all four AR readers now share it.
   */
  it('counts an invoice finalized without a finalized_at stamp', async () => {
    const report = await getArAgingReport({ asOf: AS_OF });
    const rowD = clientRow(report, 'USD', clientD);

    expect(rowD).toBeDefined();
    expect(rowD.buckets).toEqual({
      current: 0,
      d1To30: 0,
      d31To60: 10000,          // the 40-day 'sent' invoice
      d61To90: 0,
      d90Plus: 5000 + 7500,    // the two 95-day 'Unpaid' / 'overdue' invoices
    });
    expect(rowD.total).toBe(22500);
    expect(rowD.invoiceCount).toBe(3);
    // Unstamped is not draft: a draft is unstamped AND still `status = 'draft'`.
    expect(rowD.invoices.map((invoice: any) => invoice.invoiceNumber))
      .not.toContain('AR-d-unstamped-later');

    // The as-of cut uses the invoice date for an unstamped invoice, so the one
    // dated 10 July joins the report only once the as-of date reaches it.
    const later = await getArAgingReport({ asOf: '2026-07-31' });
    const rowDLater = clientRow(later, 'USD', clientD);
    const joined = rowDLater.invoices.find(
      (invoice: any) => invoice.invoiceNumber === 'AR-d-unstamped-later');
    expect(joined.balance).toBe(4444);
    expect(joined.bucket).toBe('d1To30');
  });

  it('moves an invoice between buckets as the as-of date moves, and excludes later payments', async () => {
    // One day later every invoice has aged exactly one day, and the four that
    // sat on a boundary have each crossed into the next column.
    const later = await getArAgingReport({ asOf: '2026-07-01' });
    const rowA = clientRow(later, 'USD', clientA);
    expect(rowA.buckets).toEqual({
      current: 500,          // still not due
      d1To30: 1000,          // was due on the as-of day
      d31To60: 2000 + 3000,  // the 30- and 31-day invoices
      d61To90: 4000 + 5000,  // the 60- and 61-day invoices
      d90Plus: 6000 + 7000,  // the 90- and 91-day invoices
    });

    // Earlier than every payment: the partially paid invoice shows its full balance.
    const earlier = await getArAgingReport({ asOf: '2026-05-31' });
    const rowB = clientRow(earlier, 'USD', clientB);
    const partial = rowB.invoices.find((invoice: any) => invoice.invoiceNumber === 'AR-b-partial');
    expect(partial.balance).toBe(10000);

    // On the later as-of date the payment has settled, so nothing is owed.
    const afterPayment = await getArAgingReport({ asOf: '2026-07-31' });
    const rowBAfter = clientRow(afterPayment, 'USD', clientB);
    expect(rowBAfter.invoices.map((invoice: any) => invoice.invoiceNumber)).not.toContain('AR-b-paid-later');

    // The as-of date cuts refunds the same way it cuts payments. This invoice
    // was paid on 7 June and refunded on 20 July, so it is absent from the
    // as-of-30-June report (asserted above) and owed in full again on the July
    // one — in 31–60 by then, because the clock never stopped running on the
    // original due date.
    const refundedLater = rowBAfter.invoices.find(
      (invoice: any) => invoice.invoiceNumber === 'AR-b-refunded-later');
    expect(refundedLater.balance).toBe(6000);
    expect(refundedLater.bucket).toBe('d31To60');
  });

  it('lists the open invoices behind a client row, oldest first, each in its own bucket', async () => {
    const report = await getArAgingReport({ asOf: AS_OF });
    const rowA = clientRow(report, 'USD', clientA);
    const days = rowA.invoices.map((invoice: any) => invoice.dueDate);
    expect([...days]).toEqual([...days].sort());
    const oldest = rowA.invoices[0];
    expect(oldest.invoiceNumber).toBe('AR-a-d91');
    expect(oldest.bucket).toBe('d90Plus');
    expect(oldest.balance).toBe(7000);
    expect(oldest.invoiceId).toBe(invoiceIds['a-d91']);
    // Every drill row carries the day it is due, as a calendar day.
    for (const invoice of rowA.invoices) {
      expect(invoice.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('refuses a reader without reports:read, without billing:read, a portal user, or a below-floor tier', async () => {
    grantedPermissions = new Set(['billing.read']);
    expect(await getArAgingReport({ asOf: AS_OF })).toMatchObject({ permissionError: expect.any(String) });

    grantedPermissions = new Set(['reports.read']);
    expect(await getArAgingReport({ asOf: AS_OF })).toMatchObject({ permissionError: expect.any(String) });

    grantedPermissions = new Set(['reports.read', 'billing.read']);
    currentUser = { user_id: userId, tenant: tenantId, user_type: 'client', roles: [] };
    expect(await getArAgingReport({ asOf: AS_OF })).toMatchObject({ permissionError: expect.any(String) });

    currentUser = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };
    tenantTier = 'essentials';
    expect(await getArAgingReport({ asOf: AS_OF })).toMatchObject({ permissionError: expect.any(String) });
  });

  /**
   * The defect this pins: a voided invoice keeps `finalized_at` and its gross
   * total, loses its applied credit, and cannot have payments (the void is
   * refused if any exist). Selecting on "finalized, non-prepayment, balance > 0"
   * alone therefore reports it at full value, with a drill link, as money owed.
   */
  it('leaves a voided invoice out: the business already agreed it is not owed', async () => {
    const report = await getArAgingReport({ asOf: AS_OF });
    const rowA = clientRow(report, 'USD', clientA);

    expect(rowA.invoices.map((invoice: any) => invoice.invoiceNumber)).not.toContain('AR-a-voided');
    // The 20-day-past-due void would have landed in 1–30 at 6666.
    expect(rowA.buckets.d1To30).toBe(2000);
    expect(rowA.total).toBe(28500);
  });

  it('shows a client-restricted reader only their own clients', async () => {
    currentUser = { user_id: restrictedUserId, tenant: tenantId, user_type: 'internal', roles: [] };
    const report = await getArAgingReport({ asOf: AS_OF });

    const clientIds = report.sections.flatMap((section: any) =>
      section.clients.map((entry: any) => entry.clientId));
    expect(clientIds).toContain(clientA);
    expect(clientIds).toContain(clientB);
    // Clients C and D are outside the bundle's selected clients.
    expect(clientIds).not.toContain(clientC);
    expect(clientIds).not.toContain(clientD);
    // And the per-currency totals are of the narrowed rows only: client C held
    // the tenant's only EUR invoice, so that section is gone entirely.
    expect(report.sections.map((section: any) => section.currencyCode)).toEqual(['USD']);
    expect(usdSection(report).total).toBe(28500 + 15000);
  });

  it('rewinds credits, linked reversals and cancellation in the viewer calendar', async () => {
    const viewer = await createUser(db, tenantId, {
      email: `ar-zone-${randomUUID()}@example.com`, user_type: 'internal',
    });
    await tenantDb(db, tenantId).table('users').where({ user_id: viewer }).update({ timezone: 'America/New_York' });
    currentUser = { ...currentUser, user_id: viewer };
    const beforePayment = clientRow(await getArAgingReport({ asOf: '2026-07-04' }), 'USD', clientB);
    expect(beforePayment.invoices).toContainEqual(expect.objectContaining({ balance: 2000 }));
    expect(clientRow(await getArAgingReport({ asOf: '2026-07-09' }), 'USD', clientD).total).toBe(22500);
    for (const [asOf, expected] of [
      ['2026-08-02', 20000], ['2026-08-03', 12000], ['2026-08-06', 20000], ['2026-08-07', 0],
    ] as const) {
      const row = clientRow(await getArAgingReport({ asOf }), 'USD', historyClient);
      if (!expected) expect(row).toBeUndefined();
      else expect(row).toMatchObject({
        total: expected, invoices: [{ dueDate: '2026-08-02', bucket: asOf === '2026-08-02' ? 'current' : 'd1To30', balance: expected }],
      });
    }
  });

  describe('payment days', () => {
    // Each row says which local day it belongs to in each zone.
    const rows = [
      { amount: 1, status: 'completed', at: '2026-12-17T00:00:00Z' },   // manual, 17th everywhere
      { amount: 2, status: 'completed', at: '2026-12-18T00:00:00Z' },   // manual, 18th everywhere
      { amount: 4, status: 'completed', at: '2026-12-18T01:00:00Z' },   // 5 pm on the 17th in LA, 18th in Tokyo
      { amount: 8, status: 'completed', at: '2026-12-17T16:00:00Z' },   // 17th in LA, 1 am on the 18th in Tokyo
      { amount: -16, status: 'refunded', at: '2026-12-18T02:00:00Z' },  // 17th in LA, 18th in Tokyo
      { amount: -32, status: 'reversed', at: '2026-12-18T00:00:00Z' },  // dated reversal, 18th everywhere
      { amount: 64, status: 'pending', at: '2026-12-17T00:00:00Z' },
      { amount: 128, status: 'completed', at: null },
    ];

    it.each([
      ['America/Los_Angeles', '2026-12-16', []],
      ['America/Los_Angeles', '2026-12-17', [-16, 1, 4, 8]],
      ['America/Los_Angeles', '2026-12-18', [-32, -16, 1, 2, 4, 8]],
      ['UTC', '2026-12-17', [1, 8]],
      ['Asia/Tokyo', '2026-12-16', []],
      ['Asia/Tokyo', '2026-12-17', [1]],
      ['Asia/Tokyo', '2026-12-18', [-32, -16, 1, 2, 4, 8]],
    ])('%s as of %s', async (zone, day, expected) => {
      const { whereSettledPayment } = await import('@alga-psa/shared/billingClients/billingProfileAr');
      const payments = db.raw(
        `(values ${rows.map(() => '(?::int, ?::text, ?::timestamptz)').join(',')}) as p(amount, status, payment_date)`,
        rows.flatMap(row => [row.amount, row.status, row.at] as any[]),
      );
      expect(await db.from(payments as any).modify(whereSettledPayment, day, zone).orderBy('amount').pluck('amount'))
        .toEqual(expected);
    });

    it.each([
      // [zone, expected balance on the 16th, 17th and 18th]
      ['America/Los_Angeles', 10000, 5500, 3500],
      ['Asia/Tokyo', 10000, 10000, 3500],
    ])('agree between the aging report and the statement in %s', async (zone, d16, d17, d18) => {
      const { buildProfileStatement } = await import('@alga-psa/shared/billingClients/billingProfileAr');
      const viewer = await createUser(db, tenantId, {
        email: `ar-day-${randomUUID()}@example.com`, user_type: 'internal',
      });
      await tenantDb(db, tenantId).table('users').where({ user_id: viewer }).update({ timezone: zone });
      currentUser = { ...currentUser, user_id: viewer };
      const clientId = randomUUID();
      await tenantDb(db, tenantId).table('clients').insert({ tenant: tenantId, client_id: clientId, client_name: `AR days ${zone}` });
      const profile = await createBillingProfile({ db, tenantId }, clientId, 'Days');
      const key = `days-${zone}`;
      await seedInvoice({ key, clientId, daysPastDue: 0, total: 10000 });
      await tenantDb(db, tenantId).table('invoices').where({ client_id: clientId }).update({ billing_profile_id: profile });
      await seedPayment(key, 5000, '2026-12-18T01:00:00Z');             // gateway settlement
      await seedPayment(key, -500, '2026-12-18T02:00:00Z', 'refunded'); // gateway refund
      await seedPayment(key, 2000, '2026-12-18T00:00:00Z');             // entered by hand for the 18th

      // Past as-of dates, whatever the day this suite runs on.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-20T12:00:00Z') });
      try {
        for (const [day, next, balance] of [
          ['2026-12-16', '2026-12-17', d16], ['2026-12-17', '2026-12-18', d17], ['2026-12-18', '2026-12-19', d18],
        ] as const) {
          expect(clientRow(await getArAgingReport({ asOf: day }), 'USD', clientId).total).toBe(balance);
          expect((await buildProfileStatement(db, tenantId, clientId, profile, {
            start: '2026-01-01T00:00:00.000Z', end: `${next}T00:00:00.000Z`,
          }, '2026-12-20', zone)).closingBalanceCents).toBe(balance);
        }
        // The evening itself: 5:30 pm on the 17th in Los Angeles is today.
        if (zone === 'America/Los_Angeles') {
          vi.setSystemTime(new Date('2026-12-18T01:30:00Z'));
          const today = await getArAgingReport();
          expect(today.asOf).toBe('2026-12-17');
          expect(clientRow(today, 'USD', clientId).total).toBe(5500);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('keeps retained void allocations and prepayments off the profile statement', async () => {
    const { buildProfileStatement } = await import('@alga-psa/shared/billingClients/billingProfileAr');
    expect(await buildProfileStatement(db, tenantId, historyClient, historyProfile, {
      start: '2026-08-01T00:00:00Z', end: '2026-09-01T00:00:00Z',
    }, '2026-09-01', 'UTC')).toMatchObject({ openingBalanceCents: 0, closingBalanceCents: 0, lines: [] });
  });

  it('separates the same profile’s EUR and USD balances in both AR and Statement', async () => {
    grantedPermissions.add('invoice.read');
    const { getClientArSummary, getBillingProfileStatement } =
      await import('@alga-psa/billing/actions/billingProfileArActions');
    const summary = await getClientArSummary(clientC);
    expect(summary).toMatchObject({
      currencyCode: 'USD', outstandingTotalCents: 2500,
      byCurrency: [
        { currencyCode: 'USD', outstandingTotalCents: 2500 },
        { currencyCode: 'EUR', outstandingTotalCents: 1500 },
      ],
    });
    const statement = await getBillingProfileStatement({
      clientId: clientC, billingProfileId: currencyProfile,
      periodStart: '2026-01-01T00:00:00.000Z', periodEnd: '2026-07-01T00:00:00.000Z',
    });
    expect(statement).toMatchObject({
      currencyCode: 'USD', closingBalanceCents: 2500,
      byCurrency: [
        { currencyCode: 'EUR', closingBalanceCents: 1500, lines: [{ amountCents: 1500 }] },
        { currencyCode: 'USD', closingBalanceCents: 2500, lines: [{ amountCents: 2500 }] },
      ],
    });
  });

  describe('invoices marked paid by the inbound webhook, with no payment row', () => {
    let webhookClient: string;
    let webhookProfile: string;

    beforeAll(async () => {
      const scopedDb = tenantDb(db, tenantId);
      webhookClient = randomUUID();
      await scopedDb.table('clients').insert({ tenant: tenantId, client_id: webhookClient, client_name: 'AR webhook' });
      webhookProfile = await createBillingProfile({ db, tenantId }, webhookClient, 'Webhook');

      const seedPaid = async (key: string, total: number, customFields: Record<string, unknown>, credit = 0) => {
        const invoiceId = await seedInvoice({
          key, clientId: webhookClient, daysPastDue: 40, total, credit, status: 'paid',
        });
        await scopedDb.table('invoices').where({ invoice_id: invoiceId })
          .update({ custom_fields: JSON.stringify(customFields), billing_profile_id: webhookProfile });
      };
      // Settled on 10 June by "Mark Invoice Paid by External ID".
      await seedPaid('w-dated', 9000, {
        inbound_webhook_paid_at: '2026-06-10T12:00:00.000Z', inbound_webhook_payment_reference: 'pay-99',
      });
      // 4000 recorded on 1 June and 1000 credit; the webhook settled the other 5000 on 10 June.
      await seedPaid('w-partial', 10000, { inbound_webhook_paid_at: '2026-06-10' }, 1000);
      await seedPayment('w-partial', 4000, '2026-06-01T00:00:00Z');
      // Stored by "Update Invoice Status" before it kept a date, and one with an unreadable date.
      await seedPaid('w-undated', 3000, { inbound_webhook_status_delivery_id: 'delivery-1' });
      await seedPaid('w-unreadable', 2000, { inbound_webhook_paid_at: 'last Tuesday' });
      // Paid through the ledger: the payment row alone dates it.
      await seedPaid('w-ledger', 6000, {});
      await seedPayment('w-ledger', 6000, '2026-06-20T00:00:00Z');
      // Still owed, so the client has a row to compare.
      const open = await seedInvoice({ key: 'w-open', clientId: webhookClient, daysPastDue: 40, total: 700 });
      await scopedDb.table('invoices').where({ invoice_id: open }).update({ billing_profile_id: webhookProfile });
    });

    const balancesAsOf = async (asOf?: string) => Object.fromEntries(
      clientRow(await getArAgingReport(asOf ? { asOf } : {}), 'USD', webhookClient)
        .invoices.map((invoice: any) => [invoice.invoiceNumber, invoice.balance]),
    );

    it('owes nothing on them today, on the screen, in REST and in the profile summary', async () => {
      expect(await balancesAsOf()).toEqual({ 'AR-w-open': 700 });

      const { runWithTenant } = await import('@alga-psa/db');
      const { data } = await runWithTenant(tenantId, () =>
        new FinancialService().getAgingReport(webhookClient, { userId, tenant: tenantId, user: currentUser }));
      expect(data.summary.grand_total).toBe(700);

      grantedPermissions.add('invoice.read');
      const { getClientArSummary } = await import('@alga-psa/billing/actions/billingProfileArActions');
      expect(await getClientArSummary(webhookClient)).toMatchObject({ outstandingTotalCents: 700, unpaidInvoiceCount: 1 });
    });

    it('still owes them before the day the webhook settled them', async () => {
      // An undated settlement cannot be placed, so it is never shown as debt.
      expect(await balancesAsOf('2026-05-31')).toEqual({
        'AR-w-open': 700, 'AR-w-dated': 9000, 'AR-w-partial': 9000, 'AR-w-ledger': 6000,
      });
      expect(await balancesAsOf('2026-06-09')).toEqual({
        'AR-w-open': 700, 'AR-w-dated': 9000, 'AR-w-partial': 5000, 'AR-w-ledger': 6000,
      });
      expect(await balancesAsOf('2026-06-10')).toEqual({ 'AR-w-open': 700, 'AR-w-ledger': 6000 });
      expect(await balancesAsOf('2026-06-20')).toEqual({ 'AR-w-open': 700 });
    });

    it('settles them on the profile statement, on the webhook day', async () => {
      const { buildProfileStatement } = await import('@alga-psa/shared/billingClients/billingProfileAr');
      const statement = await buildProfileStatement(db, tenantId, webhookClient, webhookProfile, {
        start: '2026-06-01T00:00:00.000Z', end: '2026-07-01T00:00:00.000Z',
      }, '2026-07-01', 'UTC');
      expect(statement.openingBalanceCents).toBe(700 + 9000 + 9000 + 6000);
      expect(statement.closingBalanceCents).toBe(700);
      expect(statement.lines).toContainEqual({
        kind: 'payment', occurredAt: '2026-06-10T00:00:00.000Z', reference: 'pay-99', description: null, amountCents: -9000,
      });
    });
  });

  it('never ages a future as-of date past today', async () => {
    const future = new Date(Date.now() + 30 * DAY_MS).toISOString().slice(0, 10);
    const report = await getArAgingReport({ asOf: future });
    expect(report.asOf).not.toBe(future);
    expect(report.asOf <= new Date().toISOString().slice(0, 10)).toBe(true);
  });

  describe('REST aging endpoint reads the same definition of outstanding', () => {
    it('subtracts net payments and skips settled, draft and prepayment invoices', async () => {
      const service = new FinancialService();
      const context = { userId, tenant: tenantId, user: currentUser };
      // BaseService resolves its own connection through the tenant context
      // rather than the action's, so the call runs inside one.
      const { runWithTenant } = await import('@alga-psa/db');
      const response = await runWithTenant(tenantId, () => service.getAgingReport(clientB, context));
      const row = response.data.clients.find((entry: any) => entry.client_id === clientB);

      // The endpoint has no as-of date: it answers for today, which is past
      // every seeded payment AND every seeded refund. Client B owes the
      // partially paid 7500, the credited 1000, the fully refunded 3000, the
      // partly reversed 1500, the later-refunded 6000, and the invoice
      // finalized in July (7777). The settled, draft and prepayment invoices
      // are not receivables, and neither is the one paid in July — all four
      // used to be counted at their gross total.
      if (!row) throw new Error('Missing client aging row');
      expect(row.total_outstanding).toBe(7500 + 1000 + 3000 + 1500 + 6000 + 7777);
      const buckets = row.current + row.days_30 + row.days_60 + row.days_90 + row.days_over_90;
      expect(buckets).toBe(row.total_outstanding);

      const clientAResponse = await runWithTenant(tenantId, () => service.getAgingReport(clientA, context));
      const rowA = clientAResponse.data.clients.find((entry: any) => entry.client_id === clientA);
      // Nothing of client A's has been paid or credited, so the endpoint and the
      // screen agree on what is owed even though they age it from different days.
      if (!rowA) throw new Error('Missing client A');
      expect(rowA.total_outstanding).toBe(28500);
    });

    it('counts invoices finalized without a finalized_at stamp', async () => {
      const service = new FinancialService();
      const context = { userId, tenant: tenantId, user: currentUser };
      const { runWithTenant } = await import('@alga-psa/db');
      const response = await runWithTenant(tenantId, () => service.getAgingReport(clientD, context));
      const row = response.data.clients.find((entry: any) => entry.client_id === clientD);

      // All four of client D's invoices are unpaid and, today, past due. The
      // endpoint has no as-of date, so the July-dated one counts here too.
      if (!row) throw new Error('Missing client aging row');
      expect(row.total_outstanding).toBe(5000 + 10000 + 7500 + 4444);
      const buckets = row.current + row.days_30 + row.days_60 + row.days_90 + row.days_over_90;
      expect(buckets).toBe(row.total_outstanding);
    });

    it('leaves a voided invoice out of the endpoint too', async () => {
      const service = new FinancialService();
      const context = { userId, tenant: tenantId, user: currentUser };
      const { runWithTenant } = await import('@alga-psa/db');
      const response = await runWithTenant(tenantId, () => service.getAgingReport(clientA, context));
      const row = response.data.clients.find((entry: any) => entry.client_id === clientA);
      // Client A's eight live invoices total 28500; the void would add 6666.
      if (!row) throw new Error('Missing client aging row');
      expect(row.total_outstanding).toBe(28500);
    });

    it('adds only the currency fields for a single-currency ledger', async () => {
      const service = new FinancialService();
      const { runWithTenant } = await import('@alga-psa/db');
      const { data } = await runWithTenant(tenantId, () =>
        service.getAgingReport(clientA, { userId, tenant: tenantId, user: currentUser }));
      const { by_currency, currency_code, report_date, ...rest } = data;
      expect(currency_code).toBe('USD');
      expect(new Date(report_date).toISOString()).toBe(report_date);
      expect(Object.keys(rest).sort()).toEqual(['clients', 'summary']);
      expect(rest.summary.grand_total).toBe(28500);
      // The whole ledger is in the original fields; by_currency only repeats it.
      expect(by_currency).toEqual([{ currency_code, ...rest }]);
    });

    it('keeps the numeric REST projection in one currency and exposes both sections', async () => {
      const service = new FinancialService();
      const { runWithTenant } = await import('@alga-psa/db');
      const response = await runWithTenant(tenantId, () =>
        service.getAgingReport(clientC, { userId, tenant: tenantId, user: currentUser }));
      expect(response.data).toMatchObject({
        currency_code: 'USD', summary: { grand_total: 2500 },
        clients: [{ client_id: clientC, total_outstanding: 2500 }],
        by_currency: [
          { currency_code: 'EUR', summary: { grand_total: 1500 }, clients: [{ total_outstanding: 1500 }] },
          { currency_code: 'USD', summary: { grand_total: 2500 }, clients: [{ total_outstanding: 2500 }] },
        ],
      });
    });

    it('answers an unrestricted caller for every client', async () => {
      const service = new FinancialService();
      const context = { userId, tenant: tenantId, user: currentUser };
      const { runWithTenant } = await import('@alga-psa/db');

      // This caller has no bundle assignment, so the narrowing is a no-op
      // rather than a denial — the property the restricted cases contrast with.
      const response = await runWithTenant(tenantId, () => service.getAgingReport(undefined, context));
      const clientIds = response.data.clients.map((entry: any) => entry.client_id);
      expect(clientIds).toContain(clientA);
      expect(clientIds).toContain(clientB);
      expect(clientIds).toContain(clientC);
    });

    /**
     * The endpoint had no client-scope narrowing at all: a restricted caller,
     * or an API key acting for one, could read every client's receivables by
     * asking for the whole report, or name any client_id directly.
     */
    it('narrows a client-restricted caller to their own clients', async () => {
      const service = new FinancialService();
      const restrictedUser = {
        user_id: restrictedUserId,
        tenant: tenantId,
        user_type: 'internal',
        roles: [],
      };
      const { runWithTenant } = await import('@alga-psa/db');
      const response = await runWithTenant(tenantId, () =>
        service.getAgingReport(undefined, { userId: restrictedUserId, tenant: tenantId, user: restrictedUser }));

      const clientIds = response.data.clients.map((entry: any) => entry.client_id);
      expect(clientIds).toContain(clientA);
      expect(clientIds).toContain(clientB);
      expect(clientIds).not.toContain(clientC);
      // The report summary is of the narrowed rows only.
      expect(response.data.summary.grand_total).toBe(
        response.data.clients.reduce((sum: number, entry: any) => sum + entry.total_outstanding, 0),
      );
    });

    it('refuses a client-restricted caller who names a client outside their scope', async () => {
      const service = new FinancialService();
      const restrictedUser = {
        user_id: restrictedUserId,
        tenant: tenantId,
        user_type: 'internal',
        roles: [],
      };
      const { runWithTenant } = await import('@alga-psa/db');
      await expect(
        runWithTenant(tenantId, () =>
          service.getAgingReport(clientC, { userId: restrictedUserId, tenant: tenantId, user: restrictedUser })),
      ).rejects.toThrow(/Permission denied/);

      // A client inside their scope still answers.
      const allowed = await runWithTenant(tenantId, () =>
        service.getAgingReport(clientA, { userId: restrictedUserId, tenant: tenantId, user: restrictedUser }));
      expect(allowed.data.clients.map((entry: any) => entry.client_id)).toEqual([clientA]);
    });

    /**
     * An API key's context carries its owning user with `apiKeyId` stamped on
     * (apiMiddleware), so key traffic resolves to the same subject and is
     * narrowed the same way — a key cannot read past its owner's clients.
     */
    it('narrows an API key acting for a client-restricted user', async () => {
      const service = new FinancialService();
      const { runWithTenant } = await import('@alga-psa/db');
      const keyUser = {
        user_id: restrictedUserId,
        tenant: tenantId,
        user_type: 'internal',
        roles: [],
        apiKeyId: randomUUID(),
      };
      const response = await runWithTenant(tenantId, () =>
        service.getAgingReport(undefined, { userId: restrictedUserId, tenant: tenantId, user: keyUser }));
      const clientIds = response.data.clients.map((entry: any) => entry.client_id);
      expect(clientIds).toContain(clientA);
      expect(clientIds).not.toContain(clientC);
    });
  });
});
