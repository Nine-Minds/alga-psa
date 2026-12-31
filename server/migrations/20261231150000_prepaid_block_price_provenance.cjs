'use strict';

/**
 * Rate provenance on prepaid block prices.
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
 * existing row becomes `unreviewed` and bills exactly as before.
 *
 * Constraint names use the tables' existing `_ck` suffix; constraint and index
 * names stay under the 63-character identifier limit for the longest table name.
 */

const TABLES = [
  'contract_line_prepaid_blocks',
  'contract_template_line_prepaid_blocks',
  'contract_line_preset_prepaid_blocks',
];
const COLUMN = 'block_price_provenance';

const valueCheckName = (table) => `${table}_price_prov_ck`;
const pairCheckName = (table) => `${table}_price_prov_pair_ck`;
const indexName = (table) => `idx_${table}_price_prov`;

const hasColumn = async (knex, tableName, columnName) => {
  try {
    return await knex.schema.hasColumn(tableName, columnName);
  } catch {
    return false;
  }
};

const hasIndex = async (knex, name) => {
  const result = await knex.raw(
    `SELECT EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ?
    ) AS present`,
    [name],
  );
  return Boolean(result.rows?.[0]?.present);
};

const hasConstraint = async (knex, tableName, constraintName) => {
  const result = await knex.raw(
    `SELECT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = ? AND conrelid = ?::regclass
    ) AS present`,
    [constraintName, tableName],
  );
  return Boolean(result.rows?.[0]?.present);
};

exports.up = async function up(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) {
      continue;
    }

    if (!(await hasColumn(knex, table, COLUMN))) {
      await knex.raw(`ALTER TABLE ${table} ADD COLUMN ${COLUMN} text`);
    }

    await knex.raw(`ALTER TABLE ${table} ALTER COLUMN block_price DROP NOT NULL`);

    // Idempotent: only touches unclassified rows.
    await knex.raw(`
      UPDATE ${table}
      SET ${COLUMN} = CASE WHEN block_price IS NULL THEN 'inherited' ELSE 'unreviewed' END
      WHERE ${COLUMN} IS NULL
    `);

    if (!(await hasConstraint(knex, table, valueCheckName(table)))) {
      await knex.raw(`
        ALTER TABLE ${table}
        ADD CONSTRAINT ${valueCheckName(table)}
        CHECK (${COLUMN} IS NULL OR ${COLUMN} IN ('custom', 'inherited', 'unreviewed'))
      `);
    }

    if (!(await hasConstraint(knex, table, pairCheckName(table)))) {
      await knex.raw(`
        ALTER TABLE ${table}
        ADD CONSTRAINT ${pairCheckName(table)}
        CHECK (
          ${COLUMN} IS NULL
          OR (${COLUMN} = 'inherited' AND block_price IS NULL)
          OR (${COLUMN} IN ('custom', 'unreviewed') AND block_price IS NOT NULL)
        )
      `);
    }

    // Rate Review scans `unreviewed` rows per tenant.
    if (!(await hasIndex(knex, indexName(table)))) {
      await knex.raw(`CREATE INDEX ${indexName(table)} ON ${table} (tenant, ${COLUMN})`);
    }
  }
};

exports.down = async function down(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) {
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
    if (!(await knex.schema.hasTable(table))) {
      continue;
    }
    if (await hasIndex(knex, indexName(table))) {
      await knex.raw(`DROP INDEX ${indexName(table)}`);
    }
    if (await hasConstraint(knex, table, pairCheckName(table))) {
      await knex.raw(`ALTER TABLE ${table} DROP CONSTRAINT ${pairCheckName(table)}`);
    }
    if (await hasConstraint(knex, table, valueCheckName(table))) {
      await knex.raw(`ALTER TABLE ${table} DROP CONSTRAINT ${valueCheckName(table)}`);
    }
    await knex.raw(`ALTER TABLE ${table} ALTER COLUMN block_price SET NOT NULL`);
    if (await hasColumn(knex, table, COLUMN)) {
      await knex.raw(`ALTER TABLE ${table} DROP COLUMN ${COLUMN}`);
    }
  }
};

// Citus-distributed table DDL must not run inside a transaction.
exports.config = { transaction: false };
