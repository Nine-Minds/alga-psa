'use strict';

/**
 * migration_jobs — a job can exist before its package does.
 *
 * Until now a job row was only ever written after a package had been converted,
 * validated and hashed inside the upload request, so the row could describe the
 * package. A job created from files already in object storage is the other way
 * round: it records what to convert, and the package appears later, in
 * `migration_prepare`. These columns are that record —
 *
 *  - source_file_ids: the uploaded source files. jsonb rather than a child
 *    table: the list is read and written whole, never queried across jobs.
 *    Order is the operator's selection order; the connectors find each file by
 *    its allowlisted name inside the directory, so nothing depends on it.
 *  - source_type / source_account_key / entity_type: which connector runs, under
 *    which source-account namespace, and (for a generic spreadsheet) what its
 *    rows are.
 *  - failure_code / failure_diagnostics: why preparation failed, machine-readable,
 *    and the validator findings behind it so a rejected job stays explainable.
 *
 * `converting` joins the state enum between `uploaded` and `inspecting`.
 * `package_sha256` loses NOT NULL for the same reason: there is no package to
 * hash when the job is created.
 *
 * Expand-only and additive: new nullable columns (source_file_ids defaults to an
 * empty array), an appended enum value, and a dropped NOT NULL — all catalog
 * changes with no table rewrite. Existing jobs keep their states and read back
 * exactly as before. Runs outside a transaction because ALTER TYPE ... ADD VALUE
 * cannot be rolled back inside one.
 */

exports.config = { transaction: false };

const TABLE = 'migration_jobs';

const COLUMNS = [
  ['source_file_ids', (table) => table.jsonb('source_file_ids').notNullable().defaultTo('[]')],
  ['source_type', (table) => table.text('source_type')],
  ['source_account_key', (table) => table.text('source_account_key')],
  ['entity_type', (table) => table.text('entity_type')],
  ['failure_code', (table) => table.text('failure_code')],
  ['failure_diagnostics', (table) => table.jsonb('failure_diagnostics')],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;

  await knex.raw(`ALTER TYPE migration_job_state ADD VALUE IF NOT EXISTS 'converting' AFTER 'uploaded'`);

  for (const [name, define] of COLUMNS) {
    if (!(await knex.schema.hasColumn(TABLE, name))) {
      await knex.schema.alterTable(TABLE, define);
    }
  }

  await knex.raw(`ALTER TABLE ${TABLE} ALTER COLUMN package_sha256 DROP NOT NULL`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  // The enum value is not removed: Postgres cannot drop one, and a job may hold it.
  await knex(TABLE).whereNull('package_sha256').del();
  await knex.raw(`ALTER TABLE ${TABLE} ALTER COLUMN package_sha256 SET NOT NULL`);
  await knex.schema.alterTable(TABLE, (table) => {
    table.dropColumn('source_file_ids');
    table.dropColumn('source_type');
    table.dropColumn('source_account_key');
    table.dropColumn('entity_type');
    table.dropColumn('failure_code');
    table.dropColumn('failure_diagnostics');
  });
};
