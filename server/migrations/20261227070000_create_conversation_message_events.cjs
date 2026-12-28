/**
 * Ticket conversations: one ordered row per message that deserves attention.
 *
 * `position` is the conversation's `attention_version` after the writing transaction incremented
 * it. The row lock that increment takes is held until commit, so positions follow commit order.
 * AI, system and automated messages have no row, so `origin` admits only the origins that do.
 *
 * No foreign key to comments or users: it would constrain deletion paths other slices own.
 *
 * Citus: tenant-distributed, colocated with `tenants`; `tenant` leads every unique key.
 * Idempotent; `down` refuses to drop a non-empty table.
 */
const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

const TABLE = 'conversation_message_events';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.transaction((trx) => trx.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('conversation_id').notNullable();
      table.integer('position').notNullable();
      table.text('owner_type').notNullable();
      table.uuid('owner_id').notNullable();
      table.uuid('comment_id').notNullable();
      // NULL when the message has no user behind it, as an outside sender's reply may not.
      table.uuid('author_id');
      table.text('origin').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'conversation_id', 'position']);
      table.unique(['tenant', 'comment_id'], { indexName: 'conversation_message_events_comment_unique' });
      table.index(['tenant', 'owner_type', 'owner_id'], 'conversation_message_events_owner_idx');
      table.check("origin IN ('internal_post', 'external_reply')", [], 'conversation_message_events_origin_check');
      table.check('position >= 1', [], 'conversation_message_events_position_check');
    }));
  }
  await ensureTenantDistribution(knex, TABLE);
  await inLockBoundedTransaction(knex, (trx) => ensureCompositeFk(trx, {
    table: TABLE,
    constraint: 'conversation_message_events_conversation_fk',
    columns: ['tenant', 'conversation_id', 'owner_id'],
    referencedTable: 'conversations',
    referencedColumns: ['tenant', 'conversation_id', 'owner_id'],
  }));
};

exports.down = async function down(knex) {
  if ((await knex.schema.hasTable(TABLE)) && (await knex(TABLE).first())) {
    throw new Error(`Cannot discard retained ${TABLE} rows`);
  }
  await knex.schema.dropTableIfExists(TABLE);
};
