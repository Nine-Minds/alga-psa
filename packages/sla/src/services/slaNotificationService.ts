/**
 * SLA Notification Service
 *
 * Handles sending SLA-related notifications for:
 * - SLA warnings (approaching breach threshold)
 * - SLA breaches (threshold exceeded)
 * - SLA met (response/resolution completed within SLA)
 * - Escalations
 *
 * Notifications can be sent through:
 * - In-app notifications (internal_notifications)
 * - Email notifications
 *
 * Recipients are determined by the notification threshold configuration:
 * - Ticket assignee
 * - Board manager
 * - Escalation manager (from SLA policy)
 */

import { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { SlaNotificationChannel, SlaNotificationType } from '../types';
import { formatRemainingTime } from './businessHoursCalculator';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';
import { getEmailNotificationService } from '@alga-psa/notifications/notifications/email';

/**
 * Notification recipient information
 */
interface NotificationRecipient {
  user_id: string;
  email?: string;
  first_name?: string;
  last_name?: string;
}

/**
 * SLA notification context - data needed to send a notification
 */
export interface SlaNotificationContext {
  tenant: string;
  ticketId: string;
  ticketNumber: string;
  ticketTitle: string;
  clientName?: string;
  priorityName?: string;
  assigneeId?: string | null;
  boardId?: string | null;
  slaPolicyId: string;
  /** Which threshold was hit (e.g., 75, 100) */
  thresholdPercent: number;
  /** Whether this is for response or resolution SLA */
  slaType: 'response' | 'resolution';
  /** Minutes remaining (negative if breached) */
  remainingMinutes: number;
  /** Due date/time */
  dueAt: Date;
}

/**
 * Result of sending notifications
 */
export interface NotificationResult {
  success: boolean;
  recipientCount: number;
  inAppSent: number;
  /** Emails queued; the SMTP send runs after the caller's transaction commits. */
  emailSent: number;
  errors: string[];
}

/**
 * Send SLA warning or breach notifications based on threshold configuration.
 *
 * This is the main entry point for SLA notifications. It:
 * 1. Looks up the notification threshold configuration
 * 2. Determines recipients based on configuration
 * 3. Sends notifications through configured channels
 *
 * @param trx - Database transaction
 * @param context - Notification context with ticket and SLA details
 */
export async function sendSlaNotification(
  trx: Knex.Transaction,
  context: SlaNotificationContext
): Promise<NotificationResult> {
  const result: NotificationResult = {
    success: true,
    recipientCount: 0,
    inAppSent: 0,
    emailSent: 0,
    errors: []
  };

  try {
    const scopedDb = tenantDb(trx, context.tenant);

    // 1. Find the matching notification threshold
    const threshold = await findMatchingThreshold(
      trx,
      context.tenant,
      context.slaPolicyId,
      context.thresholdPercent
    );

    if (!threshold) {
      // No threshold configured for this percentage - skip notification
      return result;
    }

    // 2. Determine notification type
    const notificationType: SlaNotificationType =
      context.thresholdPercent >= 100 ? 'breach' : 'warning';

    // 3. Get recipients based on threshold configuration
    const recipients = await getRecipients(
      trx,
      context.tenant,
      context,
      threshold
    );

    result.recipientCount = recipients.length;

    if (recipients.length === 0) {
      return result;
    }

    // 4. Determine template name based on notification type
    const templateName = notificationType === 'breach'
      ? 'sla-breach'
      : 'sla-warning';

    const emailTemplateName = notificationType === 'breach'
      ? 'sla-breach'
      : 'sla-warning';

    // 5. Look up SLA policy name
    const policy = await scopedDb.table('sla_policies')
      .where({ sla_policy_id: context.slaPolicyId })
      .select('policy_name')
      .first();

    // 6. Prepare template data
    const formattedTime = formatRemainingTime(Math.abs(context.remainingMinutes));
    const templateData = {
      ticketNumber: context.ticketNumber,
      ticketTitle: context.ticketTitle,
      clientName: context.clientName || 'Unknown',
      priorityName: context.priorityName || 'Unknown',
      priority: context.priorityName || 'Unknown',
      policyName: policy?.policy_name || 'Unknown',
      slaType: context.slaType === 'response' ? 'Response' : 'Resolution',
      thresholdPercent: context.thresholdPercent,
      remainingTime: formattedTime,
      timeRemaining: formattedTime,
      timeOverdue: formattedTime,
      dueAt: context.dueAt.toISOString(),
      ticketUrl: `/msp/tickets/${context.ticketId}`
    };

    // 7. Parse channels from threshold
    const channels: SlaNotificationChannel[] = threshold.channels || ['in_app'];

    // 8. Send notifications to each recipient
    for (const recipient of recipients) {
      try {
        // Send in-app notification
        if (channels.includes('in_app')) {
          const inAppResult = await sendInAppNotification(
            trx,
            context.tenant,
            recipient.user_id,
            templateName,
            templateData,
            context.ticketId
          );

          if (inAppResult) {
            result.inAppSent++;
          }
        }

        // Send email notification
        if (channels.includes('email') && recipient.email) {
          const recipientName = [recipient.first_name, recipient.last_name].filter(Boolean).join(' ') || 'there';
          const emailResult = await sendEmailNotification(
            trx,
            context.tenant,
            recipient,
            emailTemplateName,
            { ...templateData, recipientName },
            context.boardId ?? undefined
          );

          if (emailResult) {
            result.emailSent++;
          }
        }
      } catch (recipientError) {
        const errorMsg = recipientError instanceof Error
          ? recipientError.message
          : 'Unknown error';
        result.errors.push(`Failed to notify ${recipient.user_id}: ${errorMsg}`);
      }
    }

    // Log the notification event
    await logNotificationEvent(trx, context.tenant, context.ticketId, {
      type: notificationType,
      threshold_percent: context.thresholdPercent,
      sla_type: context.slaType,
      recipient_count: recipients.length,
      in_app_sent: result.inAppSent,
      email_sent: result.emailSent,
      errors: result.errors
    });

    return result;
  } catch (error) {
    console.error('Error sending SLA notification:', error);
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : 'Unknown error');
    return result;
  }
}

