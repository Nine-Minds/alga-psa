/**
 * From saved invoice rows, through `buildTaxableDocument`, to Avalara (the
 * emulator). Real Postgres: set TEST_DB_PORT and a private TEST_DB_NAME
 * (test_*), and run from server/ with vitest.workspace-db.config.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../packages/billing/src/actions/_dbTestUtils';
import { buildTaxableDocument } from '../../../../packages/billing/src/lib/tax-provider/buildTaxableDocument';
import { startHarness, type Harness } from './taxProviderHarness';

let db: Knex;
let h: Harness;
const tenant = uuidv4();
const clientId = uuidv4();
const sellerClientId = uuidv4();
const dcLocationId = uuidv4();
const waLocationId = uuidv4();
const serviceTypeId = uuidv4();

async function insert<T extends object>(table: string, row: T) {
  await db(table).insert({ tenant, ...row });
}

async function insertLocation(owner: string, locationId: string, region: string, flags: object = {}) {
  await insert('client_locations', {
    client_id: owner, location_id: locationId, address_line1: `1 ${region} St`, city: 'Town', state_province: region,
    postal_code: '20004', country_code: 'US', country_name: 'United States', ...flags,
  });
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  // First: the secret store fixes its directory on first use, and the database
  // connection reads secrets (falling back to the environment wired above).
  h = await startHarness();
  h.reset();
  db = await createTestDbConnection();
  await db('tenants').insert({
    tenant, client_name: 'Avalara seam', email: `avalara-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await insert('clients', { client_id: clientId, client_name: 'Acme' });
  await insert('clients', { client_id: sellerClientId, client_name: 'The MSP' });
  await insertLocation(clientId, dcLocationId, 'DC', { is_default: true, is_billing_address: true });
  await insertLocation(clientId, waLocationId, 'WA');
  await insertLocation(sellerClientId, uuidv4(), 'WA', { is_default: true, is_billing_address: true });
  await insert('tenant_companies', { client_id: sellerClientId, is_default: true });
  await insert('service_types', { id: serviceTypeId, name: 'Managed', order_number: 1 });
}, 600_000);

afterAll(async () => {
  await h?.stop();
  await db?.destroy();
});

describe('a saved invoice through Avalara', () => {
  it('taxes a fixed-plan bundle, percentage discount, credit and two locations line by line', async () => {
    const service = async (name: string) => {
      const serviceId = uuidv4();
      await insert('service_catalog', {
        service_id: serviceId, service_name: name, billing_method: 'fixed', custom_service_type_id: serviceTypeId,
        provider_tax_code: 'P0000000',
      });
      return serviceId;
    };
    const invoiceId = uuidv4();
    await insert('invoices', {
      invoice_id: invoiceId, client_id: clientId, invoice_number: 'AV-1', invoice_date: '2026-03-01',
      due_date: '2026-03-31', total_amount: 0, status: 'draft',
    });
    const charge = async (netAmount: number, extra: object = {}) => {
      const itemId = uuidv4();
      await insert('invoice_charges', {
        invoice_id: invoiceId, item_id: itemId, description: 'Charge', quantity: 1, unit_price: netAmount,
        net_amount: netAmount, total_price: netAmount, is_taxable: true, ...extra,
      });
      return itemId;
    };
    const bundle = await charge(90000, { description: 'Bundle', location_id: dcLocationId });
    const detail = async (name: string, amount: number, isTaxable: boolean | null = null) => {
      const detailId = uuidv4();
      const serviceId = await service(name);
      await insert('invoice_charge_details', {
        item_detail_id: detailId, item_id: bundle, service_id: serviceId, config_id: uuidv4(), quantity: 2, rate: amount / 2,
      });
      // A service with a tax code but no Alga rate: only an explicit flag on a rated service exempts.
      if (isTaxable === false) {
        const rateId = uuidv4();
        await insert('tax_regions', { region_code: 'US-DC', region_name: 'US-DC' });
        await insert('tax_rates', { tax_rate_id: rateId, region_code: 'US-DC', tax_percentage: 6, start_date: '2020-01-01' });
        await db('service_catalog').where({ tenant, service_id: serviceId }).update({ tax_rate_id: rateId });
      }
      await insert('invoice_charge_fixed_details', {
        item_detail_id: detailId, allocated_amount: amount, is_taxable: isTaxable, tax_region: null,
      });
      return detailId;
    };
    const monitoring = await detail('Monitoring', 40000);
    const training = await detail('Training', 30000, false);
    const backup = await detail('Backup', 20000);
    const usage = await charge(10001, { service_id: await service('Usage'), location_id: waLocationId });
    await charge(-5000, { is_discount: true, discount_type: 'fixed', is_taxable: false, is_manual: true });
    const credit = await charge(-2000, { is_manual: true });
    await charge(-1, { is_discount: true, discount_type: 'percentage', discount_percentage: 10, is_taxable: false, is_manual: true });

    const input = await buildTaxableDocument(db, tenant, invoiceId);
    const provider = await h.connect(tenant);
    const result = await provider.calculate(input);

    // DC 6%; WA 6.5% + 0.5% + 2%, each rounded on its own.
    expect(Object.fromEntries(result.lines.map((line) => [line.lineId, [line.taxableAmount, line.taxAmount]]))).toEqual({
      [monitoring]: [34080, 2045],
      [training]: [0, 0],
      [backup]: [17040, 1022],
      [usage]: [8521, 767],
      [credit]: [0, 0],
    });
    expect(result.taxAmount).toBe(3834);
    expect(result.lines.reduce((sum, line) => sum + line.taxAmount, 0)).toBe(result.taxAmount);
    expect(h.sandbox.transactions[0].totalTax).toBe(38.34);
    expect(result.totalAmount).toBe(input.lines.reduce((sum, line) => sum + line.amount, 0));

    await provider.commit({ documentCode: invoiceId });
    expect(h.sandbox.transactions.map((doc) => [doc.code, doc.status])).toEqual([[invoiceId, 'Committed']]);
  });
});
