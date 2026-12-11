'use strict';

/**
 * Starting a migration from the source system instead of a file.
 *
 * Three things the pull needs, all additive:
 *
 *  - `migration_source_connections`: the operator's saved connection to a
 *    source — host, base URL, account name, encryption mode — and nothing
 *    secret. The credential itself goes to the tenant secret provider under
 *    `migration_source_connection_<id>` and never into a row (FR14/FR18).
 *    Tenant in the primary key and distributed by tenant, like every other
 *    tenant table; no RLS, as new tables do not carry it.
 *  - Four columns on `migration_jobs`: where the job's records came from
 *    (`upload` for every row that exists today), which connection it used, the
 *    options it ran with, and the per-feed progress the job page reads.
 *  - `migration_pull_runners`: which processes can run a pull right now and the
 *    public address each one's traffic leaves from (FR34). Not tenant data —
 *    one deployment's egress is the same for every tenant — so it is a plain
 *    table, never joined to a distributed one.
 *
 * Three states join the enum before `uploaded`: `connecting` while the job
 * authenticates and counts, `pull_review` while it waits for the operator, and
 * `pulling` while records are copied. Expand-only: appended enum values, new
 * nullable columns (plus one with a default every existing row reads as), and a
 * new table. `transaction: false`, because `ALTER TYPE ... ADD VALUE` cannot be
 * rolled back inside one.
 */

const { ensureTenantDistribution, hasConstraint } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

const JOBS = 'migration_jobs';
const CONNECTIONS = 'migration_source_connections';
const RUNNERS = 'migration_pull_runners';
const CONNECTIONS_TENANT_FK = `${CONNECTIONS}_tenant_foreign`;

const JOB_COLUMNS = [
  ['source_origin', (table) => table.text('source_origin').notNullable().defaultTo('upload')],
  ['source_connection_id', (table) => table.uuid('source_connection_id')],
  ['pull_options', (table) => table.jsonb('pull_options')],
  ['pull_progress', (table) => table.jsonb('pull_progress')],
];

exports.up = async function up(knex) {
  // `connecting` sits before `uploaded` in the lifecycle; the enum's order is
  // only its sort order, and the UI reads a state, never a comparison.
  await knex.raw(`ALTER TYPE migration_job_state ADD VALUE IF NOT EXISTS 'connecting' BEFORE 'uploaded'`);
  await knex.raw(`ALTER TYPE migration_job_state ADD VALUE IF NOT EXISTS 'pull_review' AFTER 'connecting'`);
  await knex.raw(`ALTER TYPE migration_job_state ADD VALUE IF NOT EXISTS 'pulling' AFTER 'pull_review'`);

  if (await knex.schema.hasTable(JOBS)) {
    for (const [name, define] of JOB_COLUMNS) {
      if (!(await knex.schema.hasColumn(JOBS, name))) {
        await knex.schema.alterTable(JOBS, define);
      }
    }
  }

  if (!(await knex.schema.hasTable(CONNECTIONS))) {
    await knex.schema.createTable(CONNECTIONS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('connection_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('source_type').notNullable();
      table.text('name').notNullable();
      // Host, port, database, base URL, account name, encryption mode: the
      // half of the connection that may be shown back to the operator.
      table.jsonb('summary').notNullable().defaultTo('{}');
      table.uuid('created_by').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('last_used_at', { useTz: true }).nullable();
      table.primary(['tenant', 'connection_id']);
    });
  }

  await knex.raw(
    `CREATE INDEX IF NOT EXISTS ${CONNECTIONS}_tenant_source_type_index ON ${CONNECTIONS} (tenant, source_type)`,
  );

  await ensureTenantDistribution(knex, CONNECTIONS);

  // Citus wants both sides of a foreign key distributed compatibly, so this
  // comes after the table is colocated with `tenants`.
  if (!(await hasConstraint(knex, CONNECTIONS, CONNECTIONS_TENANT_FK))) {
    await knex.raw(
      `ALTER TABLE ${CONNECTIONS} ADD CONSTRAINT ${CONNECTIONS_TENANT_FK} `
      + 'FOREIGN KEY (tenant) REFERENCES tenants (tenant) ON DELETE CASCADE',
    );
  }

  if (!(await knex.schema.hasTable(RUNNERS))) {
    await knex.schema.createTable(RUNNERS, (table) => {
      // The pod or process that heartbeats; a redeployment replaces the row.
      table.text('runner_id').notNullable().primary();
      // 'temporal-worker' in Enterprise, 'server' in Community.
      table.text('runner_kind').notNullable();
      /**
       * What an address-echo endpoint said this process's traffic comes from,
       * or an administrator's manual entry. Null while the lookup has not
       * answered, so the dialog can say it does not know yet rather than show
       * a wrong address.
       */
      table.text('address').nullable();
      table.timestamp('registered_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }

  await knex.raw(
    `CREATE INDEX IF NOT EXISTS ${RUNNERS}_updated_at_index ON ${RUNNERS} (updated_at)`,
  );
};

exports.down = async function down(knex) {
  /**
   * Schema only. A pulled job is still an import the tenant ran, with staged
   * records, outcomes and identity mappings hanging off it, so rolling the
   * pull's columns back must not delete it: the columns go and the history
   * stays, listed by the same job page as every uploaded import. The three
   * states it may hold are enum values, which Postgres cannot drop anyway.
   */
  await knex.schema.dropTableIfExists(RUNNERS);
  await knex.schema.dropTableIfExists(CONNECTIONS);
  if (await knex.schema.hasTable(JOBS)) {
    await knex.schema.alterTable(JOBS, (table) => {
      table.dropColumn('source_origin');
      table.dropColumn('source_connection_id');
      table.dropColumn('pull_options');
      table.dropColumn('pull_progress');
    });
  }
};
