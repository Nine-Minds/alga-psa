
/**
 * Adds the stock email template for @-mentions:
 * - category/subtype: System / user-mentioned
 * - template: user-mentioned
 *
 * This is one email template across task comments, ticket comments, and
 * documents. The delivery context selects the entity type and name.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function(knex) {
  const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
  const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
  const { getTemplate } = require('./utils/templates/email/system/userMentioned.cjs');

  await upsertEmailCategoriesAndSubtypes(knex);
  await upsertEmailTemplate(knex, getTemplate());
};

exports.down = async function(knex) {
  const { deleteEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
  const { TEMPLATE_NAME, SUBTYPE_NAME } = require('./utils/templates/email/system/userMentioned.cjs');

  // The in-app 'user-mentioned' subtype predates this migration and is left alone.
  await deleteEmailTemplate(knex, TEMPLATE_NAME);
  await knex('notification_subtypes').where({ name: SUBTYPE_NAME }).del();
  await knex('notification_categories').where({ name: 'System' }).whereNotExists(
    knex('notification_subtypes')
      .select(knex.raw('1'))
      .whereRaw('notification_subtypes.category_id = notification_categories.id')
  ).del();
};
