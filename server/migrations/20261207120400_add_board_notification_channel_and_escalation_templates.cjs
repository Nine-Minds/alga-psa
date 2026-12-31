/**
 * Board notification rules: customer reply and unassigned escalation notification
 * catalog (2026-12-07, alga-2026-0003555).
 *
 * Upserts:
 *  - Internal notification subtypes & 9-locale templates:
 *      ticket-board-customer-reply
 *      ticket-board-unassigned-escalation
 *  - Email notification subtypes:
 *      Board Ticket Customer Reply
 *      Board Ticket Unassigned Escalation
 *  - System email templates (9 locales):
 *      ticket-board-customer-reply
 *      ticket-board-unassigned-escalation
 *
 * Upsert semantics throughout so the migration is safely re-runnable.
 */

const { upsertCategoriesAndSubtypes } = require('./utils/templates/internal/categoriesAndSubtypes.cjs');
const { upsertInternalTemplates } = require('./utils/templates/_shared/upsertInternalTemplates.cjs');
const { TEMPLATES: TICKET_TEMPLATES } = require('./utils/templates/internal/tickets.cjs');
const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
const { upsertEmailTemplate, deleteEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
const {
  TEMPLATE_NAME: CUSTOMER_REPLY_EMAIL_NAME,
  SUBTYPE_NAME: CUSTOMER_REPLY_EMAIL_SUBTYPE,
  getTemplate: ticketBoardCustomerReplyEmail,
} = require('./utils/templates/email/tickets/ticketBoardCustomerReply.cjs');
const {
  TEMPLATE_NAME: UNASSIGNED_ESCALATION_EMAIL_NAME,
  SUBTYPE_NAME: UNASSIGNED_ESCALATION_EMAIL_SUBTYPE,
  getTemplate: ticketBoardUnassignedEscalationEmail,
} = require('./utils/templates/email/tickets/ticketBoardUnassignedEscalation.cjs');

const INTERNAL_NAMES = [
  'ticket-board-customer-reply',
  'ticket-board-unassigned-escalation',
];
const EMAIL_SUBTYPE_NAMES = [
  CUSTOMER_REPLY_EMAIL_SUBTYPE,
  UNASSIGNED_ESCALATION_EMAIL_SUBTYPE,
];

exports.up = async function up(knex) {
  await upsertCategoriesAndSubtypes(knex);
  await upsertInternalTemplates(
    knex,
    TICKET_TEMPLATES.filter((template) => INTERNAL_NAMES.includes(template.templateName)),
  );

  await upsertEmailCategoriesAndSubtypes(knex);
  await upsertEmailTemplate(knex, ticketBoardCustomerReplyEmail());
  await upsertEmailTemplate(knex, ticketBoardUnassignedEscalationEmail());
};

exports.down = async function down(knex) {
  await deleteEmailTemplate(knex, CUSTOMER_REPLY_EMAIL_NAME);
  await deleteEmailTemplate(knex, UNASSIGNED_ESCALATION_EMAIL_NAME);
  await knex('notification_subtypes').whereIn('name', EMAIL_SUBTYPE_NAMES).del();
  await knex('internal_notification_templates').whereIn('name', INTERNAL_NAMES).del();
  await knex('internal_notification_subtypes').whereIn('name', INTERNAL_NAMES).del();
};

// Citus: category/subtype/template upserts are idempotent; keep them outside a
// single transaction so coordinator-local reference writes stay decoupled.
exports.config = { transaction: false };
