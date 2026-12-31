/**
 * Workflow In-App Notification Subscriber
 *
 * Handles WORKFLOW_IN_APP_NOTIFICATION_CREATED events published by
 * worker-side runtimes (services/workflow-worker) after
 * `notifications.send_in_app` commits an `internal_notifications` row.
 * Worker runtimes cannot import `@alga-psa/notifications` (transitive
 * auth/UI deps), so the server loads the committed row and runs realtime
 * broadcast + post-creation push hooks here.
 */

import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { EventSchemas } from '@alga-psa/event-schemas';
import {
  broadcastNotification,
  runPostCreationHooks,
  type InternalNotification,
} from '@alga-psa/notifications';
import { getConnection } from '../../db/db';
import { getEventBus } from '../index';

let isRegistered = false;

export async function registerWorkflowInAppNotificationSubscriber(): Promise<void> {
  if (isRegistered) {
    return;
  }

  await getEventBus().subscribe(
    'WORKFLOW_IN_APP_NOTIFICATION_CREATED',
    handleWorkflowInAppNotificationCreated,
  );

  isRegistered = true;
  logger.info('[WorkflowInAppNotificationSubscriber] Registered');
}

export async function unregisterWorkflowInAppNotificationSubscriber(): Promise<void> {
  if (!isRegistered) {
    return;
  }

  await getEventBus().unsubscribe(
    'WORKFLOW_IN_APP_NOTIFICATION_CREATED',
    handleWorkflowInAppNotificationCreated,
  );

  isRegistered = false;
  logger.info('[WorkflowInAppNotificationSubscriber] Unregistered');
}

export async function handleWorkflowInAppNotificationCreated(event: unknown): Promise<void> {
  const validated = EventSchemas.WORKFLOW_IN_APP_NOTIFICATION_CREATED.parse(event);
  const { tenantId, notificationId } = validated.payload;

  // Best-effort by contract: the notification row is already committed, so
  // delivery failures are logged and never rethrown to wedge the consumer.
  try {
    const knex = await getConnection(tenantId);
    const notification = await tenantDb(knex, tenantId)
      .table<InternalNotification>('internal_notifications')
      .where({ internal_notification_id: notificationId })
      .whereNull('deleted_at')
      .first();

    if (!notification) {
      logger.warn('[WorkflowInAppNotificationSubscriber] Notification row not found; skipping delivery', {
        tenantId,
        notificationId,
      });
      return;
    }

    await broadcastNotification(notification).catch((err) => {
      logger.error('[WorkflowInAppNotificationSubscriber] Failed to broadcast notification', {
        tenantId,
        notificationId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    runPostCreationHooks(notification);
  } catch (error) {
    logger.error('[WorkflowInAppNotificationSubscriber] Failed to deliver workflow notification', {
      tenantId,
      notificationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