/**
 * Send a notification for SLA response met/not met.
 */
export async function sendSlaResponseMetNotification(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  ticketNumber: string,
  ticketTitle: string,
  met: boolean,
  respondedAt: Date,
  dueAt: Date
): Promise<NotificationResult> {
  const result: NotificationResult = {
    success: true,
    recipientCount: 0,
    inAppSent: 0,
    emailSent: 0,
    errors: []
  };

  try {
    const scopedDb = tenantDb(trx, tenant);

    // Get ticket details for assignee
    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select('assigned_to', 'board_id')
      .first();

    if (!ticket?.assigned_to) {
      return result;
    }

    const templateName = met ? 'sla-response-met' : 'sla-breach';
    const templateData = {
      ticketNumber,
      ticketTitle,
      slaType: 'Response',
      met,
      respondedAt: respondedAt.toISOString(),
      dueAt: dueAt.toISOString(),
      ticketUrl: `/msp/tickets/${ticketId}`
    };

    // Send to assignee
    const inAppResult = await sendInAppNotification(
      trx,
      tenant,
      ticket.assigned_to,
      templateName,
      templateData,
      ticketId
    );

    if (inAppResult) {
      result.inAppSent++;
      result.recipientCount++;
    }

    return result;
  } catch (error) {
    console.error('Error sending SLA response met notification:', error);
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : 'Unknown error');
    return result;
  }
}

/**
 * Send a notification for SLA resolution met/not met.
 */
