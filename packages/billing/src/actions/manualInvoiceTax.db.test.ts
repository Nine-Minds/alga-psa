import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTenantKnex } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from './_dbTestUtils';

// Tax calculation inside the manual-invoice save, against real Postgres with the
// app's own pooled connections. Nothing here reuses the caller's connection for
// the action (no withTransaction mock), so a tax calculation that steps outside
// the save transaction waits on that transaction's locks exactly as it would in
// production.

const context = vi.hoisted(() => ({ tenant: '', userId: '' }));

vi.mock('@alga-psa/auth', async () => {
  const { runWithTenant } = await import('@alga-psa/db');
  return {
    withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
      runWithTenant(context.tenant, async () =>
        fn({ user_id: context.userId, tenant: context.tenant, user_type: 'internal' }, { tenant: context.tenant }, ...args)),
    getSession: async () => ({ user: { id: context.userId } }),
  };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('../lib/authHelpers', () => ({
  getCurrentUserAsync: async () => ({ user_id: context.userId }),
  hasPermissionAsync: async () => true,
  getSessionAsync: async () => ({ user: { id: context.userId } }),
  getAnalyticsAsync: async () => ({ analytics: { capture: () => undefined }, AnalyticsEvents: {} }),
}));

const { generateManualInvoice } = await import('./manualInvoiceActions');
const { createHourBlockPurchaseInvoice } = await import('./hourBlockActions');
const { generateInvoiceForSalesOrder } = await import('./salesOrderInvoicingActions');
const { updateInvoiceTaxSource } = await import('./taxSourceActions');
const { updateInvoiceManualItems } = await import('./invoiceModification');
const { TaxService } = await import('../services/taxService');

let db: Knex;
let serviceId: string;
let unratedServiceId: string;

/** A region with one 10% rate; `active: false` leaves it with no usable rate. */
async function seedService(active: boolean, billingMethod = 'fixed'): Promise<string> {
  const tenant = context.tenant;
  const suffix = uuidv4().slice(0, 8);
  const region = `T-${suffix}`;
  const taxRateId = uuidv4();
  const serviceTypeId = uuidv4();
  const id = uuidv4();
  await db('tax_regions').insert({ tenant, region_code: region, region_name: `Region ${suffix}` });
  await db('tax_rates').insert({
    tenant, tax_rate_id: taxRateId, region_code: region, tax_percentage: 10,
    start_date: '2020-01-01', end_date: null, is_active: active,
  });
  await db('service_types').insert({
    tenant, id: serviceTypeId, name: `Tax test ${suffix}`,
    order_number: Math.floor(Math.random() * 1_000_000) + 1000,
  });
  await db('service_catalog').insert({
    tenant, service_id: id, service_name: `Taxable ${suffix}`, custom_service_type_id: serviceTypeId,
    billing_method: billingMethod, default_rate: 10000, tax_rate_id: taxRateId,
  });
  return id;
}

/** A client nobody has configured for tax: no `client_tax_settings` row. */
async function seedClient(): Promise<string> {
  const clientId = uuidv4();
  await db('clients').insert({
    tenant: context.tenant, client_id: clientId, client_name: `Tax ${clientId.slice(0, 8)}`,
    billing_email: 'billing@example.test',
  });
  return clientId;
}

const line = (service: string) => ({ service_id: service, quantity: 1, rate: 10000, description: 'Work' });

const request = (clientId: string, service: string) => ({
  clientId,
  invoiceNumber: `TAX-${uuidv4().slice(0, 8)}`,
  items: [line(service)],
});

async function savedRows(clientId: string) {
  const tenant = context.tenant;
  const invoices = await db('invoices').where({ tenant, client_id: clientId });
  const charges = await db('invoice_charges')
    .where({ tenant })
    .whereIn('invoice_id', invoices.map((invoice) => invoice.invoice_id))
    .orderBy('item_id');
  const transactions = await db('transactions').where({ tenant, client_id: clientId });
  return { invoices, charges, transactions };
}

/** Records who waits on whom while `work` runs. */
async function watchingLockWaits<T>(work: () => Promise<T>) {
  const waits: Array<{ blocked: string; blocking: string }> = [];
  let running = true;
  const watcher = (async () => {
    while (running) {
      const { rows } = await db.raw(`
        SELECT blocked.query AS blocked, blocking.query AS blocking
        FROM pg_stat_activity blocked
        JOIN pg_stat_activity blocking ON blocking.pid = ANY (pg_blocking_pids(blocked.pid))
        WHERE blocked.datname = current_database()`);
      waits.push(...rows);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  })();
  try {
    return { result: await work(), waits };
  } finally {
    running = false;
    await watcher;
  }
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  // The harness lifts the role's lock_timeout. Without one a self-blocking save
  // hangs forever; scope a short one to this throwaway database only.
  const { rows: [{ name }] } = await db.raw('SELECT current_database() AS name');
  await db.raw('ALTER DATABASE ?? SET lock_timeout = \'5s\'', [name]);

  context.tenant = (await db('tenants').first('tenant')).tenant;
  context.userId = (await db('users').where({ tenant: context.tenant }).first('user_id')).user_id;
  serviceId = await seedService(true);
  unratedServiceId = await seedService(false);
}, 600_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

describe('manual invoice tax (DB-backed)', () => {
  it('taxes the first invoice of a client with no tax settings row, without a lock wait', async () => {
    const clientId = await seedClient();
    expect(await db('client_tax_settings').where({ tenant: context.tenant, client_id: clientId })).toHaveLength(0);
    const errors = vi.spyOn(console, 'error');

    const { result, waits } = await watchingLockWaits(() => generateManualInvoice(request(clientId, serviceId)));
    const { invoices, charges } = await savedRows(clientId);
    const taxErrors = errors.mock.calls
      .filter(([message]) => String(message).startsWith('Error calculating tax'))
      .map(([message, error]) => `${message} ${(error as { code?: string }).code} ${(error as Error).message}`);
    errors.mockRestore();
    if (waits.length || taxErrors.length) {
      process.stdout.write(`${JSON.stringify({ wait: waits[0], taxErrors, header: invoices[0]?.tax, charge: charges[0]?.tax_amount }, null, 2)}\n`);
    }

    expect(result).toMatchObject({ success: true });
    expect(Number(charges[0].tax_amount)).toBe(1000);
    expect(Number(invoices[0].tax)).toBe(1000);
    expect(Number(invoices[0].total_amount)).toBe(11000);
    expect(waits).toEqual([]);
  });

  it('refuses a taxable line in a region with no active rate and writes nothing', async () => {
    const clientId = await seedClient();

    const result = await generateManualInvoice(request(clientId, unratedServiceId));

    expect(result).toMatchObject({ success: false, code: 'NO_TAX_RATE' });
    expect(await savedRows(clientId)).toEqual({ invoices: [], charges: [], transactions: [] });
  });

  it('fails the save and writes nothing when the database fails during tax calculation', async () => {
    const clientId = await seedClient();
    const calculate = vi.spyOn(TaxService.prototype, 'calculateTax').mockImplementationOnce(async () => {
      await db.raw('SELECT * FROM no_such_tax_table');
      throw new Error('unreachable');
    });

    const result = await generateManualInvoice(request(clientId, serviceId));
    calculate.mockRestore();

    expect(result).toMatchObject({ success: false, code: 'UNEXPECTED' });
    expect(JSON.stringify(result)).not.toContain('no_such_tax_table');
    expect(await savedRows(clientId)).toEqual({ invoices: [], charges: [], transactions: [] });
  });

  it('leaves the original charges and totals when an update cannot be taxed', async () => {
    const clientId = await seedClient();
    const created = await generateManualInvoice(request(clientId, serviceId));
    if (!created.success) throw new Error(created.message);
    const before = await savedRows(clientId);

    const result = await updateInvoiceManualItems(created.invoice.invoice_id, {
      removedItemIds: before.charges.map((charge) => charge.item_id),
      updatedItems: [],
      newItems: [line(unratedServiceId) as any],
    });

    expect(result).toMatchObject({
      success: false, code: 'NO_TAX_RATE', error: expect.stringContaining('No active tax rate'),
    });
    expect(await savedRows(clientId)).toEqual(before);
  });

  it('refuses to add an untaxable item to a draft and keeps its charges and totals', async () => {
    const clientId = await seedClient();
    const created = await generateManualInvoice(request(clientId, serviceId));
    if (!created.success) throw new Error(created.message);
    const before = await savedRows(clientId);
    const insertedCharges: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => {
      if (/^insert into "invoice_charges"/i.test(sql)) insertedCharges.push(sql);
    };
    const { knex } = await createTenantKnex(context.tenant);
    knex.on('query', onQuery);

    // The invoice editor's save: it inserts the item, then reprices the draft through
    // BillingEngine.recalculateInvoice in its own transaction.
    const result = await updateInvoiceManualItems(created.invoice.invoice_id, {
      newItems: [line(unratedServiceId) as any],
      updatedItems: [],
      removedItemIds: [],
    });
    knex.removeListener('query', onQuery);

    expect(result).toMatchObject({ success: false, code: 'NO_TAX_RATE' });
    expect(JSON.stringify(result)).toContain('No active tax rate');
    // The item was already inserted when tax was refused, and was rolled back.
    expect(insertedCharges).toHaveLength(1);
    expect(await savedRows(clientId)).toEqual(before);
  });

  it('retaxes an updated invoice in one transaction', async () => {
    const clientId = await seedClient();
    const created = await generateManualInvoice(request(clientId, serviceId));
    if (!created.success) throw new Error(created.message);

    const [original] = (await savedRows(clientId)).charges;

    const result = await updateInvoiceManualItems(created.invoice.invoice_id, {
      removedItemIds: [],
      updatedItems: [{ ...line(serviceId), item_id: original.item_id, quantity: 2 } as any],
      newItems: [],
    });

    expect(result).toMatchObject({ invoice_id: created.invoice.invoice_id });
    const { invoices, charges } = await savedRows(clientId);
    expect(charges).toHaveLength(1);
    expect(Number(charges[0].tax_amount)).toBe(2000);
    expect(Number(invoices[0].total_amount)).toBe(22000);
  });
});

describe('other invoice paths refuse and roll back (DB-backed)', () => {
  const nothing = { invoices: [], charges: [], transactions: [] };

  it('hour block purchase returns the reason and writes no invoice or block', async () => {
    const clientId = await seedClient();
    const serviceId = await seedService(false, 'hourly');

    const result = await createHourBlockPurchaseInvoice({ clientId, serviceId, hours: 2, hourlyRate: 10000 });

    expect(result).toMatchObject({ actionError: expect.stringContaining('No active tax rate') });
    expect(await savedRows(clientId)).toEqual(nothing);
    expect(await db('hour_blocks').where({ tenant: context.tenant, client_id: clientId })).toEqual([]);
  });

  it('sales order invoicing returns the reason and leaves the order unbilled', async () => {
    const tenant = context.tenant;
    const clientId = await seedClient();
    const soId = uuidv4();
    await db('sales_orders').insert({
      tenant, so_id: soId, so_number: `SO-${soId.slice(0, 8)}`, client_id: clientId,
      currency_code: 'USD', status: 'confirmed', invoice_mode: 'manual',
    });
    await db('sales_order_lines').insert({
      tenant, so_line_id: uuidv4(), so_id: soId, service_id: unratedServiceId, quantity_ordered: 1,
      quantity_fulfilled: 0, quantity_invoiced: 0, unit_price: 10000, fulfillment_type: 'from_stock',
      tax_rate_id: (await db('service_catalog').where({ tenant, service_id: unratedServiceId }).first()).tax_rate_id,
    });

    const result = await generateInvoiceForSalesOrder(soId);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('No active tax rate') });
    expect(await savedRows(clientId)).toEqual(nothing);
    const [order] = await db('sales_order_lines').where({ tenant, so_id: soId });
    expect(Number(order.quantity_invoiced)).toBe(0);
  });

  it('switching tax back to internal returns the reason and keeps the invoice as it was', async () => {
    const clientId = await seedClient();
    const serviceId = await seedService(true);
    const created = await generateManualInvoice(request(clientId, serviceId));
    if (!created.success) throw new Error(created.message);
    const invoiceId = created.invoice.invoice_id;
    expect(await updateInvoiceTaxSource(invoiceId, 'pending_external')).toMatchObject({ success: true });
    const service = await db('service_catalog').where({ tenant: context.tenant, service_id: serviceId }).first();
    await db('tax_rates').where({ tenant: context.tenant, tax_rate_id: service.tax_rate_id }).update({ is_active: false });
    const before = await savedRows(clientId);

    const result = await updateInvoiceTaxSource(invoiceId, 'internal');

    expect(result).toMatchObject({ actionError: expect.stringContaining('No active tax rate') });
    expect(await savedRows(clientId)).toEqual(before);
  });
});
