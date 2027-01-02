exports.up = async function up(knex) {
  // Snapshot the completed receipt's result so provider or source cleanup cannot erase it.
  await knex.raw(`
    ALTER TABLE email_conversation_held_sources
      ADD COLUMN IF NOT EXISTS released_publication_id uuid,
      ADD COLUMN IF NOT EXISTS released_conversation_id uuid
  `);
  await knex.raw(`
    ALTER TABLE inbound_email_quarantine
      DROP CONSTRAINT IF EXISTS inbound_email_quarantine_status_check
  `);
  await knex.raw(`
    ALTER TABLE inbound_email_quarantine
      ADD CONSTRAINT inbound_email_quarantine_status_check
      CHECK (status IN ('open', 'dismissed', 'released')) NOT VALID
  `);
};

exports.down = async function down(knex) {
  // PostgreSQL refuses the downgrade while released records exist.
  await knex.raw(`
    ALTER TABLE inbound_email_quarantine
      DROP CONSTRAINT IF EXISTS inbound_email_quarantine_status_check,
      ADD CONSTRAINT inbound_email_quarantine_status_check CHECK (status IN ('open', 'dismissed'))
  `);
  if (await knex('email_conversation_held_sources').where({ resolution: 'released' }).first('tenant')) {
    throw new Error('Cannot discard held reply release results');
  }
  await knex.raw(`
    ALTER TABLE email_conversation_held_sources
      DROP COLUMN IF EXISTS released_publication_id,
      DROP COLUMN IF EXISTS released_conversation_id
  `);
};
