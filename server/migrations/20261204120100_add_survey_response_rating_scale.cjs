/**
 * survey_responses.rating_scale — the scale a response was actually given on.
 *
 * The negative-response rule is now the bottom 40% of the scale rather than a
 * flat "rating <= 2", and the analytics SQL has to evaluate it per row. Reading
 * the template's scale at query time will not do: an MSP that moves a survey
 * from 5 to 10 points would silently re-grade every response ever given, so the
 * scale is stamped on the response at submit time and frozen there.
 *
 * The backfill has only the template's current scale to work from — history of
 * the setting does not exist — so pre-existing rows are stamped with it; from
 * this migration on, a later change to the template leaves them alone.
 *
 * Backfill is one UPDATE per (tenant, template) with literal values — never a
 * column reference in SET, never one statement per response (Citus).
 */

const TABLE = 'survey_responses';
const COLUMN = 'rating_scale';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.raw(`ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} INTEGER NOT NULL DEFAULT 5`);
  }

  // One statement per (tenant, template): every response of that template was
  // answered on that template's scale, and the value goes in as a literal.
  const templates = await knex('survey_templates').select('tenant', 'template_id', 'rating_scale');
  for (const template of templates) {
    const scale = Number(template.rating_scale) || 5;
    if (scale === 5) continue; // already the column default
    await knex(TABLE)
      .where({ tenant: template.tenant, template_id: template.template_id })
      .update({ [COLUMN]: scale });
  }
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS ${COLUMN}`);
};
