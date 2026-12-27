'use strict';

/**
 * Whose service requests a contact group shares with its members: 'contact' (nobody's; a member sees
 * its own and its reports'), 'group' (also those of the other members) or 'client' (all of the client's).
 *
 * New groups get the narrow 'contact'. Existing groups keep what their members see of tickets: 'client'
 * where a group that limits the portal shows all tickets of the client. A group that does not limit
 * stores ticket_scope 'client' as a filler, so it gets 'contact'.
 *
 * Only NULLs are filled, in batches per tenant, so a rerun never overwrites a stored choice. The CHECK
 * also refuses NULL; it is added NOT VALID and validated by 20261226120100.
 */

const CHECK = 'client_portal_visibility_groups_service_request_scope_check';
const BATCH = 1000;

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE client_portal_visibility_groups ADD COLUMN IF NOT EXISTS service_request_scope text');
  await knex.raw("ALTER TABLE client_portal_visibility_groups ALTER COLUMN service_request_scope SET DEFAULT 'contact'");

  const { rows: tenants } = await knex.raw(
    'SELECT DISTINCT tenant FROM client_portal_visibility_groups WHERE service_request_scope IS NULL'
  );
  for (const { tenant } of tenants) {
    let updated;
    do {
      ({ rowCount: updated } = await knex.raw(`
        UPDATE client_portal_visibility_groups
           SET service_request_scope = 'client'
         WHERE tenant = ?
           AND group_id IN (
             SELECT group_id FROM client_portal_visibility_groups
              WHERE tenant = ?
                AND service_request_scope IS NULL
                AND limits_portal_visibility
                AND ticket_scope = 'client'
              LIMIT ?
           )
      `, [tenant, tenant, BATCH]));
    } while (updated === BATCH);
    do {
      ({ rowCount: updated } = await knex.raw(`
        UPDATE client_portal_visibility_groups
           SET service_request_scope = 'contact'
         WHERE tenant = ?
           AND group_id IN (
             SELECT group_id FROM client_portal_visibility_groups
              WHERE tenant = ?
                AND service_request_scope IS NULL
              LIMIT ?
           )
      `, [tenant, tenant, BATCH]));
    } while (updated === BATCH);
  }

  await knex.raw(`ALTER TABLE client_portal_visibility_groups DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`
    ALTER TABLE client_portal_visibility_groups ADD CONSTRAINT ${CHECK}
    CHECK (service_request_scope IS NOT NULL AND service_request_scope IN ('client', 'contact', 'group')) NOT VALID
  `);
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE client_portal_visibility_groups DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw('ALTER TABLE client_portal_visibility_groups DROP COLUMN IF EXISTS service_request_scope');
};
