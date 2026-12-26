/**
 * T008 — queryUnbilled must ignore fulfilled-but-$0.00 sales orders (both
 * from_stock and drop_ship), while still surfacing positive-value ones.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import knexLib, { Knex } from 'knex';
import { queryUnbilled } from './dashboardQueries';
import type { ReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let TENANT: string;
let SERVICE: string;
let CLIENT: string;

const UNRESTRICTED = { narrowed: false, narrowAnchors: () => undefined } as unknown as ReportClientScope;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  TENANT = await createInventoryTestTenant(knex);
  SERVICE = (await knex('service_catalog').where({ tenant: TENANT }).orderBy('service_id').first()).service_id;
  CLIENT = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
});

afterAll(async () => {
  await knex?.destroy();
});

async function insertSo(
  trx: Knex.Transaction,
  soNumber: string,
  fulfillmentType: 'from_stock' | 'drop_ship',
  unitPrice: number
) {
  const [so] = await trx('sales_orders')
    .insert({ tenant: TENANT, so_number: soNumber, client_id: CLIENT, status: 'confirmed', currency_code: 'USD', invoice_mode: 'manual', allocation_mode: 'soft' })
    .returning('so_id');
  await trx('sales_order_lines').insert({
    tenant: TENANT,
    so_id: so.so_id,
    service_id: SERVICE,
    quantity_ordered: 2,
    quantity_fulfilled: 2,
    quantity_invoiced: 0,
    unit_price: unitPrice,
    fulfillment_type: fulfillmentType,
  });
  return so.so_id as string;
}

describe('queryUnbilled — $0 fulfilled sales orders', () => {
  it('T008: excludes $0 from-stock and drop-ship orders but keeps positive ones', async () => {
    const trx = await knex.transaction();
    try {
      // Baseline before any sales order exists (fresh tenant).
      const baseline = await queryUnbilled(trx, TENANT, UNRESTRICTED);
      expect(baseline.from_stock.rows).toHaveLength(0);
      expect(baseline.dropship.so_count).toBe(0);
      expect(baseline.dropship.amount).toBe(0);

      const zeroStock = await insertSo(trx, 'SO-UNB-ZERO-STOCK', 'from_stock', 0);
      await insertSo(trx, 'SO-UNB-ZERO-DROP', 'drop_ship', 0);

      // Only $0 orders: nothing may appear.
      const zeroOnly = await queryUnbilled(trx, TENANT, UNRESTRICTED);
      expect(zeroOnly.from_stock.rows.map((r) => r.so_id)).not.toContain(zeroStock);
      expect(zeroOnly.dropship.so_count).toBe(baseline.dropship.so_count);
      expect(Number(zeroOnly.dropship.amount)).toBe(Number(baseline.dropship.amount));

      const posStock = await insertSo(trx, 'SO-UNB-POS-STOCK', 'from_stock', 1000);
      await insertSo(trx, 'SO-UNB-POS-DROP', 'drop_ship', 500);

      const res = await queryUnbilled(trx, TENANT, UNRESTRICTED);

      // $0 from-stock excluded; positive from-stock included with the right amount.
      expect(res.from_stock.rows.map((r) => r.so_id)).not.toContain(zeroStock);
      const pos = res.from_stock.rows.find((r) => r.so_id === posStock);
      expect(pos).toBeDefined();
      expect(Number(pos!.amount)).toBe(2000);

      // Drop-ship: only the positive order counts.
      expect(res.dropship.so_count).toBe(baseline.dropship.so_count + 1);
      expect(Number(res.dropship.amount)).toBe(Number(baseline.dropship.amount) + 1000);
    } finally {
      await trx.rollback();
    }
  });
});
