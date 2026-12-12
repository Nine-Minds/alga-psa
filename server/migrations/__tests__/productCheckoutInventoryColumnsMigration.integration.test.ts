import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

/**
 * Behavioral DB integration test for S16 migrations (F052, F053):
 * - 20261211120000_add_product_checkout_inventory_columns.cjs
 * - 20261211120100_validate_product_checkout_inventory_constraints.cjs
 *
 * Verifies:
 * - stock_locations.client_id column, idx_stock_locations_client index,
 *   stock_locations_client_fk (validated), and stock_locations_type_check widened
 *   to accept 'client_site' while rejecting invalid values.
 * - product_inventory_settings.asset_role (default 'none', 4 allowed values,
 *   validated CHECK rejecting invalid values) and requestable (default false).
 * - stock_movements.movement_type widened to accept 'issue_out' and 'issue_in'
 *   alongside all prior types while rejecting invalid values.
 * - Full idempotency when re-running step 1 and step 2 after completion.
 */

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void> };

const step1: Migration = require(
  path.resolve(__dirname, '../20261211120000_add_product_checkout_inventory_columns.cjs'),
);
const step2: Migration = require(
  path.resolve(__dirname, '../20261211120100_validate_product_checkout_inventory_constraints.cjs'),
);

const LOC_TYPE_CHECK = 'stock_locations_type_check';
const LOC_TYPE_OLD = "CHECK (location_type IN ('warehouse', 'van', 'office', 'other'))";
const LOC_TYPE_NEW =
  "CHECK (location_type IN ('warehouse', 'van', 'office', 'other', 'client_site'))";

const MOV_TYPE_CHECK = 'stock_movements_type_check';
const MOV_TYPE_OLD =
  "CHECK (movement_type IN ('receipt','consume','adjust','transfer_out','transfer_in','return_restock','return_defective','rma_out','rma_in','loan_out','loan_in','retire'))";
const MOV_TYPE_NEW =
  "CHECK (movement_type IN ('receipt','consume','adjust','transfer_out','transfer_in','return_restock','return_defective','rma_out','rma_in','loan_out','loan_in','retire','issue_out','issue_in'))";

let db: Knex;
const tenantIds: string[] = [];

async function getConstraints(
  tableName: string,
  likePattern: string,
): Promise<Array<{ name: string; validated: boolean; def: string }>> {
  const { rows } = await db.raw(
    `SELECT conname AS name, convalidated AS validated, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = ?::regclass AND conname LIKE ?
      ORDER BY conname`,
    [tableName, likePattern],
  );
  return rows;
}

async function seedTenantWithCatalog(): Promise<{
  tenant: string;
  clientId: string;
  serviceId: string;
  locationId: string;
}> {
  const tenant = randomUUID();
  const clientId = randomUUID();
  const serviceTypeId = randomUUID();
  const serviceId = randomUUID();
  const locationId = randomUUID();
  tenantIds.push(tenant);

  await db('tenants').insert({
    tenant,
    client_name: `S16 Mig ${tenant.slice(0, 8)}`,
    email: `s16-mig-${tenant.slice(0, 8)}@example.com`,
  });

  await db('clients').insert({
    tenant,
    client_id: clientId,
    client_name: `Client ${tenant.slice(0, 6)}`,
  });

  await db('service_types').insert({
    tenant,
    id: serviceTypeId,
    name: `Hardware ${tenant.slice(0, 6)}`,
    is_active: true,
    order_number: 1,
  });

  await db('service_catalog').insert({
    tenant,
    service_id: serviceId,
    service_name: `Accessory ${tenant.slice(0, 6)}`,
    custom_service_type_id: serviceTypeId,
    billing_method: 'fixed',
    item_kind: 'product',
    default_rate: 2500,
  });

  await db('stock_locations').insert({
    tenant,
    location_id: locationId,
    name: `Main Warehouse ${tenant.slice(0, 6)}`,
    location_type: 'warehouse',
    is_default: true,
    is_active: true,
  });

  return { tenant, clientId, serviceId, locationId };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ runSeeds: false });
}, 180_000);

