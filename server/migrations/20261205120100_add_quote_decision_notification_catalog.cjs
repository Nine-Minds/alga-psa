/**
 * Quote decision MSP notification catalog.
 *
 * Adds the internal (`quotes`) category with `quote-accepted` / `quote-rejected`
 * subtypes and templates, and the email-side `Quote Accepted` / `Quote Rejected`
 * subtypes with the `quote-accepted-msp-email` / `quote-rejected-msp-email`
 * templates. Every template carries the full locale set the internal templates
 * already ship. Additive only: no public locale JSON.
 */

const { upsertCategoriesAndSubtypes } = require('./utils/templates/internal/categoriesAndSubtypes.cjs');
const { upsertInternalTemplates } = require('./utils/templates/_shared/upsertInternalTemplates.cjs');
const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
const { TEMPLATES } = require('./utils/templates/internal/quotes.cjs');
const { getTemplate: quoteAcceptedMspEmail, TEMPLATE_NAME: ACCEPTED_EMAIL } = require('./utils/templates/email/quotes/quoteAcceptedMspEmail.cjs');
const { getTemplate: quoteRejectedMspEmail, TEMPLATE_NAME: REJECTED_EMAIL } = require('./utils/templates/email/quotes/quoteRejectedMspEmail.cjs');

const INTERNAL_TEMPLATE_NAMES = ['quote-accepted', 'quote-rejected'];
const INTERNAL_SUBTYPE_NAMES = ['quote-accepted', 'quote-rejected'];
const EMAIL_TEMPLATE_NAMES = [ACCEPTED_EMAIL, REJECTED_EMAIL];
const EMAIL_SUBTYPE_NAMES = ['Quote Accepted', 'Quote Rejected'];

exports.up = async function up(knex) {
  await upsertCategoriesAndSubtypes(knex);
  await upsertInternalTemplates(knex, TEMPLATES);

  await upsertEmailCategoriesAndSubtypes(knex);
  await upsertEmailTemplate(knex, quoteAcceptedMspEmail());
  await upsertEmailTemplate(knex, quoteRejectedMspEmail());
};

exports.down = async function down(knex) {
  await knex('system_email_templates').whereIn('name', EMAIL_TEMPLATE_NAMES).del();
  await knex('notification_subtypes').whereIn('name', EMAIL_SUBTYPE_NAMES).del();
  await knex('notification_categories')
    .where({ name: 'Quotes' })
    .whereNotExists(
      knex('notification_subtypes')
        .select(knex.raw('1'))
        .whereRaw('notification_subtypes.category_id = notification_categories.id')
    )
    .del();

  await knex('internal_notification_templates').whereIn('name', INTERNAL_TEMPLATE_NAMES).del();
  await knex('internal_notification_subtypes').whereIn('name', INTERNAL_SUBTYPE_NAMES).del();
  await knex('internal_notification_categories')
    .where({ name: 'quotes' })
    .whereNotExists(
      knex('internal_notification_subtypes')
        .select(knex.raw('1'))
        .whereRaw(
          'internal_notification_subtypes.internal_category_id = internal_notification_categories.internal_notification_category_id'
        )
    )
    .del();
};

// Citus: category/subtype/template upserts are idempotent; keep them out of a
// single transaction so a coordinator-local reference-table write is never
// coupled to a parallel multi-shard operation.
exports.config = { transaction: false };
