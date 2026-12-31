'use strict';

/**
 * document_upload_sessions — sessions carry an explicit purpose.
 *
 * Migration source files (ConnectWise/MSP Manager exports, a spreadsheet, a
 * prebuilt .amp package) travel through the same chunked upload API documents
 * use, but they are not documents: they are authorized by import_export:manage,
 * they bypass the tenant's document-type allowlist, and completing one records a
 * system-artifact file with no `documents` row. The purpose is what every one of
 * those branches reads, so it is stored on the session rather than guessed from
 * the file name at completion time.
 *
 * `file_id` records what a migration-source completion stored, so a repeated
 * complete returns the same file instead of storing the bytes twice. A document
 * session leaves it null and keeps using `document_id`.
 *
 * Expand-only: both columns are added with defaults (NOT NULL with a default is
 * a catalog change in Postgres 11+, no rewrite), existing rows become
 * `document`, and the purpose CHECK is added NOT VALID so the ALTER takes no
 * scan under its lock. 20261208130100 validates it in its own non-transactional
 * file. No foreign key on `file_id`: a session is a short-lived receipt, and a
 * file deleted afterwards must not cascade a session row away from the sweeper.
 *
 * Idempotent: a present column or constraint is left alone, so a re-run never
 * un-validates the check.
 */

const TABLE = 'document_upload_sessions';
const CHECK = 'document_upload_sessions_purpose_check';
const PURPOSES = ['document', 'migration-source'];

// Postgres takes no bind parameters in DDL, so the CHECK list is inlined as
// quoted literals rather than passed as `?` placeholders: an ALTER TABLE sent
// with binds is rejected ("bind message supplies N parameters, but prepared
// statement requires 0") and aborts the whole migration run.
const PURPOSE_LITERALS = PURPOSES.map((purpose) => `'${purpose.replace(/'/g, "''")}'`).join(', ');

async function hasConstraint(knex, name) {
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass`,
    [name, TABLE]
  );
  return rows.length > 0;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, 'purpose'))) {
    await knex.schema.alterTable(TABLE, (table) => {
      table.text('purpose').notNullable().defaultTo('document');
    });
  }
  if (!(await knex.schema.hasColumn(TABLE, 'file_id'))) {
    await knex.schema.alterTable(TABLE, (table) => {
      table.uuid('file_id').nullable();
    });
  }
  if (!(await hasConstraint(knex, CHECK))) {
    await knex.raw(
      `ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} CHECK (purpose IN (${PURPOSE_LITERALS})) NOT VALID`
    );
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropColumn('purpose');
    table.dropColumn('file_id');
  });
};