afterAll(async () => {
  if (!db) return;
  for (const tenant of tenantIds) {
    await db
      .transaction(async (trx) => {
        await trx.raw("SET LOCAL session_replication_role = 'replica'");
        await trx('stock_movements').where({ tenant }).del();
      })
      .catch(() => undefined);
    for (const tableName of [
      'stock_levels',
      'product_inventory_settings',
      'stock_locations',
      'service_catalog',
      'service_types',
      'clients',
    ]) {
      await db(tableName).where({ tenant }).del().catch(() => undefined);
    }
    await db('tenants').where({ tenant }).del().catch(() => undefined);
  }

  // Ensure constraints are left in the migrated validated state even if a test fails mid-way.
  await db
    .raw(`ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS ${LOC_TYPE_CHECK}_v2`)
    .catch(() => undefined);
  await db
    .raw(`ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS ${LOC_TYPE_CHECK}`)
    .catch(() => undefined);
  await db
    .raw(`ALTER TABLE stock_locations ADD CONSTRAINT ${LOC_TYPE_CHECK} ${LOC_TYPE_NEW}`)
    .catch(() => undefined);

  await db
    .raw(`ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS ${MOV_TYPE_CHECK}_v2`)
    .catch(() => undefined);
  await db
    .raw(`ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS ${MOV_TYPE_CHECK}`)
    .catch(() => undefined);
  await db
    .raw(`ALTER TABLE stock_movements ADD CONSTRAINT ${MOV_TYPE_CHECK} ${MOV_TYPE_NEW}`)
    .catch(() => undefined);

  await db.destroy().catch(() => undefined);
}, 180_000);

