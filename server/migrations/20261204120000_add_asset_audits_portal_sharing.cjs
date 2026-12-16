/**
 * Site audits — sharing a completed run with the client's portal.
 *
 * `portal_shared_at` is the whole switch: the client portal reads only audits
 * where it is not null, at query time, so un-sharing takes effect on the next
 * page load and nothing is ever copied into a second place. `portal_shared_by`
 * records which MSP user shared it; un-sharing nulls both.
 *
 * Additive and nullable, so every existing audit stays private until someone
 * shares it deliberately — the default the card asks for. Adding nullable
 * columns needs no distribution change on the Citus-distributed table.
 */

const TABLE = 'asset_audits';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'portal_shared_at'))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS portal_shared_at timestamptz NULL`);
  }
  if (!(await knex.schema.hasColumn(TABLE, 'portal_shared_by'))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS portal_shared_by uuid NULL`);
  }
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS portal_shared_by`);
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS portal_shared_at`);
};
