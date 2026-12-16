import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { toCsv } from '@alga-psa/ui/lib/csv';
import { ReportCsvProvider, type CsvBuilder } from '@alga-psa/ui/lib/reportCsv';
import { parse } from 'dotenv';
import knex from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createBillingProfile } from '../../../test-utils/billingProfileTestHelpers';

// See docs/testing/msp-reports.md. Only the local QA clone, never an inherited DATABASE_URL.
const env = parse(readFileSync('.env'));
const database = 'server_mc12';
if (env.DB_NAME_SERVER !== database || !['seed', 'verify'].includes(process.env.MC12_REPORTS ?? '')) {
  throw new Error('Run from the MC12 server directory with MC12_REPORTS=seed or verify');
}
const db = knex({
  client: 'pg',
  connection: {
    host: '127.0.0.1', port: 5432, database, user: env.DB_USER_SERVER,
    password: readFileSync('../secrets/postgres_password', 'utf8').trim(),
    application_name: 'reports_fixture_mc12',
    options: process.env.MC12_REPORTS === 'verify' ? '-c default_transaction_read_only=on' : '',
  },
});
afterAll(() => db.destroy());

// Supply the request identity and point the actions at this connection. Use the
// actual RBAC, client scope, query builders and amounts, including signed refunds.
let actor: { tenant: string; user_id: string; user_type: string };
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: () => Promise.resolve(db) }));
vi.mock('@alga-psa/db', async (original) => ({
  ...(await original<typeof import('@alga-psa/db')>()),
  createTenantKnex: () => Promise.resolve({ knex: db, tenant: actor.tenant }),
}));
vi.mock('@alga-psa/auth', async () => {
  const { runWithTenant } = await import('@alga-psa/db');
  const { hasPermission } = await import('@alga-psa/auth/rbac');
  return {
    hasPermission,
    withAuth: (action: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) =>
      runWithTenant(actor.tenant, () => action(actor, { tenant: actor.tenant }, ...args)),
  };
});

const clientName = 'MC12 QA Receivables';
const profileName = 'MC12 QA Branch';
const sku = 'MC12-QA-SERIAL';
const serial = 'MC12-QA-UNLOCATED-01';

async function seed(tenant: string) {
  await db.transaction(async (trx) => {
    const [client] = await trx('clients').insert({
      tenant, client_name: clientName, default_currency_code: 'USD', auto_invoice: false,
    }).returning<{ client_id: string }[]>('client_id');
    const client_id = client.client_id;
    const billing_profile_id = await createBillingProfile({ db: trx, tenantId: tenant }, client_id, profileName);
    const common = {
      tenant, client_id, billing_profile_id, currency_code: 'USD', tax: 0, credit_applied: 0,
      is_prepayment: false, invoice_date: '2026-12-01T12:00:00Z', due_date: '2026-12-05',
    };
    await trx('invoices').insert({
      ...common, invoice_number: 'MC12-QA-VOID', status: 'cancelled',
      subtotal: 9900, total_amount: 9900, finalized_at: '2026-12-01T12:00:00Z',
    });
    const [open] = await trx('invoices').insert({
      ...common, invoice_number: 'MC12-QA-OPEN', status: 'partially_applied',
      subtotal: 20000, total_amount: 20000, finalized_at: null,
    }).returning<{ invoice_id: string }[]>('invoice_id');
    const payment = { tenant, invoice_id: open.invoice_id, payment_method: 'check' };
    await trx('invoice_payments').insert([
      { ...payment, reference_number: 'MC12-QA-PAY', amount: 8000, status: 'completed', payment_date: '2026-12-07T12:00:00Z' },
      { ...payment, reference_number: 'MC12-QA-REFUND', amount: -2500, status: 'refunded', payment_date: '2026-12-09T12:00:00Z' },
    ]);

    const type = await trx('service_types').where({ tenant, is_active: true }).orderBy('id').first<{ id: string }>('id');
    const [product] = await trx('service_catalog').insert({
      tenant, sku, service_name: 'MC12 QA Router', item_kind: 'product', billing_method: 'fixed',
      custom_service_type_id: type.id, cost_currency: 'USD',
    }).returning<{ service_id: string }[]>('service_id');
    const service_id = product.service_id;
    await trx('product_inventory_settings').insert({
      tenant, service_id, track_stock: true, is_serialized: true, cost_currency: 'USD',
    });
    await trx('stock_units').insert({
      tenant, service_id, serial_number: serial, status: 'in_stock', location_id: null,
      unit_cost: 12345, cost_currency: 'USD',
    });
  });
}

