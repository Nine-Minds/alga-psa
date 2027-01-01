'use strict';

/**
 * Step 2 of 2 for 20261224120000: validates `tickets_contact_group_foreign`. The scan runs outside a
 * transaction under SHARE UPDATE EXCLUSIVE, so ticket reads and writes continue.
 */

const FOREIGN_KEY = 'tickets_contact_group_foreign';

exports.config = { transaction: false };

exports.up = async function up(knex) {
  const { rows } = await knex.raw(
    'SELECT convalidated FROM pg_constraint WHERE conname = ? AND conrelid = ?::regclass',
    [FOREIGN_KEY, 'tickets'],
  );
  if (rows.length > 0 && !rows[0].convalidated) {
    await knex.raw(`ALTER TABLE tickets VALIDATE CONSTRAINT ${FOREIGN_KEY}`);
  }
};

exports.down = async function down() {
  // A validated constraint is not un-validated; 20261224120000 drops it.
};
