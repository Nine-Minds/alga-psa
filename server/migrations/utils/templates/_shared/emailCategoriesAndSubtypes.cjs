/**
 * Source of truth for email notification categories and subtypes.
 *
 * Used by migrations and seeds to ensure categories and subtypes exist
 * before inserting email templates.
 */

const CATEGORIES = [
  { name: 'Tickets', description: 'Notifications related to support tickets', is_enabled: true, is_default_enabled: true },
  { name: 'Invoices', description: 'Notifications related to billing and invoices', is_enabled: true, is_default_enabled: true },
  { name: 'Quotes', description: 'Notifications related to quotes sent to clients', is_enabled: true, is_default_enabled: true },
  { name: 'Projects', description: 'Notifications related to project updates', is_enabled: true, is_default_enabled: true },
  { name: 'Time Entries', description: 'Notifications related to time tracking and approvals', is_enabled: true, is_default_enabled: true },
  { name: 'Surveys', description: 'Customer satisfaction surveys and feedback loops', is_enabled: true, is_default_enabled: true },
  { name: 'User Account', description: 'Authentication and account-related notifications (password reset, email verification, etc.)', is_enabled: true, is_default_enabled: true },
  { name: 'Authentication', description: 'Authentication and security notifications', is_enabled: true, is_default_enabled: true },
  { name: 'Appointments', description: 'Appointment request and scheduling notifications', is_enabled: true, is_default_enabled: true },
  { name: 'SLA', description: 'SLA-related email notifications', is_enabled: true, is_default_enabled: true },
  { name: 'Assets', description: 'Receipts, acceptance requests and reminders for asset checkouts', is_enabled: true, is_default_enabled: true },
  { name: 'Prepaid Alerts', description: 'Low-balance alerts for prepaid credit and bucket hours', is_enabled: true, is_default_enabled: true },
  { name: 'System', description: 'System and administrative notifications, including @-mentions', is_enabled: true, is_default_enabled: true },
];

