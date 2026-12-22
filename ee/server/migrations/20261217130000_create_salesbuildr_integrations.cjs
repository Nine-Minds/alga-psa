/**
 * Create salesbuildr_integrations (Enterprise): one Salesbuildr connection per
 * tenant, with its settings, resume cursor, last results and run claim.
 *
 * Safe to run again after stopping at any point. `hasTable` guards a create
 * that carries every constraint, and distribution is checked on its own against
 * `pg_dist_partition`, so a stop between the two is finished by the next run.
 * The application sets `updated_at`: Citus refuses to distribute a table that
 * has triggers.
 */
const TABLE = 'salesbuildr_integrations';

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
      table.uuid('integration_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('host').notNullable();
      table.boolean('is_active').notNullable().defaultTo(false);
      table.timestamp('connected_at', { useTz: true });
      table.timestamp('setup_completed_at', { useTz: true });
      table.jsonb('settings').notNullable().defaultTo(knex.raw("'{}'::jsonb"));
      table.jsonb('cursors').notNullable().defaultTo(knex.raw("'{}'::jsonb"));
      table.jsonb('last_results').notNullable().defaultTo(knex.raw("'{}'::jsonb"));
      table.timestamp('last_sync_at', { useTz: true });
      table.text('sync_status').notNullable().defaultTo('idle');
      table.text('sync_error');
      table.text('run_id');
      table.timestamp('run_heartbeat_at', { useTz: true });
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'integration_id']);
      table.unique(['tenant']);
      table.foreign('tenant').references('tenants.tenant').onDelete('CASCADE');
    });
  }

  await ensureDistributed(knex);

  const appUser = process.env.DB_USER_SERVER;
  if (appUser) {
    await knex.raw(`GRANT ALL PRIVILEGES ON TABLE ${TABLE} TO "${appUser.replace(/"/g, '""')}"`);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};

exports.config = { transaction: false };
