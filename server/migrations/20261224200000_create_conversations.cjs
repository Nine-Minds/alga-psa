/**
 * Ticket conversations (1 of 4): the named-conversation container.
 *
 * Expand-only; nothing reads or writes the table yet. A conversation belongs to an owning
 * record, (owner_type, owner_id). The ticket's main stream has no row here: it is every
 * comment_threads row whose conversation_id is NULL.
 *
 * owner_id is polymorphic, so there is no foreign key to it and deleting an owner has to
 * remove its conversations itself. `kind` is deliberately an open, format-checked value:
 * editions register kinds, and an unregistered one must still be readable.
 *
 * The unique key on (tenant, conversation_id, owner_id) is the target of the
 * comment_threads foreign key (next file), which pins a thread to its conversation's ticket.
 *
 * Citus: tenant-distributed, colocated with `tenants`; `tenant` leads every unique key.
 * Idempotent; `down` refuses to drop a non-empty table.
 */
const { ensureTenantDistribution } = require('./utils/citusDistribution.cjs');

const TABLE = 'conversations';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  // createTable is several statements; one transaction means an interrupted run leaves
  // either the whole table or nothing for hasTable to find.
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.transaction((trx) => trx.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('conversation_id').notNullable();
      table.text('owner_type').notNullable();
      table.uuid('owner_id').notNullable();
      table.text('name').notNullable();
      table.text('kind').notNullable();
      table.text('audience').notNullable();
      table.text('status').notNullable().defaultTo('open');
      table.integer('revision').notNullable().defaultTo(1);
      table.integer('attention_version').notNullable().defaultTo(0);
      table.uuid('created_by').notNullable();
      table.uuid('creation_operation_id').notNullable();
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.primary(['tenant', 'conversation_id']);
      table.unique(['tenant', 'creation_operation_id'], { indexName: 'conversations_creation_operation_unique' });
      table.unique(['tenant', 'conversation_id', 'owner_id'], { indexName: 'conversations_owner_pin_unique' });
      table.index(['tenant', 'owner_type', 'owner_id'], 'conversations_owner_idx');
      table.check("owner_type ~ '^[a-z][a-z0-9_]{0,63}$'", [], 'conversations_owner_type_check');
      table.check("kind ~ '^[a-z][a-z0-9_]{0,63}$'", [], 'conversations_kind_check');
      table.check('char_length(name) BETWEEN 1 AND 160', [], 'conversations_name_check');
      table.check("audience IN ('organization_private', 'shared_it')", [], 'conversations_audience_check');
      table.check("status IN ('open', 'done')", [], 'conversations_status_check');
      table.check('revision >= 1 AND attention_version >= 0', [], 'conversations_version_check');
    }));
  }
  await ensureTenantDistribution(knex, TABLE);
};

exports.down = async function down(knex) {
  if ((await knex.schema.hasTable(TABLE)) && (await knex(TABLE).first())) {
    throw new Error(`Cannot discard retained ${TABLE} rows`);
  }
  await knex.schema.dropTableIfExists(TABLE);
};
