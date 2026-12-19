'use strict';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_catalog'))) return;
  if (!(await knex.schema.hasColumn('service_catalog', 'created_at'))) {
    // Rows already present at rollout have no reliable creation timestamp.
    // Adding NOT NULL with a constant default is metadata-only in PG 11+.
    await knex.raw("ALTER TABLE service_catalog ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'");
  }
  // Do not let a retry skip the backfill/default if an earlier interrupted run
  // created the column nullable before stopping.
  for (;;) {
    const rows = await knex('service_catalog')
      .whereNull('created_at')
      .select('service_id')
      .limit(1000);
    if (rows.length === 0) break;
    await knex('service_catalog')
      .whereIn('service_id', rows.map((row) => row.service_id))
      .whereNull('created_at')
      .update({ created_at: '1970-01-01T00:00:00.000Z' });
    if (rows.length < 1000) break;
  }
  await knex.raw('ALTER TABLE service_catalog ALTER COLUMN created_at SET DEFAULT NOW()');
  const col = await knex.raw(
    "SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'service_catalog' AND column_name = 'created_at'",
  );
  if (col.rows?.[0]?.is_nullable === 'YES') {
    // migration-lint: allow 3 - only runs on a retry of a previously nullable column after all NULL rows are backfilled in batches above; clean runs add the column NOT NULL with a constant default
    await knex.raw('ALTER TABLE service_catalog ALTER COLUMN created_at SET NOT NULL');
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('service_catalog', 'created_at')) {
    await knex.schema.alterTable('service_catalog', (table) => table.dropColumn('created_at'));
  }
};
