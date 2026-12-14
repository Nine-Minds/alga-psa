/**
 * Add Afrikaans email templates.
 *
 * Covers every source-of-truth email template module and only upserts
 * the `af` variants. Idempotent via (name, language_code).
 */

const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');

// Auth
const { getTemplate: authPasswordReset } = require('./utils/templates/email/auth/passwordReset.cjs');
const { getTemplate: authEmailVerification } = require('./utils/templates/email/auth/emailVerification.cjs');
const { getTemplate: authPortalInvitation } = require('./utils/templates/email/auth/portalInvitation.cjs');
const { getTemplate: authTenantRecovery } = require('./utils/templates/email/auth/tenantRecovery.cjs');
const { getTemplate: authMspTenantRecovery } = require('./utils/templates/email/auth/mspTenantRecovery.cjs');
const { getTemplate: authNoAccountFound } = require('./utils/templates/email/auth/noAccountFound.cjs');
const { getTemplate: authTeamInvitation } = require('./utils/templates/email/auth/teamInvitation.cjs');

// Tickets
const { getTemplate: ticketCreated } = require('./utils/templates/email/tickets/ticketCreated.cjs');
const { getTemplate: ticketCreatedClient } = require('./utils/templates/email/tickets/ticketCreatedClient.cjs');
const { getTemplate: ticketAssigned } = require('./utils/templates/email/tickets/ticketAssigned.cjs');
const { getTemplate: ticketUpdated } = require('./utils/templates/email/tickets/ticketUpdated.cjs');
const { getTemplate: ticketUpdatedClient } = require('./utils/templates/email/tickets/ticketUpdatedClient.cjs');
const { getTemplate: ticketClosed } = require('./utils/templates/email/tickets/ticketClosed.cjs');
const { getTemplate: ticketClosedClient } = require('./utils/templates/email/tickets/ticketClosedClient.cjs');
const { getTemplate: ticketCommentAdded } = require('./utils/templates/email/tickets/ticketCommentAdded.cjs');
const { getTemplate: ticketCommentAddedClient } = require('./utils/templates/email/tickets/ticketCommentAddedClient.cjs');
const { getTemplate: ticketAgentAssignedClient } = require('./utils/templates/email/tickets/ticketAgentAssignedClient.cjs');
const { getTemplate: ticketAutoCloseWarning } = require('./utils/templates/email/tickets/ticketAutoCloseWarning.cjs');
const { getTemplate: ticketTeamAssigned } = require('./utils/templates/email/tickets/ticketTeamAssigned.cjs');
const { getTemplate: ticketBoardClientReplyUnassigned } = require('./utils/templates/email/tickets/ticketBoardClientReplyUnassigned.cjs');
const { getTemplate: ticketBoardCreated } = require('./utils/templates/email/tickets/ticketBoardCreated.cjs');
const { getTemplate: ticketBoardCustomerReply } = require('./utils/templates/email/tickets/ticketBoardCustomerReply.cjs');
const { getTemplate: ticketBoardStatusEntered } = require('./utils/templates/email/tickets/ticketBoardStatusEntered.cjs');
const { getTemplate: ticketBoardUnassignedEscalation } = require('./utils/templates/email/tickets/ticketBoardUnassignedEscalation.cjs');

// Co-managed
const { getTemplate: coManagedRouting } = require('./utils/templates/email/coManaged/routing.cjs');

// Invoices
const { getTemplate: invoiceGenerated } = require('./utils/templates/email/invoices/invoiceGenerated.cjs');
const { getTemplate: invoiceEmail } = require('./utils/templates/email/invoices/invoiceEmail.cjs');
const { getTemplate: invoiceReceiptEmail } = require('./utils/templates/email/invoices/invoiceReceiptEmail.cjs');
const { getTemplate: paymentReceived } = require('./utils/templates/email/invoices/paymentReceived.cjs');
const { getTemplate: paymentOverdue } = require('./utils/templates/email/invoices/paymentOverdue.cjs');

// Billing
const { getTemplate: creditExpiration } = require('./utils/templates/email/billing/creditExpiration.cjs');
const { getTemplate: prepaidBucketThresholdReached } = require('./utils/templates/email/billing/prepaidBucketThresholdReached.cjs');
const { getTemplate: prepaidCreditLowBalance } = require('./utils/templates/email/billing/prepaidCreditLowBalance.cjs');
const { getTemplate: prepaidReplenishmentCreated } = require('./utils/templates/email/billing/prepaidReplenishmentCreated.cjs');

