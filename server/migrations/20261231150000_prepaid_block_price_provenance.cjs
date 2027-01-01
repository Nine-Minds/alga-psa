'use strict';

/**
 * Rate provenance on prepaid block prices, step 1 of 2.
 *
 * Plan: docs/plans/2026-12-31-prepaid-block-catalog-pricing/PRD.md (FR1).
 *
 * Mirrors 20260912110000_add_rate_provenance_to_contract_lines.cjs on the three
 * prepaid block config tables so a block price can follow the catalog:
 *
 *   inherited    block_price must be NULL      priced from the catalog at each issuance
 *   custom       block_price must be NOT NULL  a human chose this
 *   unreviewed   block_price must be NOT NULL  legacy row; bills as today; not yet classified
 *
 * Backfill is money-neutral: every existing row has a stored price, so every
 * existing row becomes `unreviewed` and bills exactly as before. Only NULLs are
 * filled, in batches per tenant, so a rerun never overwrites a stored choice.
 *
 * The CHECKs are added NOT VALID (they already bind every new or updated row)
 * and validated by 20261231150100. The index is built CONCURRENTLY so writers
 * of block configs are never blocked.
 *
 * Constraint names use the tables' existing `_ck` suffix; constraint and index
 * names stay under the 63-character identifier limit for the longest table name.
 */

// Table and primary key column (besides tenant) of each block config table.
// Each table is handled by a call with literal arguments so migration-lint can
// read every statement.
const TABLES = [
  'contract_line_prepaid_blocks',
  'contract_template_line_prepaid_blocks',
  'contract_line_preset_prepaid_blocks',
];
const COLUMN = 'block_price_provenance';
const BATCH = 1000;

const hasTable = async (knex, table) => {
  try {
    return await knex.schema.hasTable(table);
  } catch {
    return false;
  }
};

async function backfill(knex, table, key, provenance, priceCondition) {
  const { rows: tenants } = await knex.raw(
    `SELECT DISTINCT tenant FROM ${table} WHERE ${COLUMN} IS NULL`,
  );
  for (const { tenant } of tenants) {
    let updated;
    do {
      ({ rowCount: updated } = await knex.raw(
        `
        UPDATE ${table}
           SET ${COLUMN} = ?
         WHERE tenant = ?
           AND ${key} IN (
             SELECT ${key} FROM ${table}
              WHERE tenant = ?
                AND ${COLUMN} IS NULL
                AND block_price ${priceCondition}
              LIMIT ?
           )
      `,
        [provenance, tenant, tenant, BATCH],
      ));
    } while (updated === BATCH);
  }
}

async function addProvenance(knex, table, key) {
  if (!(await hasTable(knex, table))) {
    return;
  }

    await knex.raw(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${COLUMN} text`);
    await knex.raw(`ALTER TABLE ${table} ALTER COLUMN block_price DROP NOT NULL`);

    await backfill(knex, table, key, 'unreviewed', 'IS NOT NULL');
    await backfill(knex, table, key, 'inherited', 'IS NULL');

    await knex.raw(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_price_prov_ck`);
    await knex.raw(`
      ALTER TABLE ${table} ADD CONSTRAINT ${table}_price_prov_ck
      CHECK (${COLUMN} IS NULL OR ${COLUMN} IN ('custom', 'inherited', 'unreviewed')) NOT VALID
    `);

    await knex.raw(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_price_prov_pair_ck`);
    await knex.raw(`
      ALTER TABLE ${table} ADD CONSTRAINT ${table}_price_prov_pair_ck
      CHECK (
        ${COLUMN} IS NULL
        OR (${COLUMN} = 'inherited' AND block_price IS NULL)
        OR (${COLUMN} IN ('custom', 'unreviewed') AND block_price IS NOT NULL)
      ) NOT VALID
    `);

    // Rate Review scans `unreviewed` rows per tenant.
    await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${table}_price_prov ON ${table} (tenant, ${COLUMN})`);
}

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await addProvenance(knex, 'contract_line_prepaid_blocks', 'contract_line_id');
  await addProvenance(knex, 'contract_template_line_prepaid_blocks', 'template_line_id');
  await addProvenance(knex, 'contract_line_preset_prepaid_blocks', 'preset_id');
};

exports.down = async function down(knex) {
  for (const table of TABLES) {
    if (!(await hasTable(knex, table))) {
      continue;
    }

    const inherited = await knex.raw(`SELECT COUNT(*)::int AS count FROM ${table} WHERE block_price IS NULL`);
    const count = inherited.rows?.[0]?.count ?? 0;
    if (count > 0) {
      throw new Error(
        `Cannot roll back prepaid block price provenance: ${count} row(s) in ${table} follow the catalog ` +
          '(block_price IS NULL). Set an explicit block_price on those rows before rolling back.',
      );
    }
  }

  for (const table of TABLES) {
    if (!(await hasTable(knex, table))) {
      continue;
    }
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS idx_${table}_price_prov`);
    await knex.raw(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_price_prov_pair_ck`);
    await knex.raw(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_price_prov_ck`);
    await knex.raw(`ALTER TABLE ${table} ALTER COLUMN block_price SET NOT NULL`);
    await knex.raw(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${COLUMN}`);
  }
};