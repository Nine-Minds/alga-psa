/**
 * Ticket material billing mode and contract attribution.
 *
 * `billing_mode` decides whether invoicing may ever pick a ticket material up:
 *   - 'billable'          (default) - billed as before, including an explicit $0 rate
 *   - 'non_billable'      - consumed stock/COGS/history only, never invoiced
 *   - 'contract_covered'  - same exclusion, attributed to an optional contract
 * Every existing row backfills to 'billable', so nothing changes for anyone
 * until a later change starts writing the other modes.
 *
 * `contract_id` is an optional link to the covering contract. The composite FK
 * (tenant, contract_id) -> contracts must null only `contract_id` when the
 * contract is deleted - a bare ON DELETE SET NULL would also null `tenant` and
 * strip tenancy from the row (see 20260611150000). So:
 *   - PG 15+ on plain Postgres: ON DELETE SET NULL (contract_id)
 *   - Citus or PG < 15: NO ACTION (Citus refuses SET NULL when the distribution
 *     key is part of the FK; the column-targeted form does not exist < PG 15).
 *     There, Contract.delete (and the default-contract cleanup on client delete)
 *     detach materials explicitly by nulling ticket_materials.contract_id first.
 * The FK goes through ensureCompositeFk, which skips it when `contracts` and
 * `ticket_materials` differ in Citus distribution.
 *
 * ticket_materials already holds rows, so the CHECK is added NOT VALID here (no
 * full-table scan under ACCESS EXCLUSIVE). 20261203100100 validates it and
 * builds the (tenant, contract_id) index CONCURRENTLY outside a transaction.
 */

const { ensureCompositeFk } = require('./utils/citusDistribution.cjs');

const TABLE = 'ticket_materials';
const CHECK = 'ticket_materials_billing_mode_check';
const FK = 'ticket_materials_tenant_contract_id_foreign';

async function contractFkOnDelete(knex) {
  const { rows: [{ v }] } = await knex.raw("SELECT current_setting('server_version_num')::int AS v");
  const { rows } = await knex.raw("SELECT 1 FROM pg_extension WHERE extname = 'citus' LIMIT 1");
  return v >= 150000 && rows.length === 0 ? 'SET NULL (contract_id)' : undefined;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'billing_mode'))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'billable'`);
  }
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(
    `ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} ` +
      `CHECK (billing_mode IN ('billable', 'non_billable', 'contract_covered')) NOT VALID`,
  );

  if (!(await knex.schema.hasColumn(TABLE, 'contract_id'))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN contract_id UUID NULL`);
  }

  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: FK,
    columns: ['tenant', 'contract_id'],
    referencedTable: 'contracts',
    referencedColumns: ['tenant', 'contract_id'],
    onDelete: await contractFkOnDelete(knex),
  });
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${FK}`);
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS contract_id`);
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS billing_mode`);
};
