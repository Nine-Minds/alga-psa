// Keep the same coordinator-local placement as mcp_oauth_grants. The delivery
// worker claims jobs across tenants, then loads records in the owner's tenant.
exports.up = async function (knex) {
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
  // Revocations include refresh-token replay and RFC 7009. Clean up atomically
  // so re-consent on the same grant can never resume old subscriptions.
  await knex.raw(`
    CREATE FUNCTION mcp_disconnect_events() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM mcp_event_subscriptions WHERE owner_kind = 'oauth' AND connection_id = OLD.grant_id AND tenant = OLD.tenant;
      RETURN NULL;
    END $$;
    CREATE TRIGGER mcp_disconnect_events AFTER UPDATE OF revoked_at ON mcp_oauth_grants
    FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION mcp_disconnect_events();
    CREATE TRIGGER mcp_delete_events AFTER DELETE ON mcp_oauth_grants
    FOR EACH ROW EXECUTE FUNCTION mcp_disconnect_events();
  `);
};

exports.down = async function (knex) {
  await knex.raw('DROP TRIGGER IF EXISTS mcp_disconnect_events ON mcp_oauth_grants');
  await knex.raw('DROP TRIGGER IF EXISTS mcp_delete_events ON mcp_oauth_grants');
  await knex.raw('DROP FUNCTION IF EXISTS mcp_disconnect_events()');
  await knex.schema.dropTableIfExists('mcp_event_deliveries');
  await knex.schema.dropTableIfExists('mcp_event_subscriptions');
};
