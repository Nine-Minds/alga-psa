import logger from '@alga-psa/core/logger';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { EventSchemas } from '@alga-psa/event-schemas';

import { getConnection } from '../../db/db';
import { deleteMcpWebhooksForOwner } from '../../webhooks/ownerLifecycle';
import { getEventBus } from '../index';

let isRegistered = false;

/** Deletes a user's MCP event subscriptions once the user is deactivated. */
export async function handleMcpSubscriptionOwnerUpdated(event: unknown): Promise<void> {
  try {
    const { tenantId, userId, changedFields } = EventSchemas.USER_UPDATED.parse(event).payload;
    if (!changedFields?.includes('is_inactive')) return;

    await runWithTenant(tenantId, async () => {
      // The event does not say which way the flag moved.
      const user = await tenantDb(await getConnection(tenantId), tenantId).table('users')
        .where({ user_id: userId })
        .first('is_inactive');
      if (user?.is_inactive) await deleteMcpWebhooksForOwner(tenantId, { ownerUserId: userId });
    });
  } catch (error) {
    logger.error('[McpSubscriptionLifecycleSubscriber] Failed to handle USER_UPDATED', {
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
  }
}

export async function registerMcpSubscriptionLifecycleSubscriber(): Promise<void> {
  if (isRegistered) return;
  await getEventBus().subscribe('USER_UPDATED', handleMcpSubscriptionOwnerUpdated, {
    subscriberId: 'mcpSubscriptionLifecycle',
  });
  isRegistered = true;
  logger.info('[McpSubscriptionLifecycleSubscriber] Registered');
}

export async function unregisterMcpSubscriptionLifecycleSubscriber(): Promise<void> {
  if (!isRegistered) return;
  await getEventBus().unsubscribe('USER_UPDATED', handleMcpSubscriptionOwnerUpdated);
  isRegistered = false;
}
