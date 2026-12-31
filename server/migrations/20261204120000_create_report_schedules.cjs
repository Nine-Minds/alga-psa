'use strict';

/**
 * Scheduled email delivery of a report.
 *
 *   report_schedules      which report, with which parameters, on what cadence, to whom
 *   report_schedule_runs  one row per attempted send: outcome, error, per-recipient results
 *
 * Both are tenant tables: `tenant` leads the primary key, there is no RLS, and
 * every read and join carries the tenant (see store.ts).
 *
 * Deliberate foreign-key omissions:
 *   - `parameters->>'clientId'` carries the client of a per-client report, so
 *     there is no FK to `clients`. The send handler re-checks the client against
 *     the OWNER's scope on every run, and a client that has gone away fails the
 *     run with a reason instead of blocking the client's deletion.
 *   - `recipients` holds user and contact ids as jsonb for the same reason: a
 *     recipient who leaves is skipped at send time with the reason recorded,
 *     rather than cascading a schedule away or blocking an offboarding.
 *   - `report_schedule_runs.schedule_id` DOES cascade: run history has no
 *     meaning without the schedule it belongs to.
 */

const SCHEDULES = 'report_schedules';
const RUNS = 'report_schedule_runs';

const PAUSED_REASONS = [
  'manual',
  'report_missing',
  'owner_missing',
  'owner_inactive',
  'owner_lost_permission',
  'owner_lost_client_access',
  'tier_not_included',
  'product_not_included',
  'owner_refused_mid_run',
  'too_many_failures',
];

async function constraintExists(knex, tableName, constraintName) {
  const result = await knex.raw(
    `SELECT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = ? AND conrelid = ?::regclass
    ) AS present`,
    [constraintName, tableName]
  );
  return Boolean(result.rows?.[0]?.present);
}

async function addConstraint(knex, tableName, constraintName, definition) {
  if (await constraintExists(knex, tableName, constraintName)) return;
  await knex.raw(`ALTER TABLE ${tableName} ADD CONSTRAINT ${constraintName} ${definition}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(SCHEDULES))) {
    await knex.schema.createTable(SCHEDULES, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('schedule_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      // The hub catalog id of the report (see packages/reporting schedulable catalog).
      table.text('report_id').notNullable();
      table.text('name').notNullable();
      // { rangeToken, clientId?, filters }
      table.jsonb('parameters').notNullable().defaultTo('{}');
      // { frequency: 'weekly', weekday } | { frequency: 'monthly', day }
      table.jsonb('recurrence').notNullable();
      // Wall clock HH:MM in the tenant's timezone.
      table.text('send_time').notNullable().defaultTo('07:00');
      table.jsonb('formats').notNullable().defaultTo('{"pdf":true,"csv":false}');
      table.boolean('include_link').notNullable().defaultTo(true);
      // { userIds: [], contactIds: [] }
      table.jsonb('recipients').notNullable().defaultTo('{"userIds":[],"contactIds":[]}');
      // Whose access the report is rendered with; never changed by an edit.
      table.uuid('owner_user_id').notNullable();

      table.boolean('is_paused').notNullable().defaultTo(false);
      table.text('paused_reason').nullable();
      table.timestamp('next_run_at', { useTz: true }).nullable();
      table.timestamp('last_run_at', { useTz: true }).nullable();
      table.text('last_error').nullable();
      table.integer('consecutive_failures').notNullable().defaultTo(0);

      table.uuid('created_by').notNullable();
      table.uuid('updated_by').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'schedule_id']);
    });
  }

  if (!(await knex.schema.hasTable(RUNS))) {
    await knex.schema.createTable(RUNS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('run_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('schedule_id').notNullable();
      table.timestamp('started_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('finished_at', { useTz: true }).nullable();
      table.text('status').notNullable();
      table.text('error').nullable();
      // One entry per requested recipient: sent / skipped / failed, with the reason.
      table.jsonb('recipient_results').notNullable().defaultTo('[]');
      table.jsonb('formats').notNullable().defaultTo('{}');
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'run_id']);
    });
  }

  await addConstraint(
    knex,
    SCHEDULES,
    `${SCHEDULES}_paused_reason_check`,
    `CHECK (paused_reason IS NULL OR paused_reason IN (${PAUSED_REASONS.map((reason) => `'${reason}'`).join(', ')}))`
  );
  await addConstraint(
    knex,
    SCHEDULES,
    `${SCHEDULES}_send_time_check`,
    "CHECK (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')"
  );
  await addConstraint(
    knex,
    SCHEDULES,
    `${SCHEDULES}_consecutive_failures_check`,
    'CHECK (consecutive_failures >= 0)'
  );
  await addConstraint(knex, RUNS, `${RUNS}_status_check`, "CHECK (status IN ('succeeded', 'failed'))");

  // The dispatcher's only read: unpaused schedules whose send time has passed.
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${SCHEDULES}_due
    ON ${SCHEDULES} (tenant, next_run_at)
    WHERE is_paused = false AND next_run_at IS NOT NULL
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${SCHEDULES}_owner
    ON ${SCHEDULES} (tenant, owner_user_id)
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_${RUNS}_schedule_started
    ON ${RUNS} (tenant, schedule_id, started_at DESC)
  `);

  const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');
  for (const table of [SCHEDULES, RUNS]) {
    await ensureTenantDistribution(knex, table);
  }

  // Tenant-composite foreign keys, added after distribution.
  for (const table of [SCHEDULES, RUNS]) {
    await addConstraint(knex, table, `${table}_tenant_foreign`,
      'FOREIGN KEY (tenant) REFERENCES tenants(tenant)');
  }
  // No FK on owner_user_id, deliberately: the send handler resolves the owner
  // on every run and pauses the schedule with `owner_missing` when they are
  // gone, which says more than a silently vanished schedule — and an
  // offboarding is never blocked by a report someone set up.
  await addConstraint(knex, RUNS, `${RUNS}_schedule_foreign`,
    `FOREIGN KEY (tenant, schedule_id) REFERENCES ${SCHEDULES} (tenant, schedule_id) ON DELETE CASCADE`);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(RUNS);
  await knex.schema.dropTableIfExists(SCHEDULES);
};

// create_distributed_table cannot run inside a transaction on Citus.
exports.config = { transaction: false };
