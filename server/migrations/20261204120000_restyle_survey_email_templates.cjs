/**
 * Re-upsert both survey email templates after moving them onto the shared
 * branded layout and into a template-rendered rating row.
 *
 * `system_email_templates` only. A tenant that applied an email palette keeps
 * its own copy in `tenant_email_templates`; that row still renders (every
 * variable it uses is still populated) and the branding classifier now knows
 * the superseded stock, so the next "Apply branding" rebuilds it from this
 * one. See packages/email/src/branding/supersededSurveyStock.ts.
 */

const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
const surveyTicketClosed = require('./utils/templates/email/surveys/surveyTicketClosed.cjs');
const surveyProjectClosed = require('./utils/templates/email/surveys/surveyProjectClosed.cjs');

exports.up = async function up(knex) {
  await upsertEmailCategoriesAndSubtypes(knex);
  await upsertEmailTemplate(knex, surveyTicketClosed.getTemplate());
  await upsertEmailTemplate(knex, surveyProjectClosed.getTemplate());
};

exports.down = async function down() {
  // Content-only re-upsert: the previous bodies are not recoverable from the
  // template modules, and deleting the rows would leave surveys unsendable.
};
