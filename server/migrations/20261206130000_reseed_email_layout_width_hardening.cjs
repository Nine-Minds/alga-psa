/**
 * Re-seed the stock email templates that render through _shared/emailLayout.cjs
 * (alga-2026-0002532).
 *
 * The layout now: fixes the card at 600px for Outlook only (an MSO conditional
 * ghost table) and uses max-width:600px; width:100% everywhere else; sets
 * table-layout:fixed and mso-table-lspace/rspace on the outer and card tables;
 * adds -webkit-text-size-adjust, -ms-text-size-adjust and
 * x-apple-disable-message-reformatting; and lets the body cell wrap long tokens.
 * An over-wide description could stretch the card, so New Outlook/OWA shrank the
 * whole message and classic Outlook clipped it.
 *
 * It also carries the stock ticket-created-client change from PR #4433: the
 * Description box is omitted for tickets created from email
 * ({{#unless ticket.fromEmail}}), in both the HTML and text parts. That change's
 * own migration (20261117033448) is folded into this one so the template is
 * seeded once, not twice.
 *
 * Scope: ONLY system_email_templates rows, merged by (name, language_code) through
 * upsertEmailTemplate, exactly like the earlier reseed migrations. Nothing here
 * reads or writes tenant_email_templates, so a tenant's customised or
 * branding-generated copy is never overwritten. Those tenants keep their own
 * layout; the rich-text normaliser still applies to them at send time.
 *
 * Rows changed: every language of the 53 templates listed below (the templates whose
 * source calls wrapEmailLayout). The auth templates, surveys, coManaged, rmm and
 * mspTenantRecovery do not use that layout and are not touched.
 */
const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');

