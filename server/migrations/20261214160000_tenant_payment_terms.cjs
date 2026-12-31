const { ensureTenantDistribution, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tenant_payment_terms'))) {
    await knex.schema.createTable('tenant_payment_terms', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('payment_term_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.string('name', 120).notNullable();
      table.boolean('is_active').notNullable().defaultTo(true);
      table.text('kind').notNullable();
      table.integer('days').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'payment_term_id']);
      table.check("btrim(name) <> ''");
      table.check(`(kind IN ('days', 'after_month_end') AND days BETWEEN 0 AND 3650)
        OR (kind IN ('month_day', 'next_month_day') AND days BETWEEN 1 AND 31)
        OR (kind IN ('month_end', 'next_month_end') AND days = 0)`);
    });
  }
  // Archived IDs still resolve for existing assignments, but release their names.
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS tenant_payment_terms_active_name_unique
    ON tenant_payment_terms (tenant, lower(name)) WHERE is_active
  `);
  await ensureTenantDistribution(knex, 'tenant_payment_terms');

  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE invoices
      ADD COLUMN IF NOT EXISTS payment_term_id text,
      ADD COLUMN IF NOT EXISTS payment_term_name text,
      ADD COLUMN IF NOT EXISTS payment_term_rule jsonb,
      ADD COLUMN IF NOT EXISTS payment_term_source text,
      ADD COLUMN IF NOT EXISTS due_date_overridden boolean
  `));
};

exports.down = async function down(knex) {
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE invoices
      DROP COLUMN IF EXISTS payment_term_id,
      DROP COLUMN IF EXISTS payment_term_name,
      DROP COLUMN IF EXISTS payment_term_rule,
      DROP COLUMN IF EXISTS payment_term_source,
      DROP COLUMN IF EXISTS due_date_overridden
  `));
  await knex.schema.dropTableIfExists('tenant_payment_terms');
};
