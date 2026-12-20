// Keep the same coordinator-local placement as mcp_oauth_grants. The delivery
// worker claims jobs across tenants, then loads records in the owner's tenant.
exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('mcp_event_subscriptions'))) {
    await knex.schema.createTable('mcp_event_subscriptions', t => {
      t.text('id').primary();
      t.string('tenant').notNullable();
      t.uuid('user_id').notNullable();
      t.text('owner_kind').notNullable();
      t.uuid('connection_id').notNullable();
      t.check("owner_kind IN ('oauth','agent','api_key')");
      t.text('name').notNullable();
      t.jsonb('filters').notNullable();
      t.text('destination').notNullable();
      t.text('scheme').notNullable();
      t.timestamp('verified_at').notNullable();
      t.timestamp('expires_at').notNullable();
      t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      t.boolean('paused').notNullable().defaultTo(false);
      t.index(['tenant', 'name', 'expires_at']);
      t.index(['tenant', 'owner_kind', 'connection_id']);
    });
  }
  if (!(await knex.schema.hasTable('mcp_event_deliveries'))) {
    await knex.schema.createTable('mcp_event_deliveries', t => {
      t.string('tenant').notNullable();
      t.text('subscription_id').notNullable().references('id').inTable('mcp_event_subscriptions').onDelete('CASCADE');
      t.text('event_id').notNullable();
      t.timestamp('occurred_at').notNullable();
      t.uuid('ticket_id').notNullable();
      t.uuid('comment_id').nullable();
      t.text('state').notNullable().defaultTo('pending');
      t.integer('attempts').notNullable().defaultTo(0);
      t.timestamp('due_at').notNullable().defaultTo(knex.fn.now());
      t.integer('http_status').nullable();
      t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
      t.primary(['tenant', 'subscription_id', 'event_id']);
      t.index(['state', 'due_at']);
      t.index('subscription_id');
    });
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('mcp_event_deliveries');
  await knex.schema.dropTableIfExists('mcp_event_subscriptions');
};
