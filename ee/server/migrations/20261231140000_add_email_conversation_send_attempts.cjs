const TABLE = 'email_conversation_send_operations';

/** A retry is a new operation for the same published message, so the earlier attempt keeps its
 * outbound routes: a vendor may still reply to the copy that did arrive. */
exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE ??
      ADD COLUMN IF NOT EXISTS published_operation_id uuid,
      ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS decided_by uuid,
      ADD COLUMN IF NOT EXISTS decided_at timestamptz
  `, [TABLE]);
};

exports.down = async function down(knex) {
  await knex.transaction(async (trx) => {
    await trx.raw('LOCK TABLE ?? IN ACCESS EXCLUSIVE MODE', [TABLE]);
    if (await trx.schema.hasColumn(TABLE, 'attempt')
      && await trx(TABLE).where('attempt', '>', 1).orWhereNotNull('decided_at').first('tenant')) {
      throw new Error('Cannot discard retained email retry history');
    }
    await trx.raw(`
      ALTER TABLE ??
        DROP COLUMN IF EXISTS published_operation_id,
        DROP COLUMN IF EXISTS attempt,
        DROP COLUMN IF EXISTS decided_by,
        DROP COLUMN IF EXISTS decided_at
    `, [TABLE]);
  });
};
