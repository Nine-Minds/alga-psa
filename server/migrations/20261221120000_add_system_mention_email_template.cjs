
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
  const { CATEGORIES, SUBTYPES } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
  const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
  const { getTemplate, SUBTYPE_NAME } = require('./utils/templates/email/system/userMentioned.cjs');

  const category = CATEGORIES.find(entry => entry.name === 'System');
  const subtype = SUBTYPES.find(entry => entry.category === category.name && entry.name === SUBTYPE_NAME);
  // migration-lint: allow 5 - inserts at most one fixed category by unique name and preserves any existing settings
  await knex('notification_categories').insert(category).onConflict('name').ignore();
  const { id } = await knex('notification_categories').where({ name: category.name }).first('id');
  // migration-lint: allow 5 - inserts at most one fixed subtype by unique category and name
  await knex('notification_subtypes').insert({
    category_id: id,
    name: subtype.name,
    description: subtype.description,
    is_enabled: true,
    is_default_enabled: true,
  }).onConflict(['category_id', 'name']).ignore();
  await upsertEmailTemplate(knex, getTemplate());
};

exports.down = async function(knex) {
  const { deleteEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
  const { TEMPLATE_NAME, SUBTYPE_NAME } = require('./utils/templates/email/system/userMentioned.cjs');

  // The in-app 'user-mentioned' subtype predates this migration and is left alone.
  await deleteEmailTemplate(knex, TEMPLATE_NAME);
  await knex('notification_subtypes').where({ name: SUBTYPE_NAME })
    .whereIn('category_id', knex('notification_categories').select('id').where({ name: 'System' }))
    .del();
  await knex('notification_categories').where({ name: 'System' }).whereNotExists(
    knex('notification_subtypes')
      .select(knex.raw('1'))
      .whereRaw('notification_subtypes.category_id = notification_categories.id')
  ).del();
};
