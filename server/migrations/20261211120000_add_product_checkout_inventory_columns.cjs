'use strict';

/**
 * Product checkout inventory foundations (plan 2026-11-09-asset-checkout-parity,
 * FR-G G1/G2, FR-H H3 — F052, F053).
 *
 * Step 1 of 2 (additive, lock-safe, idempotent):
 * - F052: `stock_locations.client_id` (nullable UUID), partial index on
 *   `(tenant, client_id)`, composite FK `(tenant, client_id) -> clients` added
 *   NOT VALID when Citus distribution allows, and widen `stock_locations_type_check`
 *   to include `'client_site'` via `addWidenedCheckNotValid`.
 * - F053: `product_inventory_settings.asset_role` (`'none' | 'accessory' |
 *   'consumable' | 'component'`, default `'none'`, CHECK added NOT VALID),
 *   `product_inventory_settings.requestable` (`boolean`, default `false`), and
 *   widen `stock_movements_type_check` to include `'issue_out'` and `'issue_in'`
 *   via `addWidenedCheckNotValid`.
 *
 * Companion migration `20261211120100_validate_product_checkout_inventory_constraints.cjs`
 * validates all NOT VALID constraints and promotes the widened checks under their
 * original names.
 */

const { isFkCompatible } = require('./utils/citusDistribution.cjs');
const { addWidenedCheckNotValid } = require('./utils/widenCheckIn.cjs');

exports.config = { transaction: false };

const STOCK_LOCATIONS_TABLE = 'stock_locations';
const STOCK_LOCATIONS_CLIENT_IDX = 'idx_stock_locations_client';
const STOCK_LOCATIONS_CLIENT_FK = 'stock_locations_client_fk';
const STOCK_LOCATIONS_TYPE_CHECK = 'stock_locations_type_check';

const PIS_TABLE = 'product_inventory_settings';
const PIS_ASSET_ROLE_CHECK = 'product_inventory_settings_asset_role_check';

const STOCK_MOVEMENTS_TABLE = 'stock_movements';
const STOCK_MOVEMENTS_TYPE_CHECK = 'stock_movements_type_check';

exports.up = async function up(knex) {
  // --- F052: stock_locations.client_id + client_site ---
  if (await knex.schema.hasTable(STOCK_LOCATIONS_TABLE)) {
    if (!(await knex.schema.hasColumn(STOCK_LOCATIONS_TABLE, 'client_id'))) {
      await knex.raw('ALTER TABLE stock_locations ADD COLUMN IF NOT EXISTS client_id UUID NULL');
    }

    await knex.raw(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${STOCK_LOCATIONS_CLIENT_IDX} ` +
        `ON stock_locations (tenant, client_id) WHERE client_id IS NOT NULL`,
    );

    if (await isFkCompatible(knex, STOCK_LOCATIONS_TABLE, 'clients')) {
      const fkExists = await knex.raw(
        'SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass) AS present',
        [STOCK_LOCATIONS_CLIENT_FK, STOCK_LOCATIONS_TABLE],
      );
      if (!fkExists.rows?.[0]?.present) {
        await knex.raw(
          `ALTER TABLE stock_locations ADD CONSTRAINT ${STOCK_LOCATIONS_CLIENT_FK} ` +
            `FOREIGN KEY (tenant, client_id) REFERENCES clients (tenant, client_id) NOT VALID`,
        );
      }
    }

    await addWidenedCheckNotValid(knex, {
      table: STOCK_LOCATIONS_TABLE,
      name: STOCK_LOCATIONS_TYPE_CHECK,
      column: 'location_type',
      add: ['client_site'],
    });
  }

  // --- F053: product_inventory_settings.asset_role + requestable ---
  if (await knex.schema.hasTable(PIS_TABLE)) {
    if (!(await knex.schema.hasColumn(PIS_TABLE, 'asset_role'))) {
      await knex.raw(
        "ALTER TABLE product_inventory_settings ADD COLUMN IF NOT EXISTS asset_role TEXT NOT NULL DEFAULT 'none'",
      );
    }

    const roleCheckExists = await knex.raw(
      'SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass) AS present',
      [PIS_ASSET_ROLE_CHECK, PIS_TABLE],
    );
    if (!roleCheckExists.rows?.[0]?.present) {
      await knex.raw(
        `ALTER TABLE product_inventory_settings ADD CONSTRAINT ${PIS_ASSET_ROLE_CHECK} ` +
          `CHECK (asset_role IN ('none', 'accessory', 'consumable', 'component')) NOT VALID`,
      );
    }

    if (!(await knex.schema.hasColumn(PIS_TABLE, 'requestable'))) {
      await knex.raw(
        'ALTER TABLE product_inventory_settings ADD COLUMN IF NOT EXISTS requestable BOOLEAN NOT NULL DEFAULT false',
      );
    }
  }

  // --- F053: stock_movements issue_out / issue_in ---
  if (await knex.schema.hasTable(STOCK_MOVEMENTS_TABLE)) {
    await addWidenedCheckNotValid(knex, {
      table: STOCK_MOVEMENTS_TABLE,
      name: STOCK_MOVEMENTS_TYPE_CHECK,
      column: 'movement_type',
      add: ['issue_out', 'issue_in'],
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable(STOCK_MOVEMENTS_TABLE)) {
    await knex.raw(
      `ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS ${STOCK_MOVEMENTS_TYPE_CHECK}_v2`,
    );
  }

  if (await knex.schema.hasTable(PIS_TABLE)) {
    await knex.raw(
      `ALTER TABLE product_inventory_settings DROP CONSTRAINT IF EXISTS ${PIS_ASSET_ROLE_CHECK}`,
    );
    await knex.raw('ALTER TABLE product_inventory_settings DROP COLUMN IF EXISTS requestable');
    await knex.raw('ALTER TABLE product_inventory_settings DROP COLUMN IF EXISTS asset_role');
  }

  if (await knex.schema.hasTable(STOCK_LOCATIONS_TABLE)) {
    await knex.raw(
      `ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS ${STOCK_LOCATIONS_TYPE_CHECK}_v2`,
    );
    await knex.raw(
      `ALTER TABLE stock_locations DROP CONSTRAINT IF EXISTS ${STOCK_LOCATIONS_CLIENT_FK}`,
    );
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${STOCK_LOCATIONS_CLIENT_IDX}`);
    await knex.raw('ALTER TABLE stock_locations DROP COLUMN IF EXISTS client_id');
  }
};
