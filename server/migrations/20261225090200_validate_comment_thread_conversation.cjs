/**
 * Ticket conversations (3 of 4): VALIDATE only. The scans run under SHARE UPDATE EXCLUSIVE
 * while reads and writes continue, so they live in their own non-transactional file.
 * Idempotent; each step is a no-op when the constraint is absent or already valid.
 */
exports.config = { transaction: false };

exports.up = async function up(knex) {
  for (const name of ['comment_threads_conversation_ticket_check', 'comment_threads_conversation_fk']) {
    const { rows } = await knex.raw(
      `SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = 'comment_threads'::regclass`,
      [name]
    );
    if (rows.length > 0 && !rows[0].convalidated) {
      await knex.raw(`ALTER TABLE comment_threads VALIDATE CONSTRAINT ${name}`);
    }
  }
};

exports.down = async function down() {
  // Forward-only: a validated constraint is not un-validated. 20261225090100 removes them.
};