const SUBTYPES = [
  // Tickets
  { category: 'Tickets', name: 'Ticket Created', description: 'When a new ticket is created' },
  { category: 'Tickets', name: 'Ticket Updated', description: 'When a ticket is modified' },
  { category: 'Tickets', name: 'Ticket Closed', description: 'When a ticket is closed' },
  { category: 'Tickets', name: 'Ticket Assigned', description: 'When a ticket is assigned to a user' },
  { category: 'Tickets', name: 'Ticket Comment Added', description: 'When a comment is added to a ticket' },
  { category: 'Tickets', name: 'Ticket Team Assigned', description: 'When a team is assigned to a ticket' },
  { category: 'Tickets', name: 'Board Ticket Created', description: 'When a ticket is created on a board you have a notification rule for' },
  { category: 'Tickets', name: 'Board Ticket Status Entered', description: 'When a ticket enters a status you have a board notification rule for' },
  { category: 'Tickets', name: 'Board Client Reply Unassigned', description: 'When a client replies on an unassigned ticket on a board you have a notification rule for' },
  { category: 'Tickets', name: 'Board Ticket Customer Reply', description: 'When a customer replies on a ticket on a board you have a notification rule for' },
  { category: 'Tickets', name: 'Board Ticket Unassigned Escalation', description: 'When an unassigned ticket triggers an escalation reminder on a board you have a notification rule for' },
  { category: 'Tickets', name: 'Ticket Agent Assigned Client', description: 'When an individual agent is assigned to an existing ticket (client-facing)' },
  { category: 'Tickets', name: 'Ticket Created Client', description: 'When a new ticket is created (client-facing)' },
  { category: 'Tickets', name: 'Ticket Updated Client', description: 'When a ticket is modified (client-facing)' },
  { category: 'Tickets', name: 'Ticket Comment Added Client', description: 'When a comment is added to a ticket (client-facing)' },
  { category: 'Tickets', name: 'Ticket Closed Client', description: 'When a ticket is closed (client-facing)' },
  { category: 'Tickets', name: 'Ticket Auto-Close Warning', description: 'When a ticket is about to be closed automatically due to inactivity' },
  { category: 'Tickets', name: 'co-managed-routing', description: 'Escalation received, returned, or assignment of a shared (co-managed) ticket' },
  // Surveys
  { category: 'Surveys', name: 'survey-project-closed', description: 'When a customer satisfaction survey invitation is sent after a project is completed' },
  { category: 'Surveys', name: 'survey-ticket-closed', description: 'When a customer satisfaction survey invitation is sent after a ticket is closed' },
  // Invoices
  { category: 'Invoices', name: 'Invoice Generated', description: 'When a new invoice is generated' },
  { category: 'Invoices', name: 'Invoice Email', description: 'Email sent to client with invoice attached' },
  { category: 'Invoices', name: 'Payment Received', description: 'When a payment is received' },
  { category: 'Invoices', name: 'Payment Overdue', description: 'When an invoice payment is overdue' },
  { category: 'Invoices', name: 'Credit Expiring', description: 'When credits are about to expire' },
  { category: 'Invoices', name: 'Refund and Credit Updates', description: 'When a refund or refund credit changes for a client' },
  // Quotes
  { category: 'Quotes', name: 'Quote Email', description: 'Email sent to client with the quote attached' },
  { category: 'Quotes', name: 'Quote Reminder', description: 'Reminder email sent before a quote expires' },
  { category: 'Quotes', name: 'Quote Accepted', description: 'Email to MSP staff when a client accepts a sent quote' },
  { category: 'Quotes', name: 'Quote Rejected', description: 'Email to MSP staff when a client rejects a sent quote' },
  // Projects
  { category: 'Projects', name: 'Project Created', description: 'When a new project is created' },
  { category: 'Projects', name: 'Project Updated', description: 'When a project is modified' },
  { category: 'Projects', name: 'Project Closed', description: 'When a project is closed' },
  { category: 'Projects', name: 'Project Assigned', description: 'When a project is assigned to a user' },
  { category: 'Projects', name: 'Project Task Assigned', description: 'When a project task is assigned to a user' },
  { category: 'Projects', name: 'Task Updated', description: 'When a project task is updated' },
  { category: 'Projects', name: 'Task Comment Added', description: 'When a comment is added to a project task' },
  { category: 'Projects', name: 'Milestone Completed', description: 'When a project milestone is completed' },
  { category: 'Projects', name: 'Project Milestone Ready', description: 'When a project billing schedule entry becomes ready for review' },
  { category: 'Projects', name: 'Project Budget Threshold Reached', description: 'When project billing crosses a configured budget threshold' },
  { category: 'Projects', name: 'Project Budget Exceeded', description: 'When billable project work first exceeds a hard budget cap' },
  { category: 'Projects', name: 'Project Status Update', description: 'Status update sent to the client contact for a project' },
  // Time Entries
  { category: 'Time Entries', name: 'Time Entry Submitted', description: 'When time entries are submitted for approval' },
  { category: 'Time Entries', name: 'Time Entry Approved', description: 'When time entries are approved' },
  { category: 'Time Entries', name: 'Time Entry Rejected', description: 'When time entries are rejected' },
  // Authentication
  { category: 'Authentication', name: 'email-verification', description: 'Email verification instructions for new users' },
  { category: 'Authentication', name: 'password-reset', description: 'Password reset instructions for users' },
  { category: 'Authentication', name: 'portal-invitation', description: 'Invitation email for customer portal access' },
  { category: 'Authentication', name: 'team-invitation', description: 'Invitation email for internal MSP team member access' },
  { category: 'Authentication', name: 'tenant-recovery', description: 'Tenant/organization account recovery and login links' },
  { category: 'Authentication', name: 'msp-tenant-recovery', description: 'Per-organization sign-in links for MSP users whose email is used in more than one organization' },
  { category: 'Authentication', name: 'no-account-found', description: 'Notification when no account is found for email address' },
  // Appointments
  { category: 'Appointments', name: 'appointment-request-received', description: 'Confirmation that appointment request was received' },
  { category: 'Appointments', name: 'appointment-request-approved', description: 'Notification that appointment request was approved' },
  { category: 'Appointments', name: 'appointment-request-declined', description: 'Notification that appointment request was declined' },
  { category: 'Appointments', name: 'new-appointment-request', description: 'New appointment request notification for MSP staff' },
  { category: 'Appointments', name: 'appointment-assigned-technician', description: 'Notification to technician when assigned to an approved appointment' },
  // SLA
  { category: 'SLA', name: 'SLA Warning', description: 'SLA threshold warning email (approaching breach)' },
  { category: 'SLA', name: 'SLA Breach', description: 'SLA breach notification email' },
  { category: 'SLA', name: 'SLA Escalation', description: 'Ticket escalation due to SLA' },
  // Assets
  { category: 'Assets', name: 'Checkout Receipt', description: 'Receipt emailed to the holder when an asset is checked out' },
  { category: 'Assets', name: 'Check-in Receipt', description: 'Receipt emailed to the holder when an asset is checked in' },
  { category: 'Assets', name: 'Acceptance Request', description: 'Request for the holder to accept a checked-out asset' },
  { category: 'Assets', name: 'Check-in Reminder', description: 'Reminder that a checked-out asset is due back soon' },
  { category: 'Assets', name: 'Checkout Overdue', description: 'Notice that a checked-out asset is overdue' },
  // Prepaid Alerts
  { category: 'Prepaid Alerts', name: 'prepaid-credit-low-balance', description: 'When a client prepaid credit balance drops below its configured floor' },
  { category: 'Prepaid Alerts', name: 'prepaid-bucket-threshold-reached', description: 'When a client prepaid hour bucket reaches its configured consumption threshold' },
  { category: 'Prepaid Alerts', name: 'prepaid-replenishment-created', description: 'When an automatic prepaid replenishment invoice is created or issued' },
  // System
  { category: 'System', name: 'user-mentioned', description: 'When you are mentioned with @ in a task comment, ticket comment, or document' },
];

