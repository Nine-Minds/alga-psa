exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE algapay_adjustment_attempts
      ADD COLUMN lease_token uuid,
      ADD COLUMN lease_expires_at timestamptz,
      ADD CONSTRAINT algapay_adj_attempt_lease_pair CHECK (
        (lease_token IS NULL AND lease_expires_at IS NULL)
        OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND command_id IS NULL AND state = 'processing')
      )
  `);
  await knex.raw(`
    CREATE INDEX algapay_adj_local_work_idx ON algapay_adjustment_attempts (tenant, updated_at, attempt_id)
      WHERE command_id IS NULL AND state IN ('reserved', 'processing')
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX algapay_adj_local_work_idx');
  await knex.raw(`
    ALTER TABLE algapay_adjustment_attempts
      DROP CONSTRAINT algapay_adj_attempt_lease_pair,
      DROP COLUMN lease_expires_at,
      DROP COLUMN lease_token
  `);
};