describe('S16 product checkout inventory migrations (F052, F053)', () => {
  it('widens stock_locations_type_check and stock_movements_type_check across step 1 -> step 2 and validates all constraints', async () => {
    // Reset the two widened checks to their pre-S16 definitions (NOT VALID so any existing
    // rows don't interfere with setup) and un-validate the new FK/role check by dropping them.
    await db.raw(`ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS ${LOC_TYPE_CHECK}_v2`);
    await db.raw(`ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS ${LOC_TYPE_CHECK}`);
    await db.raw(`ALTER TABLE stock_locations ADD CONSTRAINT ${LOC_TYPE_CHECK} ${LOC_TYPE_OLD} NOT VALID`);
    await db.raw('ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS stock_locations_client_fk');

    await db.raw(
      'ALTER TABLE product_inventory_settings DROP CONSTRAINT IF EXISTS product_inventory_settings_asset_role_check',
    );

    await db.raw(`ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS ${MOV_TYPE_CHECK}_v2`);
    await db.raw(`ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS ${MOV_TYPE_CHECK}`);
    await db.raw(`ALTER TABLE stock_movements ADD CONSTRAINT ${MOV_TYPE_CHECK} ${MOV_TYPE_OLD} NOT VALID`);

    // Run step 1: adds NOT VALID constraints and _v2 widened checks alongside originals.
    await step1.up(db);

    const locChecksBetween = await getConstraints('stock_locations', `${LOC_TYPE_CHECK}%`);
    expect(locChecksBetween.map((c) => c.name)).toEqual([LOC_TYPE_CHECK, `${LOC_TYPE_CHECK}_v2`]);

    const movChecksBetween = await getConstraints('stock_movements', `${MOV_TYPE_CHECK}%`);
    expect(movChecksBetween.map((c) => c.name)).toEqual([MOV_TYPE_CHECK, `${MOV_TYPE_CHECK}_v2`]);

    const fkBetween = await getConstraints('stock_locations', 'stock_locations_client_fk');
    expect(fkBetween).toHaveLength(1);
    expect(fkBetween[0].validated).toBe(false);

    const roleBetween = await getConstraints(
      'product_inventory_settings',
      'product_inventory_settings_asset_role_check',
    );
    expect(roleBetween).toHaveLength(1);
    expect(roleBetween[0].validated).toBe(false);

    // Run step 2: validates FK + asset_role check and promotes widened checks under original names.
    await step2.up(db);

    const locChecksAfter = await getConstraints('stock_locations', `${LOC_TYPE_CHECK}%`);
    expect(locChecksAfter).toHaveLength(1);
    expect(locChecksAfter[0].name).toBe(LOC_TYPE_CHECK);
    expect(locChecksAfter[0].validated).toBe(true);
    expect(locChecksAfter[0].def).toContain("'client_site'");

    const fkAfter = await getConstraints('stock_locations', 'stock_locations_client_fk');
    expect(fkAfter).toHaveLength(1);
    expect(fkAfter[0].validated).toBe(true);

    const roleAfter = await getConstraints(
      'product_inventory_settings',
      'product_inventory_settings_asset_role_check',
    );
    expect(roleAfter).toHaveLength(1);
    expect(roleAfter[0].validated).toBe(true);

    const movChecksAfter = await getConstraints('stock_movements', `${MOV_TYPE_CHECK}%`);
    expect(movChecksAfter).toHaveLength(1);
    expect(movChecksAfter[0].name).toBe(MOV_TYPE_CHECK);
    expect(movChecksAfter[0].validated).toBe(true);
    expect(movChecksAfter[0].def).toContain("'issue_out'");
    expect(movChecksAfter[0].def).toContain("'issue_in'");

    // Verify partial index exists on stock_locations(tenant, client_id).
    const idxResult = await db.raw(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'stock_locations' AND indexname = 'idx_stock_locations_client'`,
    );
    expect(idxResult.rows).toHaveLength(1);
    expect(idxResult.rows[0].indexdef).toContain('client_id IS NOT NULL');
  });

  it('enforces stock_locations.client_id + client_site, product_inventory_settings defaults/checks, and stock_movements types', async () => {
    const { tenant, clientId, serviceId, locationId } = await seedTenantWithCatalog();

    // F052: client_site stock location with valid client_id succeeds.
    const clientLocId = randomUUID();
    await db('stock_locations').insert({
      tenant,
      location_id: clientLocId,
      name: 'Acme Spare Closet',
      location_type: 'client_site',
      client_id: clientId,
      is_default: false,
      is_active: true,
    });
    const insertedLoc = await db('stock_locations')
      .where({ tenant, location_id: clientLocId })
      .first();
    expect(insertedLoc.location_type).toBe('client_site');
    expect(insertedLoc.client_id).toBe(clientId);

    // Invalid location_type is rejected.
    await expect(
      db('stock_locations').insert({
        tenant,
        location_id: randomUUID(),
        name: 'Bad Location Type',
        location_type: 'spaceship',
        is_default: false,
        is_active: true,
      }),
    ).rejects.toThrow(/stock_locations_type_check/);

    // Invalid client_id is rejected by composite FK.
    await expect(
      db('stock_locations').insert({
        tenant,
        location_id: randomUUID(),
        name: 'Orphan Client Pool',
        location_type: 'client_site',
        client_id: randomUUID(),
        is_default: false,
        is_active: true,
      }),
    ).rejects.toThrow(/stock_locations_client_fk/);

    // F053: product_inventory_settings defaults (asset_role='none', requestable=false).
    await db('product_inventory_settings').insert({
      tenant,
      service_id: serviceId,
      track_stock: true,
    });
    const pisDefault = await db('product_inventory_settings')
      .where({ tenant, service_id: serviceId })
      .first();
    expect(pisDefault.asset_role).toBe('none');
    expect(pisDefault.requestable).toBe(false);

    // All 4 valid asset_role values and requestable=true are accepted.
    for (const role of ['none', 'accessory', 'consumable', 'component'] as const) {
      await db('product_inventory_settings')
        .where({ tenant, service_id: serviceId })
        .update({ asset_role: role, requestable: role === 'accessory' });
      const row = await db('product_inventory_settings')
        .where({ tenant, service_id: serviceId })
        .first();
      expect(row.asset_role).toBe(role);
      expect(row.requestable).toBe(role === 'accessory');
    }

    // Invalid asset_role is rejected.
    await expect(
      db('product_inventory_settings')
        .where({ tenant, service_id: serviceId })
        .update({ asset_role: 'hardware' }),
    ).rejects.toThrow(/product_inventory_settings_asset_role_check/);

    // F053: stock_movements accepts issue_out, issue_in, and prior movement types, and rejects invalid ones.
    for (const movementType of ['receipt', 'consume', 'issue_out', 'issue_in', 'loan_out', 'loan_in']) {
      await db('stock_movements').insert({
        tenant,
        movement_type: movementType,
        service_id: serviceId,
        from_location_id: movementType.endsWith('_out') || movementType === 'consume' ? locationId : null,
        to_location_id: movementType.endsWith('_in') || movementType === 'receipt' ? locationId : null,
        quantity: 1,
        source_doc_type: movementType.startsWith('issue_') ? 'checkout' : 'manual',
      });
    }

    await expect(
      db('stock_movements').insert({
        tenant,
        movement_type: 'bogus_movement',
        service_id: serviceId,
        to_location_id: locationId,
        quantity: 1,
      }),
    ).rejects.toThrow(/stock_movements_type_check/);
  });

  it('is fully idempotent when step 1 and step 2 are re-run on an already-migrated schema', async () => {
    await step1.up(db);
    await step2.up(db);

    for (const [tableName, name] of [
      ['stock_locations', 'stock_locations_client_fk'],
      ['stock_locations', LOC_TYPE_CHECK],
      ['product_inventory_settings', 'product_inventory_settings_asset_role_check'],
      ['stock_movements', MOV_TYPE_CHECK],
    ] as const) {
      const checks = await getConstraints(tableName, `${name}%`);
      expect(checks).toHaveLength(1);
      expect(checks[0].name).toBe(name);
      expect(checks[0].validated).toBe(true);
    }
  });
});