// Add only the missing ledger history to the original MC12 synthetic void.
// Its present balance and the existing payment/refund examples stay unchanged.
async function ensureVoidHistory(invoiceId: string) {
  const key = { tenant: actor.tenant, invoice_id: invoiceId };
  const history = () => db('transactions').where(key).orderBy('created_at')
    .select('transaction_id', 'type', 'amount', 'metadata', 'description');
  if (process.env.MC12_REPORTS === 'seed' && !(await history()).length) {
    await db.transaction(async trx => {
      const invoice = await trx('invoices').where({
        ...key, client_id: clientId, billing_profile_id: billingProfileId,
        invoice_number: 'MC12-QA-VOID', total_amount: 9900, credit_applied: 0, status: 'cancelled',
      }).forUpdate().first();
      expect(invoice).toBeTruthy();
      expect(await trx('credit_allocations').where(key)).toHaveLength(0);
      expect(await trx('transactions').where(key)).toHaveLength(0);
      const common = {
        ...key, client_id: clientId, billing_profile_id: billingProfileId, status: 'completed',
        currency_code: 'USD', description: 'MC12 QA void history',
      };
      const application = randomUUID();
      await trx('transactions').insert([
        { ...common, transaction_id: application, type: 'credit_application', amount: -4000,
          created_at: '2026-12-02T12:00:00Z', metadata: {} },
        { ...common, transaction_id: randomUUID(), type: 'credit_adjustment', amount: 4000,
          created_at: '2026-12-03T12:00:00Z', metadata: { reversal_of: application } },
        { ...common, transaction_id: randomUUID(), type: 'invoice_cancelled', amount: -9900,
          created_at: '2026-12-04T12:00:00Z', metadata: {} },
      ]);
      await trx('credit_allocations').insert({
        ...key, billing_profile_id: billingProfileId, transaction_id: application,
        amount: 4000, created_at: '2026-12-02T12:00:00Z',
      });
    });
  }
  const rows = await history();
  const allocations = await db('credit_allocations').where(key).select('allocation_id', 'transaction_id', 'amount');
  console.log({ rows, allocations });
  expect(rows.map(row => [row.type, Number(row.amount)])).toEqual([
    ['credit_application', -4000], ['credit_adjustment', 4000], ['invoice_cancelled', -9900],
  ]);
  expect(rows[1].metadata.reversal_of).toBe(rows[0].transaction_id);
  expect(allocations).toMatchObject([{ transaction_id: rows[0].transaction_id }]);
  expect(Number(allocations[0].amount)).toBe(4000);
}

let clientId: string;
let billingProfileId: string;
let invoiceId: string;
let serviceId: string;

beforeAll(async () => {
  expect((await db.raw<{ rows: { name: string }[] }>('select current_database() as name')).rows[0].name).toBe(database);
  const actors = await db('users').where({ email: 'hatter@wonderland.com', user_type: 'internal', is_inactive: false })
    .select<(typeof actor)[]>('tenant', 'user_id', 'user_type');
  expect(actors).toHaveLength(1);
  actor = actors[0];
  const { tenant } = actor;
  const clients = () => db('clients').where({ tenant, client_name: clientName }).select<{ client_id: string }[]>('client_id');
  if (process.env.MC12_REPORTS === 'seed' && !(await clients()).length) {
    expect(await db('service_catalog').where({ tenant, sku })).toHaveLength(0);
    await seed(tenant);
  }
  const found = await clients();
  expect(found).toHaveLength(1);
  clientId = found[0].client_id;
  const branch = await db('client_billing_profiles').where({ tenant, client_id: clientId, name: profileName })
    .first<{ billing_profile_id: string }>('billing_profile_id');
  if (!branch) throw new Error('Missing MC12 QA Branch billing profile');
  billingProfileId = branch.billing_profile_id;
  const invoices = await db('invoices').where({ tenant, client_id: clientId, billing_profile_id: billingProfileId })
    .select<{ invoice_id: string; invoice_number: string; status: string; finalized_at: Date | null }[]>(
      'invoice_id', 'invoice_number', 'status', 'finalized_at',
    ).orderBy('invoice_number');
  expect(invoices).toMatchObject([
    { invoice_number: 'MC12-QA-OPEN', status: 'partially_applied', finalized_at: null },
    { invoice_number: 'MC12-QA-VOID', status: 'cancelled', finalized_at: expect.anything() },
  ]);
  const unit = await db('stock_units').where({ tenant, serial_number: serial })
    .first<{ service_id: string; unit_id: string; location_id: string | null }>('service_id', 'unit_id', 'location_id');
  if (!unit) throw new Error('Missing MC12 QA serialized unit');
  expect(unit.location_id).toBeNull();
  await ensureVoidHistory(invoices[1].invoice_id);
  invoiceId = invoices[0].invoice_id;
  serviceId = unit.service_id;
  console.log({ clientId, billingProfileId, invoices, unit });
});

