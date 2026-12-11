/**
 * Workflow In-App Notification Registry
 *
 * Decouples shared/workflow from @alga-psa/notifications to avoid a circular
 * dependency (@alga-psa/notifications -> @alga-psa/shared) and to keep
 * services/workflow-worker free of forbidden transitive UI/auth imports.
 *
 * - Next.js server startup (server/src/lib/initializeApp.ts) registers an
 *   in-process dispatcher calling broadcastNotification() and
 *   runPostCreationHooks() (realtime + mobile push).
 * - Worker startup (services/workflow-worker/src/index.ts) registers
 *   registerWorkflowInAppNotificationEventPublisher(), which publishes
 *   WORKFLOW_IN_APP_NOTIFICATION_CREATED on the event bus for the server
 *   subscriber to load the committed row and deliver broadcasts/pushes.
 */

export type WorkflowInAppNotificationType = 'info' | 'success' | 'warning' | 'error';
export type WorkflowInAppNotificationPriority = 'high' | 'normal' | 'low';
export type WorkflowInAppNotificationDeliveryStatus = 'pending' | 'delivered' | 'failed';

export interface WorkflowInAppNotificationRecord {
  internal_notification_id: string;
  tenant: string;
  user_id: string;
  template_name: string;
  language_code: string;
  title: string;
  message: string;
  type: WorkflowInAppNotificationType;
  priority: WorkflowInAppNotificationPriority;
  category: string | null;
  link: string | null;
  metadata: Record<string, any> | null;
  is_read: boolean;
  read_at: string | null;
  deleted_at: string | null;
  delivery_status: WorkflowInAppNotificationDeliveryStatus;
  delivery_attempts: number;
  last_delivery_attempt: string | null;
  delivery_error: string | null;
  created_at: string;
  updated_at: string;
}

export type WorkflowInAppNotificationDispatcher = (
  notification: WorkflowInAppNotificationRecord,
) => Promise<void> | void;

declare global {
  // eslint-disable-next-line no-var
  var __algaWorkflowInAppNotificationDispatcher: WorkflowInAppNotificationDispatcher | undefined;
}

/**
 * Register the post-commit dispatcher for workflow in-app notifications.
 */
export function registerWorkflowInAppNotificationDispatcher(
  dispatcher: WorkflowInAppNotificationDispatcher,
): void {
  globalThis.__algaWorkflowInAppNotificationDispatcher = dispatcher;
}

/**
 * Get the registered post-commit dispatcher, or undefined when none is wired.
 */
export function getWorkflowInAppNotificationDispatcher(): WorkflowInAppNotificationDispatcher | undefined {
  return globalThis.__algaWorkflowInAppNotificationDispatcher;
}

/**
 * Reset the registered dispatcher (for testing).
 */
export function resetWorkflowInAppNotificationDispatcher(): void {
  globalThis.__algaWorkflowInAppNotificationDispatcher = undefined;
}

/**
 * Event-bus handoff for worker runtimes (services/workflow-worker) that cannot
 * import @alga-psa/notifications directly. The import is lazy so importing this
 * registry never couples module initialization to the event bus.
 */
export async function publishWorkflowInAppNotificationCreatedEvent(
  notification: Pick<WorkflowInAppNotificationRecord, 'internal_notification_id' | 'tenant'>,
): Promise<void> {
  const { publishEvent } = await import('@alga-psa/event-bus/publishers');
  await publishEvent({
    eventType: 'WORKFLOW_IN_APP_NOTIFICATION_CREATED',
    payload: {
      tenantId: notification.tenant,
      occurredAt: new Date().toISOString(),
      actorType: 'SYSTEM',
      notificationId: notification.internal_notification_id,
    },
  });
}

/**
 * Register the worker-side event-bus handoff dispatcher.
 */
export function registerWorkflowInAppNotificationEventPublisher(): void {
  registerWorkflowInAppNotificationDispatcher((notification) =>
    publishWorkflowInAppNotificationCreatedEvent(notification),
  );
}
