'use strict';

/**
 * REST idempotency for dated recurring-unit revisions (mid-period true-ups).
 *
 * Adds nullable `idempotency_key` and `request_fingerprint` to
 * contract_line_unit_pricing_revisions plus a partial unique index so one
 * client-supplied key identifies at most one revision per
 * (tenant, contract line, service, config).
 *
 * Citus: the index leads with the distribution column `tenant`. Both columns
 * are nullable and the index is partial (`idempotency_key IS NOT NULL`), and
 * no existing row has a key, so building it cannot hit duplicate rows left in
 * the coordinator's stale local heap (see citus-migration-gotchas, Gotcha 1).
 */

const REVISIONS = 'contract_line_unit_pricing_revisions';
const INDEX = 'ux_contract_line_unit_pricing_revisions_idempotency_key';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(REVISIONS))) return;
  if (!(await knex.schema.hasColumn(REVISIONS, 'idempotency_key'))) {
    await knex.raw(`ALTER TABLE ${REVISIONS} ADD COLUMN idempotency_key text`);
  }
  if (!(await knex.schema.hasColumn(REVISIONS, 'request_fingerprint'))) {
    await knex.raw(`ALTER TABLE ${REVISIONS} ADD COLUMN request_fingerprint text`);
  }
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS ${INDEX}
    ON ${REVISIONS} (tenant, contract_line_id, service_id, config_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(REVISIONS))) return;
  await knex.raw(`DROP INDEX IF EXISTS ${INDEX}`);
  if (await knex.schema.hasColumn(REVISIONS, 'request_fingerprint')) {
    await knex.raw(`ALTER TABLE ${REVISIONS} DROP COLUMN request_fingerprint`);
  }
  if (await knex.schema.hasColumn(REVISIONS, 'idempotency_key')) {
    await knex.raw(`ALTER TABLE ${REVISIONS} DROP COLUMN idempotency_key`);
  }
};

// Citus: ALTER TABLE / CREATE INDEX on a distributed table must not run inside
// a transaction block alongside other DDL.
exports.config = { transaction: false };
