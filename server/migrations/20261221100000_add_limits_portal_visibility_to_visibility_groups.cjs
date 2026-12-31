/**
 * Whether a contact group restricts what its members see in the client portal.
 *
 * The default stays true: existing groups, and any writer that does not know the
 * column, keep limiting. A constant default is a catalog-only change, so the
 * distributed table needs no backfill.
 */
exports.config = { transaction: false };

exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE client_portal_visibility_groups
      ADD COLUMN IF NOT EXISTS limits_portal_visibility boolean NOT NULL DEFAULT true
  `);
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE client_portal_visibility_groups DROP COLUMN IF EXISTS limits_portal_visibility');
};
