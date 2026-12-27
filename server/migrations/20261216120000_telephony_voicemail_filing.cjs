'use strict';

const INDEX = 'telephony_voicemail_ticket_due_idx';

// The due-at index is built CONCURRENTLY, which cannot run inside a transaction.
exports.config = { transaction: false };

exports.up = async function (knex) {
  if (!(await knex.schema.hasColumn('telephony_call_artifacts', 'filed_ticket_ids'))) {
    await knex.schema.alterTable('telephony_call_artifacts', (table) => {
      // Audio and transcript are delivered separately, possibly to an
      // already linked ticket. Document links can be removed by users.
      table.specificType('filed_ticket_ids', 'uuid[]').notNullable().defaultTo(knex.raw("'{}'::uuid[]"));
    });
  }
  if (!(await knex.schema.hasColumn('telephony_call_records', 'voicemail_ticket_due_at'))) {
    await knex.schema.alterTable('telephony_call_records', (table) => {
      table.timestamp('voicemail_ticket_due_at', { useTz: true }).nullable();
    });
  }
  // An interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS would keep; drop it first.
  const invalid = await knex.raw(
    `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ? AND NOT i.indisvalid`,
    [INDEX],
  );
  if (invalid.rows.length > 0) {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${INDEX}`);
  }
  await knex.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
    ON telephony_call_records (tenant, voicemail_ticket_due_at)
    WHERE voicemail_ticket_due_at IS NOT NULL
  `);
};

exports.down = async function (knex) {
  await knex.raw(`DROP INDEX IF EXISTS ${INDEX}`);
  if (await knex.schema.hasColumn('telephony_call_records', 'voicemail_ticket_due_at')) {
    await knex.schema.alterTable('telephony_call_records', (table) => {
      table.dropColumn('voicemail_ticket_due_at');
    });
  }
  if (await knex.schema.hasColumn('telephony_call_artifacts', 'filed_ticket_ids')) {
    await knex.schema.alterTable('telephony_call_artifacts', (table) => {
      table.dropColumn('filed_ticket_ids');
    });
  }
};
