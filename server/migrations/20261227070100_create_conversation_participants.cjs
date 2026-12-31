/**
 * Ticket conversations: what one viewer has read and whether they follow.
 *
 * `read_position` is a `conversation_message_events.position` and only moves forward.
 * `follow_state` keeps "never chose" (default) apart from an explicit off.
 *
 * No foreign key to users: it would constrain deletion paths other slices own.
 *
 * Citus: tenant-distributed, colocated with `tenants`; `tenant` leads every unique key.
 * Idempotent; `down` refuses to drop a non-empty table.
 */
const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

const TABLE = 'conversation_participants';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.transaction((trx) => trx.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('conversation_id').notNullable();
      table.uuid('user_id').notNullable();
      table.text('owner_type').notNullable();
      table.uuid('owner_id').notNullable();
      table.integer('read_position').notNullable().defaultTo(0);
      table.text('follow_state').notNullable().defaultTo('default');
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.timestamp('updated_at', { useTz: true }).notNullable();
      table.primary(['tenant', 'conversation_id', 'user_id']);
      table.index(['tenant', 'owner_type', 'owner_id'], 'conversation_participants_owner_idx');
      table.check("follow_state IN ('default', 'on', 'off')", [], 'conversation_participants_follow_check');
      table.check('read_position >= 0', [], 'conversation_participants_read_check');
    }));
  }
  await ensureTenantDistribution(knex, TABLE);
  await inLockBoundedTransaction(knex, (trx) => ensureCompositeFk(trx, {
    table: TABLE,
    constraint: 'conversation_participants_conversation_fk',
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