export async function sendSlaResolutionMetNotification(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  ticketNumber: string,
  ticketTitle: string,
  met: boolean,
  resolvedAt: Date,
  dueAt: Date
): Promise<NotificationResult> {
  const result: NotificationResult = {
    success: true,
    recipientCount: 0,
    inAppSent: 0,
    emailSent: 0,
    errors: []
  };

  try {
    const scopedDb = tenantDb(trx, tenant);

    // Get ticket details for assignee
    const ticket = await scopedDb.table('tickets')
      .where({ ticket_id: ticketId })
      .select('assigned_to', 'board_id')
      .first();

    if (!ticket?.assigned_to) {
      return result;
    }

    const templateName = met ? 'sla-resolution-met' : 'sla-breach';
    const templateData = {
      ticketNumber,
      ticketTitle,
      slaType: 'Resolution',
      met,
      resolvedAt: resolvedAt.toISOString(),
      dueAt: dueAt.toISOString(),
      ticketUrl: `/msp/tickets/${ticketId}`
    };

    // Send to assignee
    const inAppResult = await sendInAppNotification(
      trx,
      tenant,
      ticket.assigned_to,
      templateName,
      templateData,
      ticketId
    );

    if (inAppResult) {
      result.inAppSent++;
      result.recipientCount++;
    }

    return result;
  } catch (error) {
    console.error('Error sending SLA resolution met notification:', error);
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : 'Unknown error');
    return result;
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Find the notification threshold that matches the given percentage.
 */
async function findMatchingThreshold(
  trx: Knex.Transaction,
  tenant: string,
  policyId: string,
  thresholdPercent: number
): Promise<{
  threshold_id: string;
  threshold_percent: number;
  notification_type: SlaNotificationType;
  notify_assignee: boolean;
  notify_board_manager: boolean;
  notify_escalation_manager: boolean;
  channels: SlaNotificationChannel[];
} | null> {
  // Find threshold that matches or is just below the current percentage
  const threshold = await tenantDb(trx, tenant).table('sla_notification_thresholds')
    .where({ sla_policy_id: policyId })
    .where('threshold_percent', '<=', thresholdPercent)
    .orderBy('threshold_percent', 'desc')
    .first();

  if (!threshold) {
    return null;
  }

  return {
    threshold_id: threshold.threshold_id,
    threshold_percent: threshold.threshold_percent,
    notification_type: threshold.notification_type,
    notify_assignee: threshold.notify_assignee,
    notify_board_manager: threshold.notify_board_manager,
    notify_escalation_manager: threshold.notify_escalation_manager,
    channels: threshold.channels || ['in_app']
  };
}

/**
 * Get recipients based on notification threshold configuration.
 */
async function getRecipients(
  trx: Knex.Transaction,
  tenant: string,
  context: SlaNotificationContext,
  threshold: {
    notify_assignee: boolean;
    notify_board_manager: boolean;
    notify_escalation_manager: boolean;
  }
): Promise<NotificationRecipient[]> {
  const scopedDb = tenantDb(trx, tenant);
  const recipients: NotificationRecipient[] = [];
  const seenUserIds = new Set<string>();

  // Get assignee
  if (threshold.notify_assignee && context.assigneeId) {
    const assignee = await scopedDb.table('users')
      .where({ user_id: context.assigneeId })
      .select('user_id', 'email', 'first_name', 'last_name')
      .first();

    if (assignee && !seenUserIds.has(assignee.user_id)) {
      recipients.push(assignee);
      seenUserIds.add(assignee.user_id);
    }
  }

  // Get board manager
  if (threshold.notify_board_manager && context.boardId) {
    const board = await scopedDb.table('boards')
      .where({ board_id: context.boardId })
      .select('manager_user_id')
      .first();

    if (board?.manager_user_id && !seenUserIds.has(board.manager_user_id)) {
      const manager = await scopedDb.table('users')
        .where({ user_id: board.manager_user_id })
        .select('user_id', 'email', 'first_name', 'last_name')
        .first();

      if (manager) {
        recipients.push(manager);
        seenUserIds.add(manager.user_id);
      }
    }
  }

  // Get escalation managers (from escalation_managers table, keyed by board)
  if (threshold.notify_escalation_manager && context.boardId) {
    const escalationManagersQuery = scopedDb.table<any>('escalation_managers as em');
    scopedDb.tenantJoin(escalationManagersQuery, 'users as u', 'em.manager_user_id', 'u.user_id');

    const escalationManagers = await escalationManagersQuery
      .where('em.board_id', context.boardId)
      // A client user saved as manager must not receive ticket details.
      .where('u.user_type', 'internal')
      .select(
        'u.user_id',
        'u.email',
        'u.first_name',
        'u.last_name'
      );

    for (const manager of escalationManagers) {
      if (!seenUserIds.has(manager.user_id)) {
        recipients.push(manager);
        seenUserIds.add(manager.user_id);
      }
    }
  }

  return recipients;
}

/**
 * Send an in-app notification using the internal notification system.
 */
async function sendInAppNotification(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  templateName: string,
  data: Record<string, unknown>,
  ticketId: string
): Promise<boolean> {
  try {
    const notification = await createNotificationFromTemplateInternal(trx, {
      tenant,
      user_id: userId,
      template_name: templateName,
      data,
      type: templateName.includes('breach') ? 'error' : 'warning',
      category: 'sla',
      link: `/msp/tickets/${ticketId}`,
      metadata: {
        ticket_id: ticketId,
        sla_template: templateName
      }
    });

    return notification !== null;
  } catch (error) {
    console.error('Error sending in-app notification:', error);
    return false;
  }
}

/**
 * Queue an email notification to send after the caller's transaction commits.
 * SMTP is network I/O and must never run while the transaction is open (a
 * slow server would trip idle_in_transaction_session_timeout and roll back
 * the in-app notifications). A true return means queued, not delivered.
 */
async function sendEmailNotification(
  trx: Knex.Transaction,
  tenant: string,
  recipient: NotificationRecipient,
  templateName: string,
  data: Record<string, unknown>,
  boardId?: string
): Promise<boolean> {
  try {
    const emailAddress = recipient.email;
    if (!emailAddress) {
      return false;
    }

    const emailService = getEmailNotificationService();

    // Get the SLA notification subtype ID
    const subtype = await tenantDb(trx, tenant)
      .unscoped('notification_subtypes', 'global notification subtype catalog shared across tenants')
      .whereIn('name', [templateName, 'SLA Warning', 'SLA Breach'])
      .first();

    if (!subtype) {
      console.warn(`Email notification subtype not found for ${templateName}`);
      return false;
    }

    registerAfterCommit(
      trx,
      async () => {
        await emailService.sendNotification({
          mailClass: 'ticket',
          boardId,
          tenant,
          userId: recipient.user_id,
          subtypeId: subtype.id,
          emailAddress,
          templateName,
          data: data as Record<string, string | number | boolean>
        });
      },
      `sla-notification-email ${templateName} user=${recipient.user_id}`
    );

    return true;
  } catch (error) {
    console.error('Error queueing email notification:', error);
    return false;
  }
}

/**
 * Log a notification event to the audit log.
 */
async function logNotificationEvent(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  eventData: Record<string, unknown>
): Promise<void> {
  await tenantDb(trx, tenant).table('sla_audit_log').insert({
    tenant,
    ticket_id: ticketId,
    event_type: 'notification_sent',
    event_data: JSON.stringify(eventData)
  });
}

/**
 * Check which thresholds have been crossed for a ticket and send notifications.
 *
 * This is called by the SLA timer job to check if any thresholds have been
 * newly crossed and need notifications.
 *
 * @param trx - Database transaction
 * @param tenant - Tenant ID
 * @param ticketId - Ticket ID
 * @param elapsedPercent - Current elapsed percentage of SLA time
 * @param slaType - Whether this is for response or resolution
 * @param lastNotifiedThreshold - The last threshold percentage that was notified
 */
/**
 * Find which SLA notification thresholds have been crossed since the last check.
 * Returns the crossed thresholds without sending any notifications.
 */
export async function findCrossedThresholds(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  elapsedPercent: number,
  slaType: 'response' | 'resolution',
  lastNotifiedThreshold: number = 0
): Promise<{ thresholds: Array<{ threshold_percent: number }>; highestThreshold: number }> {
  const scopedDb = tenantDb(trx, tenant);
  const thresholdsQuery = scopedDb.table<any>('sla_notification_thresholds as snt');
  scopedDb.tenantJoin(thresholdsQuery, 'tickets as t', 't.sla_policy_id', 'snt.sla_policy_id');

  const thresholds = await thresholdsQuery
    .where('t.ticket_id', ticketId)
    .where('snt.threshold_percent', '>', lastNotifiedThreshold)
    .where('snt.threshold_percent', '<=', elapsedPercent)
    .orderBy('snt.threshold_percent', 'asc')
    .select('snt.*');

  if (thresholds.length === 0) {
    return { thresholds: [], highestThreshold: lastNotifiedThreshold };
  }

  return {
    thresholds,
    highestThreshold: thresholds[thresholds.length - 1].threshold_percent,
  };
}

export async function checkAndSendThresholdNotifications(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  elapsedPercent: number,
  slaType: 'response' | 'resolution',
  lastNotifiedThreshold: number = 0
): Promise<{ notifiedThreshold: number; result: NotificationResult | null }> {
  const scopedDb = tenantDb(trx, tenant);

  // Get all thresholds above the last notified one, up to current elapsed
  const thresholdsQuery = scopedDb.table<any>('sla_notification_thresholds as snt');
  scopedDb.tenantJoin(thresholdsQuery, 'tickets as t', 't.sla_policy_id', 'snt.sla_policy_id');

  const thresholds = await thresholdsQuery
    .where('t.ticket_id', ticketId)
    .where('snt.threshold_percent', '>', lastNotifiedThreshold)
    .where('snt.threshold_percent', '<=', elapsedPercent)
    .orderBy('snt.threshold_percent', 'asc')
    .select('snt.*');

  if (thresholds.length === 0) {
    return { notifiedThreshold: lastNotifiedThreshold, result: null };
  }

  // Get ticket details for notification context
  const ticketQuery = scopedDb.table<any>('tickets as t');
  scopedDb.tenantJoin(ticketQuery, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
  scopedDb.tenantJoin(ticketQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });

  const ticket = await ticketQuery
    .where('t.ticket_id', ticketId)
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.assigned_to',
      't.board_id',
      't.sla_policy_id',
      't.sla_response_due_at',
      't.sla_resolution_due_at',
      'c.client_name as client_name',
      'p.priority_name'
    )
    .first();

  if (!ticket || !ticket.sla_policy_id) {
    return { notifiedThreshold: lastNotifiedThreshold, result: null };
  }

  // Find the highest threshold that needs notification
  const highestThreshold = thresholds[thresholds.length - 1];
  const dueAt = slaType === 'response'
    ? new Date(ticket.sla_response_due_at)
    : new Date(ticket.sla_resolution_due_at);

  const remainingMinutes = Math.floor(
    (dueAt.getTime() - Date.now()) / 60000
  );

  const context: SlaNotificationContext = {
    tenant,
    ticketId: ticket.ticket_id,
    ticketNumber: ticket.ticket_number,
    ticketTitle: ticket.title,
    clientName: ticket.client_name,
    priorityName: ticket.priority_name,
    assigneeId: ticket.assigned_to,
    boardId: ticket.board_id,
    slaPolicyId: ticket.sla_policy_id,
    thresholdPercent: highestThreshold.threshold_percent,
    slaType,
    remainingMinutes,
    dueAt
  };

  const result = await sendSlaNotification(trx, context);

  return {
    notifiedThreshold: highestThreshold.threshold_percent,
    result
  };
}