/**
 * Upsert all email notification categories and subtypes.
 *
 * @param {import('knex').Knex} knex
 * @returns {Promise<void>}
 */
async function upsertEmailCategoriesAndSubtypes(knex) {
  // Upsert categories
  for (const category of CATEGORIES) {
    await knex('notification_categories')
      .insert(category)
      .onConflict('name')
      .merge({
        description: knex.raw('excluded.description'),
        is_enabled: knex.raw('excluded.is_enabled'),
        is_default_enabled: knex.raw('excluded.is_default_enabled'),
      });
  }

  // Get all categories for FK lookup
  const allCategories = await knex('notification_categories').select('id', 'name');
  const categoryMap = allCategories.reduce((acc, cat) => {
    acc[cat.name] = cat.id;
    return acc;
  }, {});

  // Upsert subtypes
  for (const subtype of SUBTYPES) {
    const categoryId = categoryMap[subtype.category];
    if (!categoryId) {
      console.warn(`[upsertEmailCategoriesAndSubtypes] Category '${subtype.category}' not found, skipping subtype '${subtype.name}'`);
      continue;
    }

    await knex('notification_subtypes')
      .insert({
        category_id: categoryId,
        name: subtype.name,
        description: subtype.description,
        is_enabled: true,
        is_default_enabled: true,
      })
      .onConflict(['category_id', 'name'])
      .merge({
        description: knex.raw('excluded.description'),
        is_enabled: knex.raw('excluded.is_enabled'),
        is_default_enabled: knex.raw('excluded.is_default_enabled'),
      });
  }
}

module.exports = { CATEGORIES, SUBTYPES, upsertEmailCategoriesAndSubtypes };
