'use strict';

/**
 * Step 2 of 2 for 20261226120000: validates the service_request_scope CHECK. The scan runs outside a
 * transaction under SHARE UPDATE EXCLUSIVE, so reads and writes of the groups continue.
 */

exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw(
    'ALTER TABLE client_portal_visibility_groups VALIDATE CONSTRAINT client_portal_visibility_groups_service_request_scope_check'
  );
};

exports.down = async function down() {
  // A validated constraint is not un-validated; 20261226120000 drops it.
};