it('shows one $145 receivable in the profile, Money card data and December statement', async () => {
  const { getClientArSummary, getBillingProfileStatement } = await import('../../../../packages/billing/src/actions/billingProfileArActions');
  const { getClientPulse } = await import('../../../../packages/clients/src/actions/clientPulseActions');
  const balance = { outstandingTotalCents: 14500, unpaidInvoiceCount: 1 };
  const summary = await getClientArSummary(clientId);
  const pulse = await getClientPulse(clientId);
  expect(summary).toMatchObject({ ...balance, isSegmented: true });
  expect(pulse).toMatchObject({ money: balance });
  if (!('rows' in summary) || !('money' in pulse)) throw new Error('Missing AR summary');
  for (const rows of [summary.rows, pulse.money?.agingByProfile]) {
    expect(rows?.find(row => row.billingProfileId === billingProfileId)).toMatchObject({
      name: profileName, outstandingTotalCents: 14500,
    });
  }
  expect(await getBillingProfileStatement({
    clientId, billingProfileId, periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z',
  })).toMatchObject({
    openingBalanceCents: 0, closingBalanceCents: 14500,
    lines: [
      { reference: 'MC12-QA-OPEN', amountCents: 20000 },
      { reference: 'MC12-QA-PAY', amountCents: -8000 },
      { reference: 'MC12-QA-REFUND', amountCents: 2500 },
    ],
  });
});

it('shows the historical application, reversal and void on consecutive days', async () => {
  const { getArAgingReport } = await import('../../../../packages/billing/src/actions/arAgingReportActions');
  for (const [day, balance] of [['01', 9900], ['02', 5900], ['03', 9900], ['04', 0]] as const) {
    const report = await getArAgingReport({ asOf: `2026-12-${day}` });
    if (!('sections' in report)) throw new Error(JSON.stringify(report));
    const row = report.sections.find(s => s.currencyCode === 'USD')?.clients.find(c => c.clientId === clientId);
    expect(row?.total).toBe(20000 + balance);
    const voided = row?.invoices.find(invoice => invoice.invoiceNumber === 'MC12-QA-VOID');
    if (balance) expect(voided?.balance).toBe(balance);
    else expect(voided).toBeUndefined();
  }
});

it('keeps UTC business dates separate from New York finalization events', async () => {
  const { whereReceivableBy, whereSettledPayment } = await import('@alga-psa/shared/billingClients/billingProfileAr');
  const day = '2026-12-06';
  const invoices = db.raw(`(values
    ('unstamped', '2026-12-07 00:00Z'::timestamptz, null::timestamptz),
    ('finalized', '2026-12-06 00:00Z', '2026-12-07 01:00Z'),
    ('later', '2026-12-06 00:00Z', '2026-12-07 05:00Z')
  ) as i(label, invoice_date, finalized_at)`);
  expect(await db.from(invoices).modify(whereReceivableBy, day, 'America/New_York').pluck('label'))
    .toEqual(['finalized']);
  const payments = db.raw(`(values
    (8000, 'completed', '2026-12-06 00:00Z'::timestamptz),
    (-2500, 'refunded', '2026-12-06 12:00Z'),
    (-500, 'reversed', '2026-12-06 23:59Z'),
    (700, 'completed', '2026-12-07 00:00Z'),
    (300, 'completed', null),
    (100, 'pending', '2026-12-06 00:00Z'),
    (200, 'failed', '2026-12-06 00:00Z')
  ) as p(amount, status, payment_date)`);
  expect(await db.from(payments).modify(whereSettledPayment, day).orderBy('amount').pluck('amount'))
    .toEqual([-2500, -500, 8000]);
});

