import { registerAllSubscribers } from './subscribers';
import logger from '@alga-psa/core/logger';
import { getEventBus } from './index';
import { registerInternalNotificationHook } from '@alga-psa/notifications/actions';
import { triggerPushForNotification } from '../pushNotifications/pushNotificationDispatcher';
import { isEnterpriseEdition } from '../features';
import { startOutlookWeekStartRecovery, stopOutlookWeekStartRecovery } from '../jobs/outlookWeekStartRecovery';

export async function initializeEventBus(): Promise<void> {
  try {
    logger.info('Initializing event bus and subscribers');

    // Register push notification hook for internal notifications
    registerInternalNotificationHook((notification) => {
      triggerPushForNotification(notification).catch((err) =>
        logger.error('[Push] Failed to send push notification', { err, template: notification.template_name }),
      );
    });

    // Register all subscribers
    await registerAllSubscribers();

    // Ensure event bus is initialized so subscriber handlers are registered
    await getEventBus().initialize();
    if (isEnterpriseEdition()) startOutlookWeekStartRecovery();

    logger.info('Event bus initialized successfully');
  } catch (error) {
    logger.error('Failed to initialize event bus:', error);
    throw error;
  }
}

export async function cleanupEventBus(): Promise<void> {
  try {
    logger.info('Shutting down event bus subscribers');
    stopOutlookWeekStartRecovery();
    // Stops the consumer loop and closes its reader; initializeApp owns the signals.
    await getEventBus().close();
    logger.info('Event bus cleanup completed successfully');
  } catch (error) {
    logger.error('Failed to cleanup event bus:', error);
    throw error;
  }
}
