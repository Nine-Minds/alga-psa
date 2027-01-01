/**
 * Lets a `webhooks` row describe an MCP event subscription as well as a tenant webhook.
 * Existing rows take the defaults ('tenant' / 'alga' / 'full') and behave as before.
 *
 * The CHECK constraints are added NOT VALID here and validated in
 * 20261221100200_validate_webhook_owner_profile_checks.cjs.
 */
/** @param { import('knex').Knex } knex */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('webhooks'))) return;

  await knex.raw(`
    ALTER TABLE webhooks
      ADD COLUMN IF NOT EXISTS owner_kind text NOT NULL DEFAULT 'tenant',
      ADD COLUMN IF NOT EXISTS owner_user_id uuid,
      ADD COLUMN IF NOT EXISTS owner_connection_id text,
      ADD COLUMN IF NOT EXISTS expires_at timestamptz,
      ADD COLUMN IF NOT EXISTS delivery_profile text NOT NULL DEFAULT 'alga',
      ADD COLUMN IF NOT EXISTS payload_mode text NOT NULL DEFAULT 'full',
      ADD COLUMN IF NOT EXISTS subscription_key text,
      ADD COLUMN IF NOT EXISTS subscription_meta jsonb
  `);

  await knex.raw('ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_owner_kind_check');
  await knex.raw(`
    ALTER TABLE webhooks ADD CONSTRAINT webhooks_owner_kind_check
    CHECK (owner_kind IN ('tenant', 'mcp_user', 'mcp_agent', 'mcp_api_key')) NOT VALID
  `);
  await knex.raw('ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_delivery_profile_check');
  await knex.raw(`
    ALTER TABLE webhooks ADD CONSTRAINT webhooks_delivery_profile_check
    CHECK (delivery_profile IN ('alga', 'mcp_events')) NOT VALID
  `);
  await knex.raw('ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_payload_mode_check');
  await knex.raw(`
    ALTER TABLE webhooks ADD CONSTRAINT webhooks_payload_mode_check
    CHECK (payload_mode IN ('full', 'ids_only')) NOT VALID
  `);
};

/** @param { import('knex').Knex } knex */
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('webhooks'))) return;

  await knex.raw('ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_owner_kind_check');
  await knex.raw('ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_delivery_profile_check');
  await knex.raw('ALTER TABLE webhooks DROP CONSTRAINT IF EXISTS webhooks_payload_mode_check');
  await knex.raw(`
    ALTER TABLE webhooks
      DROP COLUMN IF EXISTS owner_kind,
      DROP COLUMN IF EXISTS owner_user_id,
      DROP COLUMN IF EXISTS owner_connection_id,
      DROP COLUMN IF EXISTS expires_at,
      DROP COLUMN IF EXISTS delivery_profile,
      DROP COLUMN IF EXISTS payload_mode,
      DROP COLUMN IF EXISTS subscription_key,
      DROP COLUMN IF EXISTS subscription_meta
  `);
};