const TEMPLATES = [
  ['appointment-assigned-technician', () => require('./utils/templates/email/appointments/appointmentAssignedTechnician.cjs')],
  ['appointment-request-approved', () => require('./utils/templates/email/appointments/appointmentRequestApproved.cjs')],
  ['appointment-request-declined', () => require('./utils/templates/email/appointments/appointmentRequestDeclined.cjs')],
  ['appointment-request-received', () => require('./utils/templates/email/appointments/appointmentRequestReceived.cjs')],
  ['new-appointment-request', () => require('./utils/templates/email/appointments/newAppointmentRequest.cjs')],
  ['credit-expiring', () => require('./utils/templates/email/billing/creditExpiration.cjs')],
  ['prepaid-bucket-threshold-reached', () => require('./utils/templates/email/billing/prepaidBucketThresholdReached.cjs')],
  ['prepaid-credit-low-balance', () => require('./utils/templates/email/billing/prepaidCreditLowBalance.cjs')],
  ['prepaid-replenishment-created', () => require('./utils/templates/email/billing/prepaidReplenishmentCreated.cjs')],
  ['invoice-email', () => require('./utils/templates/email/invoices/invoiceEmail.cjs')],
  ['invoice-generated', () => require('./utils/templates/email/invoices/invoiceGenerated.cjs')],
  ['invoice-receipt-email', () => require('./utils/templates/email/invoices/invoiceReceiptEmail.cjs')],
  ['payment-overdue', () => require('./utils/templates/email/invoices/paymentOverdue.cjs')],
  ['payment-received', () => require('./utils/templates/email/invoices/paymentReceived.cjs')],
  ['opportunity-weekly-digest', () => require('./utils/templates/email/opportunities/opportunityWeeklyDigest.cjs')],
  ['milestone-completed', () => require('./utils/templates/email/projects/milestoneCompleted.cjs')],
  ['project-assigned', () => require('./utils/templates/email/projects/projectAssigned.cjs')],
  ['project-budget-exceeded', () => require('./utils/templates/email/projects/projectBudgetExceeded.cjs')],
  ['project-budget-threshold-reached', () => require('./utils/templates/email/projects/projectBudgetThresholdReached.cjs')],
  ['project-closed', () => require('./utils/templates/email/projects/projectClosed.cjs')],
  ['project-created', () => require('./utils/templates/email/projects/projectCreated.cjs')],
  ['project-milestone-ready', () => require('./utils/templates/email/projects/projectMilestoneReady.cjs')],
  ['project-status-update', () => require('./utils/templates/email/projects/projectStatusUpdate.cjs')],
  ['project-task-assigned-additional', () => require('./utils/templates/email/projects/projectTaskAssignedAdditional.cjs')],
  ['project-task-assigned-primary', () => require('./utils/templates/email/projects/projectTaskAssignedPrimary.cjs')],
  ['project-updated', () => require('./utils/templates/email/projects/projectUpdated.cjs')],
  ['task-comment-added', () => require('./utils/templates/email/projects/taskCommentAdded.cjs')],
  ['task-updated', () => require('./utils/templates/email/projects/taskUpdated.cjs')],
  ['quote-accepted-msp-email', () => require('./utils/templates/email/quotes/quoteAcceptedMspEmail.cjs')],
  ['quote-email', () => require('./utils/templates/email/quotes/quoteEmail.cjs')],
  ['quote-rejected-msp-email', () => require('./utils/templates/email/quotes/quoteRejectedMspEmail.cjs')],
  ['quote-reminder-email', () => require('./utils/templates/email/quotes/quoteReminder.cjs')],
  ['sla-breach', () => require('./utils/templates/email/sla/slaBreach.cjs')],
  ['sla-escalation', () => require('./utils/templates/email/sla/slaEscalation.cjs')],
  ['sla-warning', () => require('./utils/templates/email/sla/slaWarning.cjs')],
  ['ticket-agent-assigned-client', () => require('./utils/templates/email/tickets/ticketAgentAssignedClient.cjs')],
  ['ticket-assigned', () => require('./utils/templates/email/tickets/ticketAssigned.cjs')],
  ['ticket-auto-close-warning', () => require('./utils/templates/email/tickets/ticketAutoCloseWarning.cjs')],
  ['ticket-board-client-reply-unassigned', () => require('./utils/templates/email/tickets/ticketBoardClientReplyUnassigned.cjs')],
  ['ticket-board-created', () => require('./utils/templates/email/tickets/ticketBoardCreated.cjs')],
  ['ticket-board-status-entered', () => require('./utils/templates/email/tickets/ticketBoardStatusEntered.cjs')],
  ['ticket-closed', () => require('./utils/templates/email/tickets/ticketClosed.cjs')],
  ['ticket-closed-client', () => require('./utils/templates/email/tickets/ticketClosedClient.cjs')],
  ['ticket-comment-added', () => require('./utils/templates/email/tickets/ticketCommentAdded.cjs')],
  ['ticket-comment-added-client', () => require('./utils/templates/email/tickets/ticketCommentAddedClient.cjs')],
  ['ticket-created', () => require('./utils/templates/email/tickets/ticketCreated.cjs')],
  ['ticket-created-client', () => require('./utils/templates/email/tickets/ticketCreatedClient.cjs')],
  ['ticket-team-assigned', () => require('./utils/templates/email/tickets/ticketTeamAssigned.cjs')],
  ['ticket-updated', () => require('./utils/templates/email/tickets/ticketUpdated.cjs')],
  ['ticket-updated-client', () => require('./utils/templates/email/tickets/ticketUpdatedClient.cjs')],
  ['time-entry-approved', () => require('./utils/templates/email/time/timeEntryApproved.cjs')],
  ['time-entry-rejected', () => require('./utils/templates/email/time/timeEntryRejected.cjs')],
  ['time-entry-submitted', () => require('./utils/templates/email/time/timeEntrySubmitted.cjs')],
];

exports.up = async function (knex) {
  for (const [name, load] of TEMPLATES) {
    const template = load().getTemplate();
    if (template.templateName !== name) {
      throw new Error(`Template module for '${name}' declares '${template.templateName}'`);
    }
    // A subtype missing in this database (an optional feature never installed) skips that template.
    await upsertEmailTemplate(knex, template, { skipMissingSubtype: true });
  }
};

exports.down = async function () {
  // No-op: the previous content is reproducible from the template sources at the previous revision.
};