// Quotes
const { getTemplate: quoteEmail } = require('./utils/templates/email/quotes/quoteEmail.cjs');
const { getTemplate: quoteReminder } = require('./utils/templates/email/quotes/quoteReminder.cjs');
const { getTemplate: quoteAcceptedMspEmail } = require('./utils/templates/email/quotes/quoteAcceptedMspEmail.cjs');
const { getTemplate: quoteRejectedMspEmail } = require('./utils/templates/email/quotes/quoteRejectedMspEmail.cjs');

// Opportunities
const { getTemplate: opportunityWeeklyDigest } = require('./utils/templates/email/opportunities/opportunityWeeklyDigest.cjs');

// Projects
const { getTemplate: projectCreated } = require('./utils/templates/email/projects/projectCreated.cjs');
const { getTemplate: projectUpdated } = require('./utils/templates/email/projects/projectUpdated.cjs');
const { getTemplate: projectClosed } = require('./utils/templates/email/projects/projectClosed.cjs');
const { getTemplate: projectAssigned } = require('./utils/templates/email/projects/projectAssigned.cjs');
const { getTemplate: projectTaskPrimary } = require('./utils/templates/email/projects/projectTaskAssignedPrimary.cjs');
const { getTemplate: projectTaskAdditional } = require('./utils/templates/email/projects/projectTaskAssignedAdditional.cjs');
const { getTemplate: taskUpdated } = require('./utils/templates/email/projects/taskUpdated.cjs');
const { getTemplate: milestoneCompleted } = require('./utils/templates/email/projects/milestoneCompleted.cjs');
const { getTemplate: taskCommentAdded } = require('./utils/templates/email/projects/taskCommentAdded.cjs');
const { getTemplate: projectBudgetExceeded } = require('./utils/templates/email/projects/projectBudgetExceeded.cjs');
const { getTemplate: projectBudgetThresholdReached } = require('./utils/templates/email/projects/projectBudgetThresholdReached.cjs');
const { getTemplate: projectMilestoneReady } = require('./utils/templates/email/projects/projectMilestoneReady.cjs');
const { getTemplate: projectStatusUpdate } = require('./utils/templates/email/projects/projectStatusUpdate.cjs');

// Appointments
const { getTemplate: apptReceived } = require('./utils/templates/email/appointments/appointmentRequestReceived.cjs');
const { getTemplate: apptApproved } = require('./utils/templates/email/appointments/appointmentRequestApproved.cjs');
const { getTemplate: apptDeclined } = require('./utils/templates/email/appointments/appointmentRequestDeclined.cjs');
const { getTemplate: apptNew } = require('./utils/templates/email/appointments/newAppointmentRequest.cjs');
const { getTemplate: apptAssignedTech } = require('./utils/templates/email/appointments/appointmentAssignedTechnician.cjs');

// Time
const { getTemplate: timeSubmitted } = require('./utils/templates/email/time/timeEntrySubmitted.cjs');
const { getTemplate: timeApproved } = require('./utils/templates/email/time/timeEntryApproved.cjs');
const { getTemplate: timeRejected } = require('./utils/templates/email/time/timeEntryRejected.cjs');

// Surveys
const { getTemplate: surveyTicketClosed } = require('./utils/templates/email/surveys/surveyTicketClosed.cjs');
const { getTemplate: surveyProjectClosed } = require('./utils/templates/email/surveys/surveyProjectClosed.cjs');

// RMM
const { getTemplate: rmmAlertTriggered } = require('./utils/templates/email/rmm/rmmAlertTriggered.cjs');

// SLA
const { getTemplate: slaWarning } = require('./utils/templates/email/sla/slaWarning.cjs');
const { getTemplate: slaBreach } = require('./utils/templates/email/sla/slaBreach.cjs');
const { getTemplate: slaEscalation } = require('./utils/templates/email/sla/slaEscalation.cjs');

