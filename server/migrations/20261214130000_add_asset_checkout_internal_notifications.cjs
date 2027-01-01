/**
 * Seed the in-app notifications sent to the MSP user who did a checkout when the holder declines the
 * acceptance request or the checkout goes overdue (asset checkout parity, S31 / F042).
 */

const { upsertCategoriesAndSubtypes } = require('./utils/templates/internal/categoriesAndSubtypes.cjs');
const { upsertInternalTemplates } = require('./utils/templates/_shared/upsertInternalTemplates.cjs');
const { TEMPLATES } = require('./utils/templates/internal/assets.cjs');

exports.up = async function up(knex) {
  await upsertCategoriesAndSubtypes(knex);
  await upsertInternalTemplates(knex, TEMPLATES);
};

exports.down = async function down(knex) {
  await knex('internal_notification_templates').whereIn('name', TEMPLATES.map((t) => t.templateName)).del();
  await knex('internal_notification_subtypes').whereIn('name', TEMPLATES.map((t) => t.subtypeName)).del();
};
