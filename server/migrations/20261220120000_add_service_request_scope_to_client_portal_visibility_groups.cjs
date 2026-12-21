'use strict';

/**
 * Client portal service-request submission visibility scope.
 *
 * Adds an independently configurable service_request_scope to visibility groups:
 *   - existing groups backfill from ticket_scope (client/contact);
 *   - new groups and ungrouped contacts default to the narrow 'contact' scope;
 *   - 'group' is opt-in from the group editor.
 *
 * The column is added nullable, backfilled only where NULL, then given its
 * default/not-null constraint. That makes a rerun safe: an administrator's
 * stored 'group' value is never overwritten.
 *
 * The supporting contacts index leads with tenant so it remains valid on the
 * Citus-distributed contacts table.
 */
exports.config = { transaction: false };

async function constraintExists(knex, tableName, constraintName) {
  const result = await knex.raw(
    `SELECT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conname = ? AND conrelid = ?::regclass
     ) AS present`,
    [constraintName, tableName],
  );
  return Boolean(result.rows?.[0]?.present);
}

exports.up = async function up(knex) {
  await knex.raw(
    'ALTER TABLE client_portal_visibility_groups ADD COLUMN IF NOT EXISTS service_request_scope text',
  );

  await knex.raw(`
    UPDATE client_portal_visibility_groups
    SET service_request_scope = CASE
      WHEN ticket_scope IN ('client', 'contact') THEN ticket_scope
      ELSE 'contact'
    END
    WHERE service_request_scope IS NULL
  `);

  await knex.raw(`
    UPDATE client_portal_visibility_groups
    SET service_request_scope = 'contact'
    WHERE service_request_scope IS NULL
  `);

  await knex.raw(
    `ALTER TABLE client_portal_visibility_groups ALTER COLUMN service_request_scope SET DEFAULT 'contact'`,
  );
  await knex.raw(
    `ALTER TABLE client_portal_visibility_groups ALTER COLUMN service_request_scope SET NOT NULL`,
  );

  if (!(await constraintExists(
    knex,
    'client_portal_visibility_groups',
    'client_portal_visibility_groups_service_request_scope_check',
  ))) {
    await knex.raw(`
      ALTER TABLE client_portal_visibility_groups
      ADD CONSTRAINT client_portal_visibility_groups_service_request_scope_check
      CHECK (service_request_scope IN ('client', 'contact', 'group'))
    `);
  }

  await knex.raw(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_contacts_tenant_client_visibility_group
    ON contacts (tenant, client_id, portal_visibility_group_id)
    WHERE portal_visibility_group_id IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw(
    'DROP INDEX CONCURRENTLY IF EXISTS idx_contacts_tenant_client_visibility_group',
  );
  await knex.raw(
    'ALTER TABLE client_portal_visibility_groups DROP CONSTRAINT IF EXISTS client_portal_visibility_groups_service_request_scope_check',
  );
  await knex.raw(
    'ALTER TABLE client_portal_visibility_groups DROP COLUMN IF EXISTS service_request_scope',
  );
};
