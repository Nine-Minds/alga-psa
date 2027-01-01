'use strict';

/**
 * The email a scheduled report is delivered in, in every supported language.
 *
 * Its own category: a scheduled report is not a ticket, invoice or survey
 * notification, and a recipient who mutes one of those must not lose their
 * reports with it.
 */

const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
const { getTemplate, SUBTYPE_NAME, TEMPLATE_NAME } = require('./utils/templates/email/reports/scheduledReport.cjs');

const CATEGORY_NAME = 'Reports';

exports.up = async function up(knex) {
  // migration-lint: allow 5 - inserts exactly one global notification category and one subtype by name (upsert on the natural key); the row count is a literal 1, not a function of table size, so there is nothing to batch
  const [category] = await knex('notification_categories')
    .insert({
      name: CATEGORY_NAME,
      description: 'Scheduled delivery of reports from the reports hub',
      is_enabled: true,
      is_default_enabled: true,
    })
    .onConflict('name')
    .merge({ description: knex.raw('excluded.description') })
    .returning('*');

  // migration-lint: allow 5 - the single subtype row for this template, upserted on (category_id, name); bounded by that one literal, not by table size
  await knex('notification_subtypes')
    .insert({
      category_id: category.id,
      name: SUBTYPE_NAME,
      description: 'A report emailed on its schedule',
      is_enabled: true,
      is_default_enabled: true,
    })
    .onConflict(['category_id', 'name'])
    .merge({ description: knex.raw('excluded.description') });

  await upsertEmailTemplate(knex, getTemplate());
};

exports.down = async function down(knex) {
  await knex('system_email_templates').where({ name: TEMPLATE_NAME }).del();
  await knex('notification_subtypes').where({ name: SUBTYPE_NAME }).del();
  await knex('notification_categories')
    .where({ name: CATEGORY_NAME })
    .whereNotExists(
      knex('notification_subtypes')
        .select(knex.raw('1'))
        .whereRaw('notification_subtypes.category_id = notification_categories.id'),
    )
    .del();
};
