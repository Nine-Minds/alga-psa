/**
 * Widen ticket_audit_logs.entity_id to text (alga-2026-0003458).
 *
 * The column was varchar(128), sized for our own uuids, but the inbound-email
 * activity row stores the email's RFC Message-ID there. Senders generate ids
 * well past 128 characters (158-265 seen from Microsoft services), the insert
 * failed, and because the activity write is fail-fast the whole inbound ticket
 * creation rolled back: the email never became a ticket.
 *
 * A plain ALTER COLUMN TYPE propagates to the shards of a Citus-distributed
 * table. Idempotent (type probe) and run under the 2s lock_timeout retry.
 */
const TABLE = 'ticket_audit_logs';
const LOCK_ATTEMPTS = 3;

// LEVERAGE: pattern migration-lock-retry — same savepoint/lock_timeout retry as 20261106090000 and seven earlier migrations; a shared migration util should own it.
async function withLockRetry(knex, statement) {
  const { rows } = await knex.raw(`SELECT current_setting('lock_timeout') AS value`);
  const prior = rows[0].value;
  const restore = () => knex.raw(`SELECT set_config('lock_timeout', ?, true)`, [prior]);
  for (let attempt = 1; ; attempt += 1) {
    await knex.raw('SAVEPOINT lock_retry');
    try {
      await knex.raw(`SET LOCAL lock_timeout = '2s'`);
      const result = await knex.raw(statement);
      await knex.raw('RELEASE SAVEPOINT lock_retry');
      await restore();
      return result;
    } catch (error) {
      try {
        await knex.raw('ROLLBACK TO SAVEPOINT lock_retry');
        await restore();
      } catch {
        throw error;
      }
      if (error.code !== '55P03' || attempt >= LOCK_ATTEMPTS) throw error;
    }
  }
}

async function entityIdDataType(knex) {
  const { rows } = await knex.raw(
    `SELECT data_type FROM information_schema.columns
      WHERE table_name = ? AND column_name = 'entity_id' AND table_schema = current_schema()`,
    [TABLE]
  );
  return rows[0]?.data_type ?? null;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if ((await entityIdDataType(knex)) === 'text') return;

  // migration-lint: allow 3 - varchar(128) to text is binary-coercible, so PostgreSQL rewrites neither the table nor its indexes (none include entity_id); the ACCESS EXCLUSIVE lock is catalog-only and bounded by the 2s lock_timeout retry
  await withLockRetry(knex, `ALTER TABLE ${TABLE} ALTER COLUMN entity_id TYPE text`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if ((await entityIdDataType(knex)) !== 'text') return;

  // Back to the original varchar(128) only when nothing would be truncated.
  if (!(await knex(TABLE).whereRaw('char_length(entity_id) > 128').first())) {
    await withLockRetry(knex, `ALTER TABLE ${TABLE} ALTER COLUMN entity_id TYPE varchar(128)`);
  }
};
