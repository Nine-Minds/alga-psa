/**
 * Ticket emails: render the Description box from the sanitised HTML rendition
 * (`ticket.descriptionHtml`) instead of the Markdown-flavoured text rendition,
 * so a reader no longer sees `![](/api/documents/view/...)`, `**bold**` or
 * `[text](url)` in the body (alga-2026-0003457). The text/plain part keeps
 * `ticket.description`.
 *
 * Editing a template module changes nothing in a deployed database, so this
 * re-upserts the templates whose HTML body moved, in every language the modules
 * produce: ticket-created-client (our autoresponder), ticket-assigned,
 * ticket-team-assigned and ticket-board-status-entered. ticket-created and
 * ticket-board-created already render descriptionHtml (20261123000214,
 * 20261117060736) and their output is unchanged here.
 *
 * Tenant-customised rows (tenant_email_templates) are not touched. Upsert
 * semantics (merge by (name, language_code)) make it idempotent.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function (knex) {
  const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
  const templates = [
    require('./utils/templates/email/tickets/ticketCreatedClient.cjs'),
    require('./utils/templates/email/tickets/ticketAssigned.cjs'),
    require('./utils/templates/email/tickets/ticketTeamAssigned.cjs'),
    require('./utils/templates/email/tickets/ticketBoardStatusEntered.cjs'),
  ];

  for (const template of templates) {
    await upsertEmailTemplate(knex, template.getTemplate());
    console.log(`  ✓ ${template.TEMPLATE_NAME} email template upserted`);
  }
};

/**
 * No-op: the previous template body is not recoverable from source, and the
 * upserted template is a superset-safe replacement.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function () {};
