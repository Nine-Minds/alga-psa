'use strict';

/**
 * Validates what 20261230100000 added NOT VALID: the widened entity-type check (then moved back under
 * its original name), the owner check and both owner foreign keys. VALIDATE CONSTRAINT holds SHARE
 * UPDATE EXCLUSIVE only, so reads and writes continue during the scan. Non-transactional, so each lock
 * is released at once; a rerun resumes from the live catalog state.
 */

const { validateWidenedCheck, promoteWidenedCheck } = require('./utils/widenCheckIn.cjs');

const LINKS = 'external_entity_links';
const ENTITY_TYPE_CHECK = { table: LINKS, name: 'external_entity_links_entity_type_check' };
const CONSTRAINTS = [
  'external_entity_links_owner_check',
  'external_entity_links_project_fkey',
  'external_entity_links_task_fkey',
];

exports.up = async function up(knex) {
  await validateWidenedCheck(knex, ENTITY_TYPE_CHECK);
  await promoteWidenedCheck(knex, ENTITY_TYPE_CHECK);
  for (const name of CONSTRAINTS) {
    await knex.raw(`ALTER TABLE ${LINKS} VALIDATE CONSTRAINT ${name}`);
  }
};

/** Validation has no inverse; 20261230100000 removes the constraints. */
exports.down = async function down() {};

exports.config = { transaction: false };