const TEMPLATE_GETTERS = [
  authPasswordReset,
  authEmailVerification,
  authPortalInvitation,
  authTenantRecovery,
  authMspTenantRecovery,
  authNoAccountFound,
  authTeamInvitation,
  ticketCreated,
  ticketCreatedClient,
  ticketAssigned,
  ticketUpdated,
  ticketUpdatedClient,
  ticketClosed,
  ticketClosedClient,
  ticketCommentAdded,
  ticketCommentAddedClient,
  ticketAgentAssignedClient,
  ticketAutoCloseWarning,
  ticketTeamAssigned,
  ticketBoardClientReplyUnassigned,
  ticketBoardCreated,
  ticketBoardCustomerReply,
  ticketBoardStatusEntered,
  ticketBoardUnassignedEscalation,
  coManagedRouting,
  invoiceGenerated,
  invoiceEmail,
  invoiceReceiptEmail,
  paymentReceived,
  paymentOverdue,
  creditExpiration,
  prepaidBucketThresholdReached,
  prepaidCreditLowBalance,
  prepaidReplenishmentCreated,
  quoteEmail,
  quoteReminder,
  quoteAcceptedMspEmail,
  quoteRejectedMspEmail,
  opportunityWeeklyDigest,
  projectCreated,
  projectUpdated,
  projectClosed,
  projectAssigned,
  projectTaskPrimary,
  projectTaskAdditional,
  taskUpdated,
  milestoneCompleted,
  taskCommentAdded,
  projectBudgetExceeded,
  projectBudgetThresholdReached,
  projectMilestoneReady,
  projectStatusUpdate,
  apptReceived,
  apptApproved,
  apptDeclined,
  apptNew,
  apptAssignedTech,
  timeSubmitted,
  timeApproved,
  timeRejected,
  surveyTicketClosed,
  surveyProjectClosed,
  rmmAlertTriggered,
  slaWarning,
  slaBreach,
  slaEscalation,
];

function buildAfrikaansTemplateDefs() {
  return TEMPLATE_GETTERS.map((getter) => {
    const template = getter();
    const translations = template.translations.filter((translation) => translation.language === 'af');
    if (translations.length !== 1) {
      throw new Error(`Template '${template.templateName}' must define exactly one af translation`);
    }
    return {
      ...template,
      translations,
    };
  });
}

function templateNames() {
  return buildAfrikaansTemplateDefs().map((template) => template.templateName);
}

function buildAfrikaansRows(subtypes, now = new Date()) {
  const subtypeIdsByName = new Map(subtypes.map((subtype) => [subtype.name, subtype.id]));

  return buildAfrikaansTemplateDefs().map((template) => {
    const subtypeId = subtypeIdsByName.get(template.subtypeName);
    if (!subtypeId) {
      throw new Error(`Notification subtype '${template.subtypeName}' not found for template '${template.templateName}'`);
    }

    const translation = template.translations[0];
    return {
      name: template.templateName,
      language_code: 'af',
      subject: translation.subject,
      html_content: translation.htmlContent,
      text_content: translation.textContent,
      notification_subtype_id: subtypeId,
      updated_at: now,
    };
  });
}

async function upsertAfrikaansEmailRows(knex, rows) {
  if (rows.length === 0) return;
  // migration-lint: allow 5 - the fixed TEMPLATE_GETTERS list bounds the upsert to one af row per email template
  await knex('system_email_templates')
    .insert(rows)
    .onConflict(['name', 'language_code'])
    .merge(['subject', 'html_content', 'text_content', 'notification_subtype_id', 'updated_at']);
}

async function deleteAfrikaansEmailRows(knex) {
  // migration-lint: allow 5 - rollback targets only the unique (name, language_code) keys for af in the fixed template list
  await knex('system_email_templates')
    .where({ language_code: 'af' })
    .whereIn('name', templateNames())
    .del();
}

exports.up = async function up(knex) {
  await upsertEmailCategoriesAndSubtypes(knex);
  const subtypes = await knex('notification_subtypes').select('id', 'name');
  const rows = buildAfrikaansRows(subtypes);
  await upsertAfrikaansEmailRows(knex, rows);
  console.log(`Added/updated ${rows.length} Afrikaans email templates.`);
};

exports.down = async function down(knex) {
  await deleteAfrikaansEmailRows(knex);
};

exports.TEMPLATE_GETTERS = TEMPLATE_GETTERS;
exports.buildAfrikaansTemplateDefs = buildAfrikaansTemplateDefs;
exports.buildAfrikaansRows = buildAfrikaansRows;
exports.templateNames = templateNames;
exports.upsertAfrikaansEmailRows = upsertAfrikaansEmailRows;
exports.deleteAfrikaansEmailRows = deleteAfrikaansEmailRows;

// Citus: category/subtype upserts cannot share a transaction with a parallel
// multi-shard operation from an earlier migration. These upserts are idempotent.
exports.config = { transaction: false };
