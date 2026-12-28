/**
 * The preview of an opening-balance CSV against the isolated migrated test DB. The import itself is covered by
 * server/src/test/integration/recordsImport/openingStockRecordsImport.integration.test.ts.
 * Every DB test runs inside a transaction that is ALWAYS rolled back, so the
 * test database is never mutated.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import knexLib, { Knex } from 'knex';
import { validateOpeningBalance, type OpeningBalanceNotes, type OpeningBalanceOptions } from './openingBalanceCsv';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let TENANT: string;
let SERVICE: string;
let SER_SERVICE: string;
let LOCATION: string;
let LOCATION_NAME: string;
let USER: string;

beforeAll(async () => {
  knex = knexLib({
    client: 'pg',
    connection: databaseConnection,
    pool: { min: 1, max: 4 },
  });
  TENANT = await createInventoryTestTenant(knex);
  const svcs = await knex('service_catalog').where({ tenant: TENANT, item_kind: 'service' }).whereRaw("NOT EXISTS (SELECT 1 FROM stock_levels sl WHERE sl.tenant = service_catalog.tenant AND sl.service_id = service_catalog.service_id) AND NOT EXISTS (SELECT 1 FROM stock_units su WHERE su.tenant = service_catalog.tenant AND su.service_id = service_catalog.service_id)").orderBy('service_id').limit(2).select('service_id'); // seed-independent: skip services carrying real stock
  SERVICE = svcs[0].service_id;
  SER_SERVICE = svcs[1].service_id;
  const location = await knex('stock_locations').where({ tenant: TENANT, is_default: true }).first();
  LOCATION = location.location_id;
  LOCATION_NAME = location.name;
  USER = (await knex('users').where({ tenant: TENANT }).first()).user_id;
});

afterAll(async () => {
  await knex?.destroy();
});

async function inTx(fn: (trx: Knex.Transaction) => Promise<void>) {
  const trx = await knex.transaction();
  try {
    await fn(trx);
  } finally {
    await trx.rollback();
  }
}

function suffix(id: string): string {
  return id.replace(/-/g, '').slice(0, 12).toUpperCase();
}

function aliases() {
  return {
    bulkSku: `OB-BULK-${suffix(SERVICE)}`,
    bulkName: `Opening Balance Bulk ${suffix(SERVICE)}`,
    serialSku: `OB-SER-${suffix(SER_SERVICE)}`,
    serialName: `Opening Balance Serial ${suffix(SER_SERVICE)}`,
  };
}

async function prepareCatalog(trx: Knex.Transaction) {
  const a = aliases();
  await trx('service_catalog')
    .where({ tenant: TENANT, service_id: SERVICE })
    .update({ sku: a.bulkSku, service_name: a.bulkName });
  await trx('service_catalog')
    .where({ tenant: TENANT, service_id: SER_SERVICE })
    .update({ sku: a.serialSku, service_name: a.serialName });
  await trx('product_inventory_settings')
    .where({ tenant: TENANT })
    .whereIn('service_id', [SERVICE, SER_SERVICE])
    .del();
  return a;
}

async function setupSettings(trx: Knex.Transaction, serviceId: string, serialized: boolean, averageCost = 0) {
  await trx('product_inventory_settings')
    .insert({
      tenant: TENANT,
      service_id: serviceId,
      track_stock: true,
      is_serialized: serialized,
      average_cost: averageCost,
      cost_currency: 'USD',
      default_location_id: LOCATION,
    })
    .onConflict(['tenant', 'service_id'])
    .merge({ track_stock: true, is_serialized: serialized, average_cost: averageCost, cost_currency: 'USD' });
}

const preview = (trx: Knex.Transaction, csv: string, opts?: OpeningBalanceOptions) =>
  validateOpeningBalance({ trx, tenant: TENANT, user: { user_id: USER, tenant: TENANT, user_type: 'internal', roles: [] } as any }, csv, opts);
const texts = (notes: OpeningBalanceNotes) => notes.first.map(({ row, message }) => [row, message.text]);

function header(): string {
  return 'sku,product,location,quantity,serial_number,mac_address,unit_cost';
}

describe('opening balance preview (isolated migrated DB, rolled back)', () => {
  it('reports unknown locations and products, and keeps the good rows', async () => {
    await inTx(async (trx) => {
      const a = await prepareCatalog(trx);
      const result = await preview(trx, `${header()}
${a.bulkSku},,Missing Location,1,,,
NO-SUCH-SKU,,${LOCATION_NAME},1,,,
${a.bulkSku},,${LOCATION_NAME},2,,,1.50`);
      expect(texts(result.errors)).toEqual([[1, 'Stock location not found, or you cannot add stock to it'], [2, 'Product not found']]);
      expect(result.error_rows).toEqual([1, 2]);
      expect(result.rows).toEqual([expect.objectContaining({ row: 3, service_id: SERVICE, location_name: LOCATION_NAME, quantity: 2 })]);
      expect(result.summary).toMatchObject({ rows: 1, products: 1, locations: 1, total_value_cents: 300 });
    });
  });

  it('reports serial numbers and MAC addresses that repeat in the file, and skips units that exist', async () => {
    await inTx(async (trx) => {
      const a = await prepareCatalog(trx);
      await setupSettings(trx, SER_SERVICE, true);
      await trx('stock_units').insert({
        tenant: TENANT, service_id: SER_SERVICE, serial_number: 'OB-EXISTS-1', status: 'in_stock', location_id: LOCATION,
      });
      const row = (serial: string, mac = '') => `${a.serialSku},,${LOCATION_NAME},1,${serial},${mac},`;
      const result = await preview(trx, [header(), row('OB-DUP-1', 'AA:01'), row('ob-dup-1'), row('OB-EXISTS-1'), row('OB-2', 'aa:01')].join('\n'));
      expect(texts(result.errors)).toEqual([[2, 'Same product and serial number as row 1'], [4, 'Same MAC address as row 1']]);
      expect(texts(result.skipped)).toEqual([[3, 'A unit with this serial number already exists']]);
      expect(result.summary).toMatchObject({ rows: 1, serialized_units: 1 });
    });
  });

  it('reports every line of a repeated product and location, however the product is named', async () => {
    await inTx(async (trx) => {
      const a = await prepareCatalog(trx);
      const lines = (first: string) => `${header()}
${a.bulkSku},,${LOCATION_NAME},${first},,,
,${a.bulkName},${LOCATION_NAME.toUpperCase()},3,,,`;
      const repeated = (row: number, other: number) =>
        [row, `Same product and location as row ${other}. None of these rows is imported: put the total on one line`];
      const result = await preview(trx, lines('2'));
      expect(texts(result.errors)).toEqual([repeated(1, 2), repeated(2, 1)]);
      expect(result).toMatchObject({ error_rows: [1, 2], summary: { rows: 0, bulk_quantity: 0 } });
      // Importing row 2 alone would make the import skip row 1 once its quantity is corrected.
      expect(texts((await preview(trx, lines('broken'))).errors)).toEqual([[1, 'Quantity must be a positive whole number'], repeated(2, 1)]);
      // Also when one of the two is in already: skipping both would hide the quantity that is not.
      await setupSettings(trx, SERVICE, false);
      await trx('stock_movements').insert({
        tenant: TENANT, movement_type: 'receipt', service_id: SERVICE, to_location_id: LOCATION, quantity: 3, reason: 'opening_balance_import: opening-balance',
      });
      expect(await preview(trx, lines('2'))).toMatchObject({ error_rows: [1, 2], skipped: { count: 0 } });
    });
  });

  it('skips what the batch label has added, and warns that another label adds more', async () => {
    await inTx(async (trx) => {
      const a = await prepareCatalog(trx);
      await setupSettings(trx, SERVICE, false);
      await trx('stock_levels').insert({ tenant: TENANT, service_id: SERVICE, location_id: LOCATION, quantity_on_hand: 4 });
      await trx('stock_movements').insert({
        tenant: TENANT, movement_type: 'receipt', service_id: SERVICE, to_location_id: LOCATION, quantity: 4, reason: 'opening_balance_import: First',
      });
      const csv = `${header()}\n${a.bulkSku},,${LOCATION_NAME},2,,,`;
      const repeated = await preview(trx, csv, { batchLabel: ' first ' });
      expect(repeated).toMatchObject({ error_rows: [], skipped: { count: 1 }, warnings: { count: 0 }, summary: { rows: 0 } });
      expect(texts(repeated.skipped)).toEqual([[1, expect.stringMatching(/already added 4 at this location, and the row says 2\..*different batch label/)]]);
      const same = await preview(trx, csv.replace(',2,', ',4,'), { batchLabel: 'first' });
      expect(texts(same.skipped)).toEqual([[1, 'This product already has an opening balance at this location under this batch label']]);
      const second = await preview(trx, csv, { batchLabel: 'Second' });
      expect(second).toMatchObject({ skipped: { count: 0 }, summary: { rows: 1 } });
      expect(texts(second.warnings)).toEqual([[1, 'The location already has 4 on hand. The import will add to it']]);
    });
  });

  it('counts the products it will set up, or reports them when it may not', async () => {
    await inTx(async (trx) => {
      const a = await prepareCatalog(trx);
      const csv = `${header()}
,${a.bulkName.toLowerCase()},${LOCATION_NAME},2,,,1.25
${a.serialSku},,${LOCATION_NAME},1,OB-SETTINGS-1,,5.00`;
      expect((await preview(trx, csv)).summary).toMatchObject({ settings_to_create: 2, total_value_cents: 750 });
      const refused = await preview(trx, csv, { createMissingSettings: false });
      expect(texts(refused.errors)).toEqual([1, 2].map((row) => [row, 'Stock tracking is not set up for this product']));
    });
  });

  it('does not guess how to track a new product whose rows disagree, and goes by the settings of a known one', async () => {
    await inTx(async (trx) => {
      const a = await prepareCatalog(trx);
      const csv = `${header()}\n${a.serialSku},,${LOCATION_NAME},2,,,\n${a.serialSku},,${LOCATION_NAME},1,OB-MIX-1,,`;
      expect((await preview(trx, csv)).error_rows).toEqual([1, 2]);
      await setupSettings(trx, SER_SERVICE, true);
      expect(texts((await preview(trx, csv)).errors)).toEqual([[1, 'This product is tracked by serial number, and the row has none']]);
    });
  });

  it('cuts long lists short and still names every row that cannot be imported', async () => {
    await inTx(async (trx) => {
      const result = await preview(trx, `${header()}\n${`NO-SUCH-SKU,,${LOCATION_NAME},1,,,\n`.repeat(2500)}`);
      expect(result.errors.count).toBe(2500);
      expect(result.errors.first).toHaveLength(20);
      expect(result.error_rows).toHaveLength(2500);
    });
  });
});
