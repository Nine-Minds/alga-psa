/**
 * Opening stock balances CSV import as a job of the migration engine, on a real database with real roles and bundles:
 * what a row adds, what is never added twice, and what the user may not add to.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  captureJobs, deliver, latestJob, queueImport, readImport, runImport, useDirectDatabaseEndpoint,
} from '../../../../test-utils/recordsImportHarness';
import { grantUserPermissions, revokeTestRole } from '../../../../test-utils/rbacTestHelpers';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, onMovement: null as null | ((serviceId: string) => Promise<void> | void) }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: ref.knex, tenant })) };
});
// Stock movements publish nothing, so this is the place to act between two rows.
vi.mock('@alga-psa/shared/lib/inventory/stockMovements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/shared/lib/inventory/stockMovements')>();
  return {
    ...actual,
    recordStockMovement: async (...args: Parameters<typeof actual.recordStockMovement>) => {
      const movement = await actual.recordStockMovement(...args);
      await ref.onMovement?.(args[2].service_id);
      return movement;
    },
  };
});

import { validateOpeningBalance } from '@alga-psa/inventory/lib/openingBalanceCsv';
import { receiveStockCore } from '@alga-psa/inventory/lib/receive';
import { inImportOrder, readOpeningBalanceRows, toImportFileRow } from '@alga-psa/inventory/lib/recordsImport/openingBalanceRows';
import * as imports from '@alga-psa/jobs/lib/migrations/recordsImport/service';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';

// RECORDS_IMPORT_MEASURE_ROWS=20000 makes the whole-file case the measurement in the plan folder.
const FILE_ROWS = Number(process.env.RECORDS_IMPORT_MEASURE_ROWS || 1000);
const HEADER = 'sku,product,location,quantity,serial_number,mac_address,unit_cost';
const INVENTORY = [{ resource: 'inventory', action: 'create' }, { resource: 'inventory', action: 'read' }];

describe('opening stock balances CSV import', () => {
  let db: Knex;
  let tenant: string;
  let adminId: string;
  let otherAdminId: string;
  let restrictedId: string;
  let serviceTypeId: string;
  let sequence = 0;
  const locations: Record<'main' | 'second' | 'alphaSite' | 'charlieSite' | 'ownVan' | 'otherVan' | 'managedVan' | 'closed', string> = {
    main: '', second: '', alphaSite: '', charlieSite: '', ownVan: '', otherVan: '', managedVan: '', closed: '',
  };

  const table = (name: string) => db(name).where({ tenant });

  interface TestProduct { id: string; sku: string; name: string }
  const createProduct = async (settings?: { serialized?: boolean; track?: boolean; average?: number }): Promise<TestProduct> => {
    sequence += 1;
    const product = { id: randomUUID(), sku: `SKU-${sequence}`, name: `Product ${sequence}` };
    await db('service_catalog').insert({
      tenant, service_id: product.id, service_name: product.name, sku: product.sku, item_kind: 'product', billing_method: 'usage',
      custom_service_type_id: serviceTypeId, default_rate: 5000, unit_of_measure: 'unit', is_active: true,
    });
    if (settings) {
      await db('product_inventory_settings').insert({
        tenant, service_id: product.id, track_stock: settings.track ?? true, is_serialized: settings.serialized ?? false,
        average_cost: settings.average ?? null, cost_currency: 'USD',
      });
    }
    return product;
  };

  type Options = { userId?: string; batchLabel?: string; createMissingSettings?: boolean };
  const request = (rows: object[], { userId = adminId, ...options }: Options = {}) =>
    ({ tenant, userId, recordType: 'opening_stock_balances', rows, options });
  const run = (rows: object[], options?: Options) => runImport(db, request(rows, options));
  const told = (result: { rows: Array<{ outcome: string | null; messageKey?: string }> }) =>
    result.rows.map((row) => (row.outcome === 'created' ? 'created' : `${row.outcome} ${row.messageKey?.split('.').at(-1)}`));

  const onHand = async (serviceId: string, locationId = locations.main) =>
    Number((await table('stock_levels').where({ service_id: serviceId, location_id: locationId }).first())?.quantity_on_hand ?? 0);
  const settingsOf = (serviceId: string) => table('product_inventory_settings').where({ service_id: serviceId }).first();
  const movementsOf = (serviceId: string) => table('stock_movements').where({ service_id: serviceId }).orderBy('created_at');
  /** Everything an import can change about these products. */
  const stockOf = async (...products: TestProduct[]) => {
    const ids = products.map((product) => product.id);
    const rows = (name: string, ...order: string[]) => table(name).whereIn('service_id', ids).orderBy(['service_id', ...order]);
    return {
      levels: (await rows('stock_levels', 'location_id')).map((row) => [row.service_id, row.location_id, row.quantity_on_hand]),
      units: (await rows('stock_units', 'serial_number')).map((row) => [row.serial_number, row.location_id]),
      movements: (await rows('stock_movements', 'movement_id')).map((row) => row.movement_id),
      settings: (await rows('product_inventory_settings')).map((row) => [row.service_id, row.average_cost, row.is_serialized]),
    };
  };
  const preview = (csv: string, { userId = adminId, ...options }: Options = {}) => db.transaction((trx) => validateOpeningBalance(
    { trx, tenant, user: { user_id: userId, tenant, user_type: 'internal', roles: [] } as any }, csv, options,
  ));
  /** The rows a dialog would send if it sent every row. */
  const fileRows = (csv: string) => readOpeningBalanceRows(csv).rows.map(toImportFileRow);
  /** The rows the dialog sends, without the ones the preview refused. */
  const sentRows = (csv: string, refused: readonly number[] = []) =>
    inImportOrder(readOpeningBalanceRows(csv).rows.filter((row) => !refused.includes(row.rowNumber))).map(toImportFileRow);

  beforeAll(async () => {
    db = await createTestDbConnection();
    useDirectDatabaseEndpoint();
    ref.knex = db;
    tenant = await createTenant(db, 'CSV opening stock');
    [adminId, otherAdminId, restrictedId] = [await createUser(db, tenant), await createUser(db, tenant), await createUser(db, tenant)];
    for (const userId of [adminId, otherAdminId, restrictedId]) await grantUserPermissions(db, tenant, userId, INVENTORY);
    serviceTypeId = randomUUID();
    await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Stock', is_active: true, order_number: 901 });
    const [alpha, charlie] = [await createClient(db, tenant, 'Alpha'), await createClient(db, tenant, 'Charlie')];
    for (const [name, row] of Object.entries({
      main: { name: 'Main Warehouse' }, second: { name: 'Second Warehouse' }, closed: { name: 'Closed Warehouse', is_active: false },
      alphaSite: { name: 'Alpha site', location_type: 'client_site', client_id: alpha },
      charlieSite: { name: 'Charlie site', location_type: 'client_site', client_id: charlie },
      ownVan: { name: 'Own van', location_type: 'van', assigned_user_id: restrictedId },
      otherVan: { name: 'Other van', location_type: 'van', assigned_user_id: otherAdminId },
      managedVan: { name: 'Managed van', location_type: 'van', assigned_user_id: otherAdminId, manager_user_id: restrictedId },
    }) as Array<[keyof typeof locations, object]>) {
      locations[name] = randomUUID();
      await db('stock_locations').insert({ tenant, location_id: locations[name], location_type: 'warehouse', is_active: true, ...row });
    }

    const bundle = await createAuthorizationBundle(db, { tenant, name: 'alpha only', actorUserId: adminId });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [alpha] }, actorUserId: adminId,
    });
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: adminId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restrictedId, actorUserId: adminId });
  }, 900_000);
  afterAll(async () => { await db?.destroy(); });
  beforeEach(() => { captureJobs(); ref.onMovement = null; });

  it('adds quantities and units as receipts and sets up products that were not tracked', async () => {
    const [bulk, serial] = [await createProduct(), await createProduct()];
    const result = await run([
      { sku: ` ${bulk.sku.toLowerCase()} `, location: 'main warehouse', quantity: ' 3 ', unit_cost: '2.50' },
      { product: bulk.name.toUpperCase(), location: 'Second Warehouse', quantity: '2' },
      { sku: serial.sku, location: 'Main Warehouse', quantity: '1', serial_number: 'SN-1', mac_address: 'AA:00:00:00:00:01', unit_cost: '10' },
      { sku: 'no such sku', product: serial.name, location: 'Main Warehouse', serial_number: 'SN-2' },
    ], { batchLabel: 'Day one' });

    expect(result.job.state).toBe('completed');
    expect(told(result)).toEqual(Array(4).fill('created'));
    expect([await onHand(bulk.id), await onHand(bulk.id, locations.second), await onHand(serial.id)]).toEqual([3, 2, 2]);
    expect(await settingsOf(bulk.id)).toMatchObject({ track_stock: true, is_serialized: false, average_cost: '250' });
    expect(await settingsOf(serial.id)).toMatchObject({ track_stock: true, is_serialized: true, average_cost: null });
    expect(await movementsOf(bulk.id)).toEqual(expect.arrayContaining([expect.objectContaining({
      movement_id: result.rows[0].recordId, movement_type: 'receipt', quantity: 3, to_location_id: locations.main, unit_id: null, unit_cost: '250',
      cost_currency: 'USD', reason: 'opening_balance_import: Day one', performed_by: adminId,
    })]));
    const unit = await table('stock_units').where({ service_id: serial.id, serial_number: 'SN-1' }).first();
    expect(unit).toMatchObject({ mac_address: 'AA:00:00:00:00:01', status: 'in_stock', location_id: locations.main, unit_cost: '1000' });
    expect((await movementsOf(serial.id)).find((movement) => movement.unit_id === unit.unit_id)).toMatchObject({ movement_id: result.rows[2].recordId, quantity: 1 });

    const user = { user_id: adminId, tenant, user_type: 'internal', roles: [] } as any;
    const listed = await imports.getRecordsImportResults(db, tenant, user, result.migrationJobId, { page: 1, pageSize: 10, onlyProblems: false });
    expect(listed.rows[0]).toMatchObject({ name: bulk.name, detail: 'Main Warehouse' });
  });

  it('moves the average cost as receipts do, and leaves quantities without a cost out of it', async () => {
    const product = await createProduct({ average: 100 });
    await db('stock_levels').insert({ tenant, service_id: product.id, location_id: locations.alphaSite, quantity_on_hand: 10 });
    const csv = [HEADER, `${product.sku},,Main Warehouse,10,,,`, `${product.sku},,Second Warehouse,10,,,4`].join('\n');
    expect(told(await run(sentRows(csv)))).toEqual(['created', 'created']);
    expect((await settingsOf(product.id)).average_cost).toBe('250'); // (10 x 1.00 + 10 x 4.00) / 20, whatever the order in the file
  });

  it('keeps the average cost of the stock on hand when the same label is used again later', async () => {
    const consume = (product: TestProduct, quantity: number) => db.transaction((trx) => recordStockMovement(trx, tenant, {
      movement_type: 'consume', service_id: product.id, quantity, from_location_id: locations.main, performed_by: adminId,
    }));
    const [product, legacy, byHand] = [await createProduct(), await createProduct({ average: 400 }), await createProduct({ average: 400 })];

    // 100 without a cost and 20 at 4.00, of which the 100 are used up before the next import.
    await run(sentRows([HEADER, `${product.sku},,Main Warehouse,100,,,`, `${product.sku},,Second Warehouse,20,,,4`].join('\n')));
    expect((await settingsOf(product.id)).average_cost).toBe('400');
    await consume(product, 100);

    // The same with 100 that the import before this one added.
    await db.transaction((trx) => recordStockMovement(trx, tenant, {
      movement_type: 'receipt', service_id: legacy.id, quantity: 100, to_location_id: locations.main, reason: 'opening_balance_import: opening-balance',
    }));
    await consume(legacy, 100);
    for (const { id } of [legacy, byHand]) {
      await db('stock_levels').insert({ tenant, service_id: id, location_id: locations.second, quantity_on_hand: 20 });
    }

    const rows = [product, legacy].map(({ sku }) => ({ sku, location: 'Alpha site', quantity: '10', unit_cost: '6' }));
    expect(told(await run(rows))).toEqual(['created', 'created']);
    await db.transaction((trx) => receiveStockCore(trx, tenant, adminId, {
      service_id: byHand.id, location_id: locations.alphaSite, quantity: 10, unit_cost: 600,
    }));
    // (20 x 4.00 + 10 x 6.00) / 30
    for (const { id } of [product, legacy, byHand]) expect((await settingsOf(id)).average_cost).toBe('467');
  });

  describe('nothing is added twice', () => {
    const file = (bulk: TestProduct, serial: TestProduct) => [
      { sku: bulk.sku, location: 'Main Warehouse', quantity: '5', unit_cost: '3' },
      { sku: bulk.sku, location: 'Second Warehouse', quantity: '7', unit_cost: '4' },
      { sku: serial.sku, location: 'Main Warehouse', serial_number: 'Twice-1', unit_cost: '9' },
    ];

    it('skips every row of a file that is imported again, by its user or another one', async () => {
      const [bulk, serial] = [await createProduct(), await createProduct()];
      expect(told(await run(file(bulk, serial)))).toEqual(Array(3).fill('created'));
      const before = await stockOf(bulk, serial);
      const shouted = file(bulk, serial).map((row) => ({ ...row, ...('serial_number' in row ? { serial_number: 'TWICE-1' } : {}) }));
      for (const options of [{}, { userId: otherAdminId }, { batchLabel: ' OPENING-Balance ' }]) {
        const again = await run(shouted, options);
        expect(told(again)).toEqual(['skipped alreadyImported', 'skipped alreadyImported', 'skipped serialExists']);
        expect(again).toMatchObject({ job: { state: 'completed' }, counts: { created: 0, skipped: 3, failed: 0 } });
        expect(await stockOf(bulk, serial)).toEqual(before);
      }
    });

    it('still skips after the stock was used up or moved', async () => {
      const [bulk, serial] = [await createProduct(), await createProduct()];
      await run(file(bulk, serial));
      await table('stock_levels').where({ service_id: bulk.id }).update({ quantity_on_hand: 0 });
      await table('stock_units').where({ service_id: serial.id }).update({ status: 'delivered', location_id: null });
      expect(told(await run(file(bulk, serial)))).toEqual(['skipped alreadyImported', 'skipped alreadyImported', 'skipped serialExists']);
      expect(await onHand(bulk.id)).toBe(0);
    });

    it('recognises a balance that the import before this one wrote', async () => {
      const product = await createProduct({});
      await db('stock_levels').insert({ tenant, service_id: product.id, location_id: locations.main, quantity_on_hand: 4 });
      await db('stock_movements').insert({
        tenant, movement_type: 'receipt', service_id: product.id, to_location_id: locations.main, quantity: 4, reason: 'opening_balance_import: opening-balance',
      });
      expect(told(await run([{ sku: product.sku, location: 'Main Warehouse', quantity: '4' }]))).toEqual(['skipped alreadyImported']);
      expect(await onHand(product.id)).toBe(4);
    });

    it('adds a second batch under another label, and never a serial number', async () => {
      const [bulk, serial] = [await createProduct(), await createProduct()];
      await run(file(bulk, serial));
      expect(told(await run(file(bulk, serial), { batchLabel: 'second' }))).toEqual(['created', 'created', 'skipped serialExists']);
      expect([await onHand(bulk.id), await onHand(bulk.id, locations.second), await onHand(serial.id)]).toEqual([10, 14, 1]);
    });

    it('is not fooled by a receipt that was entered by hand', async () => {
      const product = await createProduct({});
      await db('stock_movements').insert({ tenant, movement_type: 'receipt', service_id: product.id, to_location_id: locations.main, quantity: 1, source_doc_type: 'manual' });
      expect(told(await run([{ sku: product.sku, location: 'Main Warehouse', quantity: '4' }]))).toEqual(['created']);
    });

    it('skips the second of two lines for one product and location', async () => {
      const product = await createProduct();
      const row = { sku: product.sku, location: 'Main Warehouse', quantity: '4' };
      expect(told(await run([row, { ...row, sku: undefined, product: product.name, quantity: '6' }]))).toEqual(['created', 'skipped alreadyImportedOther']);
      expect(await onHand(product.id)).toBe(4);
    });

    it('imports the total once the user has corrected what the preview refused', async () => {
      /** The dialog with "Skip invalid rows" on. */
      const importValid = async (lines: string[], options?: Options) => {
        const csv = [HEADER, ...lines].join('\n');
        const checked = await preview(csv, options);
        return { refused: checked.error_rows, outcomes: told(await run(sentRows(csv, checked.error_rows), options)) };
      };
      const [pair, broken, typo, other] = await Promise.all(Array.from({ length: 4 }, () => createProduct()));
      const line = (product: TestProduct, quantity: number | string) => `${product.sku},,Main Warehouse,${quantity},,,`;
      expect(await importValid([
        line(pair, 5), line(pair, 9), line(broken, 'five'), line(broken, 9), 'Mistyped,,Main Warehouse,5,,,', line(typo, 9), line(other, 1),
      ])).toEqual({ refused: [1, 2, 3, 4, 5], outcomes: ['created', 'created'] });
      expect([await onHand(pair.id), await onHand(broken.id), await onHand(typo.id)]).toEqual([0, 0, 9]);

      // The quantity of a product nobody could recognise is not lost silently: the row says what is in and what to do.
      const corrected = [line(pair, 14), line(broken, 14), line(typo, 14), line(other, 1)];
      expect(await importValid(corrected)).toEqual({
        refused: [], outcomes: ['created', 'created', 'skipped alreadyImportedOther', 'skipped alreadyImported'],
      });
      expect(await importValid([line(typo, 5)], { batchLabel: 'the rest' })).toEqual({ refused: [], outcomes: ['created'] });
      expect([await onHand(pair.id), await onHand(broken.id), await onHand(typo.id), await onHand(other.id)]).toEqual([14, 14, 14, 1]);
    });

    it('finds nothing to do when the job is delivered again after the end', async () => {
      const [bulk, serial] = [await createProduct(), await createProduct()];
      const { migrationJobId, counts } = await run(file(bulk, serial));
      const before = await stockOf(bulk, serial);
      await deliver(latestJob(migrationJobId, 'migration_prepare'));
      await deliver(latestJob(migrationJobId));
      expect(await stockOf(bulk, serial)).toEqual(before);
      expect((await readImport(db, tenant, migrationJobId)).counts).toEqual(counts);
    });

    it('continues after an interruption in the middle of a row, each row once', async () => {
      const products = await Promise.all(Array.from({ length: 40 }, () => createProduct()));
      const id = await queueImport(db, request(products.map((product) => ({ sku: product.sku, location: 'Main Warehouse', quantity: '2', unit_cost: '1' }))));
      const stop = new AbortController();
      let written = 0;
      ref.onMovement = () => { written += 1; if (written === 30) stop.abort(); };
      await expect(deliver(latestJob(id), stop.signal)).rejects.toThrow(/interrupted/);
      ref.onMovement = null;
      // The stock of the row under way is gone with its outcome.
      expect(await table('stock_movements').whereIn('service_id', products.map((product) => product.id))).toHaveLength(29);
      await deliver(latestJob(id));
      const { job, counts } = await readImport(db, tenant, id);
      expect(job.state).toBe('completed');
      expect(counts).toEqual({ planned: 40, created: 40, updated: 0, skipped: 0, failed: 0 });
      expect((await stockOf(...products)).levels.map(([, , quantity]) => quantity)).toEqual(Array(40).fill(2));
    });

    it('adds one balance when two users write the same file at once', async () => {
      const [bulk, serial] = [await createProduct(), await createProduct()];
      const { openingBalanceRecordsImport } = await import('@alga-psa/inventory/lib/recordsImport/openingBalanceRecordsImport');
      const importer = await openingBalanceRecordsImport.createImporter(db, tenant, {});
      const write = (userId: string) => Promise.all(file(bulk, serial).map((row) => db.transaction((trx) => importer.importRow(
        { trx, tenant, user: { user_id: userId, tenant, user_type: 'internal', roles: [] } as any, existing: 'skip' }, row,
      ))));
      const outcomes = (await Promise.all([write(adminId), write(otherAdminId)])).map((results) => results.map((result) => result.outcome));
      for (const index of [0, 1, 2]) expect(outcomes.map((results) => results[index]).sort()).toEqual(['created', 'skipped']);
      expect([await onHand(bulk.id), await onHand(bulk.id, locations.second), await onHand(serial.id)]).toEqual([5, 7, 1]);
      expect(await movementsOf(bulk.id)).toHaveLength(2);
    });
  });

  it('refuses each bad row for its own reason, leaves nothing of it, and imports the rows around them', async () => {
    const [bulk, serial, off, last] = [await createProduct({}), await createProduct({ serialized: true }), await createProduct({ track: false }), await createProduct()];
    const at = { location: 'Main Warehouse' };
    await run([{ ...at, sku: serial.sku, serial_number: 'Taken', mac_address: 'BB:00:00:00:00:01' }]);
    const csv = [
      HEADER,
      `${bulk.sku},,Main Warehouse,1,,,1`,
      ',,Main Warehouse,1,,,',
      `${bulk.sku},,,1,,,`,
      `${bulk.sku},,Second Warehouse,1.5,,,`,
      `${bulk.sku},,Second Warehouse,,,,`,
      `${bulk.sku},,Second Warehouse,1,,,free`,
      `${serial.sku},,Main Warehouse,2,New-1,,`,
      'Nothing,Nowhere,Main Warehouse,1,,,',
      `${bulk.sku},,Atlantis,1,,,`,
      `${bulk.sku},,Closed Warehouse,1,,,`,
      `${off.sku},,Main Warehouse,1,,,`,
      `${bulk.sku},,Main Warehouse,1,New-2,,`,
      `${serial.sku},,Main Warehouse,1,,,`,
      `${serial.sku},,Main Warehouse,1,New-3,bb:00:00:00:00:01,`,
      `${bulk.sku},,Second Warehouse,2147483648,,,`,
      `${last.sku},,Main Warehouse,1,,,1`,
    ].join('\n');
    const checked = await preview(csv);
    const result = await run(fileRows(csv));
    expect(told(result)).toEqual([
      'created', 'failed productMissing', 'failed locationMissing', 'failed quantityInvalid', 'failed quantityMissing', 'failed costInvalid',
      'failed serialQuantity', 'failed productNotFound', 'failed locationNotFound', 'failed locationNotFound', 'failed trackingOff',
      'failed serialNotAllowed', 'failed serialNeeded', 'failed macExists', 'failed quantityInvalid', 'created',
    ]);
    expect(result).toMatchObject({ job: { state: 'completed_with_errors' }, counts: { planned: 16, created: 2, failed: 14 } });
    // The preview says the same about the same rows.
    expect(checked.errors.first.map(({ row, message }) => [row, message.key])).toEqual(
      result.rows.flatMap((row, index) => (row.outcome === 'failed' ? [[index + 1, row.messageKey]] : [])),
    );
    expect(checked.error_rows).toHaveLength(14);
    const stock = await stockOf(bulk, serial, off);
    expect(stock.levels).toEqual(expect.arrayContaining([[bulk.id, locations.main, 1], [serial.id, locations.main, 1]]));
    expect(stock.levels).toHaveLength(2);
    expect(stock.units).toEqual([['Taken', locations.main]]);
  });

  it('sets up tracking only when asked, and undoes it with the row that failed', async () => {
    const [plain, broken] = [await createProduct(), await createProduct()];
    expect(told(await run([{ sku: plain.sku, location: 'Main Warehouse', quantity: '1' }], { createMissingSettings: false }))).toEqual(['failed trackingMissing']);
    await run([{ sku: (await createProduct()).sku, location: 'Main Warehouse', serial_number: 'x', mac_address: 'CC:00:00:00:00:01' }]);
    expect(told(await run([{ sku: broken.sku, location: 'Main Warehouse', serial_number: 'y', mac_address: 'CC:00:00:00:00:01' }]))).toEqual(['failed macExists']);
    expect(await settingsOf(plain.id)).toBeUndefined();
    expect(await settingsOf(broken.id)).toBeUndefined();
  });

  it('gives one answer for a location that is hidden, somebody else\'s van or missing, also in the preview', async () => {
    const product = await createProduct({});
    await db('stock_levels').insert({ tenant, service_id: product.id, location_id: locations.charlieSite, quantity_on_hand: 7654321 });
    const names = ['Charlie site', 'Other van', 'Atlantis', 'Alpha site', 'Own van', 'Managed van', 'Main Warehouse'];
    const csv = [HEADER, ...names.map((name) => `${product.sku},,${name},1,,,`)].join('\n');
    const checked = await preview(csv, { userId: restrictedId });
    expect(checked.error_rows).toEqual([1, 2, 3]);
    expect(new Set(checked.errors.first.map(({ message }) => JSON.stringify(message))).size).toBe(1);
    expect(JSON.stringify(checked)).not.toMatch(/7654321|Charlie/);

    const result = await run(fileRows(csv), { userId: restrictedId });
    expect(told(result)).toEqual([...Array(3).fill('failed locationNotFound'), ...Array(4).fill('created')]);
    expect(new Set(result.rows.slice(0, 3).map(({ message, messageKey, messageParams }) => JSON.stringify([message, messageKey, messageParams]))).size).toBe(1);
    expect([await onHand(product.id, locations.charlieSite), await onHand(product.id, locations.otherVan)]).toEqual([7654321, 0]);
    // Someone without a limit still may not fill another technician's van, but reaches both client sites.
    expect(told(await run(fileRows(csv), { batchLabel: 'admin' }))).toEqual([
      'created', 'failed locationNotFound', 'failed locationNotFound', 'created', 'failed locationNotFound', 'failed locationNotFound', 'created',
    ]);

    // The results name a balance only while the user may see its location.
    const user = { user_id: restrictedId, tenant, user_type: 'internal', roles: [] } as any;
    const shown = async () => (await imports.getRecordsImportResults(db, tenant, user, result.migrationJobId, { page: 1, pageSize: 10, onlyProblems: false })).rows[3];
    expect(await shown()).toMatchObject({ name: product.name, detail: 'Alpha site' });
    const { client_id } = await table('stock_locations').where({ location_id: locations.charlieSite }).first();
    const { client_id: alpha } = await table('stock_locations').where({ location_id: locations.alphaSite }).first();
    await table('stock_locations').where({ location_id: locations.alphaSite }).update({ client_id });
    expect(await shown()).toMatchObject({ name: null, detail: null });
    await table('stock_locations').where({ location_id: locations.alphaSite }).update({ client_id: alpha });
  });

  it('takes the right to create inventory', async () => {
    const product = await createProduct({});
    const readerId = await createUser(db, tenant);
    await grantUserPermissions(db, tenant, readerId, [{ resource: 'inventory', action: 'read' }, { resource: 'inventory', action: 'update' }]);
    await expect(run([{ sku: product.sku, location: 'Main Warehouse', quantity: '1' }], { userId: readerId })).rejects.toThrow(/[Pp]ermission/);
    expect(await movementsOf(product.id)).toEqual([]);
  });

  it('stops when the user loses that right, keeps what was saved, and a new run adds only the rest', async () => {
    const products = await Promise.all(Array.from({ length: 40 }, () => createProduct()));
    const rows = products.map((product) => ({ sku: product.sku, location: 'Main Warehouse', quantity: '3' }));
    const userId = await createUser(db, tenant);
    const role = await grantUserPermissions(db, tenant, userId, INVENTORY);
    ref.onMovement = async () => { ref.onMovement = null; await revokeTestRole(db, tenant, role); };
    const result = await run(rows, { userId });
    expect(result.job).toMatchObject({ state: 'failed', failure_code: 'permission_denied' });
    expect(result.counts).toMatchObject({ created: 25 });

    expect((await run(rows)).counts).toMatchObject({ created: 15, skipped: 25, failed: 0 });
    expect((await stockOf(...products)).levels.map(([, , quantity]) => quantity)).toEqual(Array(40).fill(3));
  });

  it('ends with the counts of the file, from the user\'s CSV to the database, and adds nothing the second time', async () => {
    const [bulk, serial] = [
      await Promise.all(Array.from({ length: 50 }, () => createProduct())), await Promise.all(Array.from({ length: 20 }, () => createProduct())),
    ];
    const shelves = Array.from({ length: Math.ceil(FILE_ROWS / 100) }, (_, index) => ({ id: randomUUID(), name: `Shelf ${index} of ${sequence}` }));
    await db('stock_locations').insert(shelves.map(({ id, name }) => ({ tenant, location_id: id, name, location_type: 'warehouse', is_active: true })));
    // Half of the rows are quantities, one for each product and shelf. Of every 1,000 rows one names no known product.
    const lines = Array.from({ length: FILE_ROWS }, (_, index) => {
      const shelf = shelves[Math.floor(index / 100)].name;
      if (index % 1000 === 999) return `Unknown,,${shelf},1,,,`;
      const slot = Math.floor((index % 100) / 2);
      return index % 2 === 0
        ? `${bulk[slot].sku},,${shelf},${(index % 7) + 1},,,2.00`
        : `,${serial[slot % 20].name},${shelf},,Bulk-SN-${index},${index % 4 === 1 ? `MAC-${index}` : ''},15.00`;
    });
    const csv = `${HEADER}\n${lines.join('\n')}\n`;
    const unknown = Math.floor(FILE_ROWS / 1000);
    const quantity = Array.from({ length: FILE_ROWS / 2 }, (_, slot) => ((slot * 2) % 7) + 1).reduce((sum, value) => sum + value, 0);

    let started = Date.now();
    const checked = await preview(csv);
    const previewSeconds = (Date.now() - started) / 1000;
    expect(checked).toMatchObject({
      data_rows: FILE_ROWS, errors: { count: unknown }, skipped: { count: 0 },
      summary: { rows: FILE_ROWS - unknown, bulk_quantity: quantity, serialized_units: FILE_ROWS / 2 - unknown, settings_to_create: 70 },
    });
    const rows = sentRows(csv, checked.error_rows);

    const sent = FILE_ROWS - unknown;
    const expected = async (counts: object) => {
      started = Date.now();
      const result = await run(rows);
      if (process.env.RECORDS_IMPORT_MEASURE_ROWS) {
        const seconds = Math.round((Date.now() - started) / 1000);
        process.stderr.write(`RECORDS_IMPORT_MEASUREMENT ${JSON.stringify({ rows: FILE_ROWS, previewSeconds, seconds, ...result.counts })}\n`);
      }
      expect(result.counts).toEqual({ planned: sent, created: 0, updated: 0, skipped: 0, failed: 0, ...counts });
      const bulkIds = bulk.map((product) => product.id);
      const total = async (ids: string[]) => Number((await table('stock_levels').whereIn('service_id', ids).sum('quantity_on_hand as n').first() as any).n);
      expect(await total(bulkIds)).toBe(quantity);
      expect(await total(serial.map((product) => product.id))).toBe(FILE_ROWS / 2 - unknown);
      expect(await table('stock_movements').whereIn('service_id', [...bulkIds, ...serial.map((product) => product.id)])).toHaveLength(sent);
      expect(new Set((await table('product_inventory_settings').whereIn('service_id', bulkIds)).map((row) => row.average_cost))).toEqual(new Set(['200']));
    };
    await expected({ created: sent });
    expect((await preview(csv)).skipped.count).toBe(sent);
    await expected({ skipped: sent });
  }, FILE_ROWS > 1000 ? 7_200_000 : 240_000);
});
