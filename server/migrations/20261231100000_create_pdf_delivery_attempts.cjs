const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS pdf_delivery_attempts (
      tenant uuid NOT NULL,
      attempt_id uuid NOT NULL,
      operation_id text,
      generation_key text NOT NULL,
      reservation jsonb NOT NULL,
      state text NOT NULL CHECK (state IN (
        'dispatching', 'queued', 'uncertain', 'accepting', 'refusing', 'accepted', 'refused'
      )),
      receipt jsonb,
      queued_entry jsonb,
      failure_reason text,
      immediate boolean NOT NULL DEFAULT true,
      cleanup_only boolean NOT NULL DEFAULT false,
      jobs jsonb NOT NULL DEFAULT '{}',
      lease_until timestamptz,
      next_recovery_at timestamptz,
      PRIMARY KEY (tenant, attempt_id),
      UNIQUE (tenant, operation_id)
    )
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS pdf_delivery_attempts_generation_active
    ON pdf_delivery_attempts (tenant, generation_key)
    WHERE NOT cleanup_only AND state IN ('dispatching', 'uncertain', 'accepting', 'refusing')
  `);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS pdf_delivery_attempts_recovery
    ON pdf_delivery_attempts (next_recovery_at) WHERE next_recovery_at IS NOT NULL
  `);
  await ensureTenantDistribution(knex, 'pdf_delivery_attempts');

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS pdf_delivery_job_operations (
      tenant uuid NOT NULL,
      operation_id text NOT NULL,
      attempt_id uuid NOT NULL,
      PRIMARY KEY (tenant, operation_id)
    )
  `);
  await ensureTenantDistribution(knex, 'pdf_delivery_job_operations');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('pdf_delivery_job_operations');
  await knex.schema.dropTableIfExists('pdf_delivery_attempts');
};

exports.config = { transaction: false };