it('ages only the unstamped invoice and respects both the payment and refund dates', async () => {
  const { getArAgingReport } = await import('../../../../packages/billing/src/actions/arAgingReportActions');
  for (const [asOf, total] of [['2026-12-06', 20000], ['2026-12-08', 12000], ['2026-12-16', 14500]] as const) {
    const report = await getArAgingReport({ asOf });
    if (!('sections' in report)) throw new Error(JSON.stringify(report));
    const row = report.sections.find(s => s.currencyCode === 'USD')?.clients.find(c => c.clientId === clientId);
    expect(row).toMatchObject({
      total, invoiceCount: 1, buckets: { d1To30: total },
      invoices: [{ invoiceNumber: 'MC12-QA-OPEN', dueDate: '2026-12-05', balance: total }],
    });
  }
});

async function translations(lang: string, namespace: string) {
  const i18n = createInstance();
  const resource: Record<string, object> = JSON.parse(readFileSync(`public/locales/${lang}/${namespace}.json`, 'utf8'));
  await i18n.init({ lng: lang, resources: { [lang]: { [namespace]: resource } } });
  return i18n;
}

it('shows $145 in AR Aging and links only to the open invoice', async () => {
  const { default: ArAgingReport } = await import('../../../../packages/billing/src/components/reports/ArAgingReport');
  const view = render(
    <I18nextProvider i18n={await translations('en', 'msp/reports')}>
      <ArAgingReport />
    </I18nextProvider>,
  );
  try {
    const client = await view.findByRole('button', { name: clientName }, { timeout: 5000 });
    expect(client.closest('tr')?.lastElementChild?.textContent).toBe('$145.00');
    fireEvent.click(client);
    expect(view.getByText('MC12-QA-OPEN').getAttribute('href')).toBe(`/msp/invoices/${invoiceId}`);
    expect(view.queryByText('MC12-QA-VOID')).toBeNull();
  } finally {
    view.unmount();
  }
});

it('counts the serialized unit without a location at $123.45', async () => {
  const { inventoryValueDetailReport } = await import('../../../../packages/inventory/src/actions/inventoryReportingActions');
  const stock = await inventoryValueDetailReport();
  if (!('rows' in stock)) throw new Error(JSON.stringify(stock));
  expect(stock.rows.filter(row => row.service_id === serviceId)).toMatchObject([
    { sku, location_id: 'unassigned', quantity: 1, is_serialized: true, currency_code: 'USD', value_cents: 12345 },
  ]);

  console.log(stock.totals);
});

it.each([
  ['en', 'No location', 'Yes', 'Per unit'],
  ['de', 'Kein Standort', 'Ja', 'Pro Einheit'],
])('uses the %s location label in the hosted table and CSV', async (lang, label, yes, perUnit) => {
  const { InventoryValueReport } = await import('../../../../packages/inventory/src/components/InventoryValueReport');
  const i18n = await translations(lang, 'features/inventory');
  let csv: CsvBuilder | null = null;
  const view = render(
    <I18nextProvider i18n={i18n}>
      <ReportCsvProvider register={builder => { csv = builder; }}>
        <InventoryValueReport hostedRange={{ from: '', to: '' }} />
      </ReportCsvProvider>
    </I18nextProvider>,
  );
  try {
    await waitFor(() => {
      const table = view.container.querySelector('[data-automation-id="inventory-value-table"]');
      const row = Array.from(table?.querySelectorAll('tr') ?? []).find(tr => tr.textContent?.includes(sku));
      expect(row?.textContent).toContain(label);
      expect(row?.textContent).not.toContain('unassigned');
      expect(csv).toBeTypeOf('function');
      expect(csv && toCsv(csv()).split('\n')).toContain(`MC12 QA Router,${sku},${label},${yes},1,${perUnit},123.45,USD`);
    }, { timeout: 5000 });
  } finally {
    view.unmount();
  }
});
