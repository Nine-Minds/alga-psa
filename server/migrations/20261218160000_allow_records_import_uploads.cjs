'use strict';

/**
 * document_upload_sessions — a third purpose, `records-import`: the CSV a user imports from the screen of the
 * records themselves (docs/architecture/records-imports.md).
 *
 * The purpose CHECK is replaced by a wider one. It is added NOT VALID, so the ALTER scans nothing under its lock;
 * 20261218160100 validates it in its own non-transactional file. Both statements share this migration's
 * transaction, so the table is never without the check. Idempotent: a check that already allows the purpose stays.
 */
const TABLE = 'document_upload_sessions';
const CHECK = 'document_upload_sessions_purpose_check';

async function replaceCheck(knex, purposes) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  // Postgres takes no bind parameters in DDL, so the list is inlined.
  await knex.raw(
    `ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} CHECK (purpose IN (${purposes.map((purpose) => `'${purpose}'`).join(', ')})) NOT VALID`
  );
}

/** @param { import("knex").Knex } knex */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  const { rows } = await knex.raw(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass`,
    [CHECK, TABLE]
  );
  if (rows[0]?.definition.includes('records-import')) return;
  await replaceCheck(knex, ['document', 'migration-source', 'records-import']);
};

/** @param { import("knex").Knex } knex */
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  // NOT VALID: sessions that already carry the purpose stay until they are swept.
  await replaceCheck(knex, ['document', 'migration-source']);
};
