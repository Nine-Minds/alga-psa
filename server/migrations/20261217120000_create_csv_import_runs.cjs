/**
 * Background CSV imports: one row per import (csv_import_runs) and one per CSV line (csv_import_rows).
 *
 * The `csv-import` job reads the lines from here, so an import survives a closed browser and a restarted
 * worker. Each line's outcome is written in the transaction that writes the imported record; a retry skips
 * every line that already has one.
 *
 * - `entity_type` has no CHECK: each importer registers its own name in code.
 * - `job_id` points at `jobs` without a foreign key, because `jobs` is not distributed on Citus.
 * - `requested_by` is a soft reference: deleting a user must not be blocked by an old import.
 * - `lease_token` / `lease_expires_at` say which worker holds the run. An expired lease is up for grabs.
 *
 * No backfill and no change to an existing table. Every step checks for its own result first, so a run that
 * stopped at any point can be started again.
 */

const { ensureTenantDistribution, hasConstraint } = require('./utils/citusDistribution.cjs');

const RUNS = 'csv_import_runs';
const ROWS = 'csv_import_rows';

async function addCheck(knex, table, name, expression) {
  if (await hasConstraint(knex, table, name)) return;
  await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expression})`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(RUNS))) {
    await knex.schema.createTable(RUNS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('import_run_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('entity_type').notNullable();
      table.uuid('requested_by').notNullable();
      table.text('state').notNullable().defaultTo('uploading');
      table.jsonb('options').notNullable().defaultTo('{}');
      table.integer('total_rows').notNullable();
      table.integer('processed_rows').notNullable().defaultTo(0);
      table.integer('created_count').notNullable().defaultTo(0);
      table.integer('updated_count').notNullable().defaultTo(0);
      table.integer('skipped_count').notNullable().defaultTo(0);
      table.integer('failed_count').notNullable().defaultTo(0);
      table.text('failure_code').nullable();
      table.uuid('job_id').nullable();
      table.integer('attempts').notNullable().defaultTo(0);
      table.uuid('lease_token').nullable();
      table.timestamp('lease_expires_at', { useTz: true }).nullable();
      table.timestamp('cancel_requested_at', { useTz: true }).nullable();
      table.timestamp('enqueued_at', { useTz: true }).nullable();
      table.timestamp('started_at', { useTz: true }).nullable();
      table.timestamp('finished_at', { useTz: true }).nullable();
      table.timestamp('acknowledged_at', { useTz: true }).nullable();
      table.timestamp('rows_purged_at', { useTz: true }).nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'import_run_id']);
      table.foreign('tenant').references('tenants.tenant');
    });
  }
  await addCheck(knex, RUNS, 'csv_import_runs_state_check',
    "state IN ('uploading', 'queued', 'running', 'completed', 'failed', 'cancelled')");
  await ensureTenantDistribution(knex, RUNS);

  // Two imports of one kind would race each other for the same names and emails.
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS csv_import_runs_one_active_uniq
    ON ${RUNS} (tenant, entity_type)
    WHERE state IN ('queued', 'running')
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS csv_import_runs_requester_idx
    ON ${RUNS} (tenant, requested_by, entity_type, created_at)
  `);

  if (!(await knex.schema.hasTable(ROWS))) {
    await knex.schema.createTable(ROWS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('import_run_id').notNullable();
      table.integer('row_index').notNullable();
      table.jsonb('payload').nullable();
      table.text('outcome').nullable();
      table.text('message').nullable();
      table.text('message_key').nullable();
      table.jsonb('message_params').nullable();
      table.jsonb('warnings').nullable();
      table.uuid('record_id').nullable();
      table.timestamp('processed_at', { useTz: true }).nullable();

      table.primary(['tenant', 'import_run_id', 'row_index']);
      table.foreign('tenant').references('tenants.tenant');
    });
  }
  await addCheck(knex, ROWS, 'csv_import_rows_outcome_check',
    "outcome IS NULL OR outcome IN ('created', 'updated', 'skipped', 'failed')");
  await ensureTenantDistribution(knex, ROWS);

  // After both tables are distributed: Citus accepts this key only between colocated tables.
  if (!(await hasConstraint(knex, ROWS, 'csv_import_rows_run_foreign'))) {
    await knex.raw(`
      ALTER TABLE ${ROWS} ADD CONSTRAINT csv_import_rows_run_foreign
      FOREIGN KEY (tenant, import_run_id) REFERENCES ${RUNS} (tenant, import_run_id) ON DELETE CASCADE
    `);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(ROWS);
  await knex.schema.dropTableIfExists(RUNS);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
