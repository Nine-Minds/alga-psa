exports.up = async function up(knex) {
  // Inherit quote_decisions' tenant distribution and retention.
  await knex.raw(`
    ALTER TABLE quote_decisions
      ADD COLUMN IF NOT EXISTS snapshot_id uuid,
      ADD COLUMN IF NOT EXISTS snapshot_version integer,
      ADD COLUMN IF NOT EXISTS snapshot_content jsonb,
      ADD COLUMN IF NOT EXISTS snapshot_hash text
  `);
  await knex.raw('ALTER TABLE quote_decisions DROP CONSTRAINT IF EXISTS quote_decisions_snapshot_complete');
  // Existing decisions start with all four nullable columns empty. Enforce the
  // invariant on new rows immediately without scanning historic decisions.
  // migration-lint: allow R2 - pre-existing rows initialize all four nullable columns to NULL and satisfy the check by construction
  await knex.raw(`
    ALTER TABLE quote_decisions ADD CONSTRAINT quote_decisions_snapshot_complete CHECK (
        (snapshot_id IS NULL AND snapshot_version IS NULL AND snapshot_content IS NULL AND snapshot_hash IS NULL)
        OR (snapshot_id IS NOT NULL AND snapshot_version IS NOT NULL AND snapshot_version > 0
          AND snapshot_content IS NOT NULL AND snapshot_hash IS NOT NULL AND length(snapshot_hash) = 64)
      ) NOT VALID
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`
    ALTER TABLE quote_decisions
      DROP CONSTRAINT quote_decisions_snapshot_complete
  `);
  await knex.raw(`
    ALTER TABLE quote_decisions
      DROP COLUMN snapshot_id,
      DROP COLUMN snapshot_version,
      DROP COLUMN snapshot_content,
      DROP COLUMN snapshot_hash
  `);
};
