/**
 * Salesbuildr order intake and two-way opportunities (Enterprise).
 *
 * `salesbuildr_inbound_records` holds one row per quote or opportunity heard of
 * from Salesbuildr: the webhook hint, the copy the worker fetched, and what the
 * web app made of it. `salesbuildr_integrations` gains the webhook state shown
 * on the settings screen.
 *
 * Safe to run again after stopping at any point: every step checks for its own
 * result, and distribution is read from `pg_dist_partition`. The application
 * sets `updated_at`, because Citus refuses to distribute a table with triggers.
 */
const TABLE = 'salesbuildr_inbound_records';

const exists = async (knex, sql, bindings = []) => Boolean((await knex.raw(`SELECT EXISTS (${sql}) AS found`, bindings)).rows[0].found);

async function ensureDistributed(knex) {
  const { rows } = await knex.raw('SELECT pg_is_in_recovery() AS in_recovery');
  if (rows[0].in_recovery) return;
  if (!await exists(knex, "SELECT 1 FROM pg_extension WHERE extname = 'citus'")) return;
  if (await exists(knex, 'SELECT 1 FROM pg_dist_partition WHERE logicalrelid = ?::regclass', [TABLE])) return;
  await knex.raw(`SELECT create_distributed_table('${TABLE}', 'tenant', colocate_with => 'tenants')`);
}

exports.up = async function up(knex) {
  if (!await knex.schema.hasTable(TABLE)) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.text('kind').notNullable();
      table.text('external_id').notNullable();
      table.text('realm').notNullable();
      table.text('status').notNullable();
      table.text('source').notNullable();
      table.text('external_number');
      table.text('title');
      table.jsonb('snapshot');
      table.text('snapshot_hash');
      table.jsonb('error');
      table.jsonb('result');
      table.integer('attempts').notNullable().defaultTo(0);
      table.text('last_event');
      table.text('last_event_id');
      table.text('reported_hash');
      table.timestamp('claimed_at', { useTz: true });
      table.timestamp('processed_at', { useTz: true });
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'kind', 'external_id']);
      table.index(['tenant', 'status', 'updated_at']);
      table.foreign('tenant').references('tenants.tenant').onDelete('CASCADE');
    });
  }
  await knex.raw('ALTER TABLE salesbuildr_integrations ADD COLUMN IF NOT EXISTS webhook_last_received_at timestamptz');
  await knex.raw('ALTER TABLE salesbuildr_integrations ADD COLUMN IF NOT EXISTS webhook_last_event text');
  await knex.raw('ALTER TABLE salesbuildr_integrations ADD COLUMN IF NOT EXISTS webhook_last_refused_at timestamptz');

  await ensureDistributed(knex);

  const appUser = process.env.DB_USER_SERVER;
  if (appUser) {
    await knex.raw(`GRANT ALL PRIVILEGES ON TABLE ${TABLE} TO "${appUser.replace(/"/g, '""')}"`);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
  await knex.raw('ALTER TABLE salesbuildr_integrations DROP COLUMN IF EXISTS webhook_last_received_at');
  await knex.raw('ALTER TABLE salesbuildr_integrations DROP COLUMN IF EXISTS webhook_last_event');
  await knex.raw('ALTER TABLE salesbuildr_integrations DROP COLUMN IF EXISTS webhook_last_refused_at');
};

exports.config = { transaction: false };
