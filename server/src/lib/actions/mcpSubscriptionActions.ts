'use server'

import type { IUserWithRoles } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth/withAuth';
import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import { isTenantOwnedWebhook } from '@/lib/webhooks/ownerGuard';
import { webhookModel, type WebhookRecord } from '@/lib/webhooks/webhookModel';

/** A user's own MCP event subscription, as the MCP settings show it. */
export interface OwnMcpSubscription {
  webhookId: string;
  eventName: string;
  url: string;
  connectionName: string | null;
  expiresAt: string | null;
  isActive: boolean;
}

const notFound = () => actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');

/** Owning the row is the permission here. Anyone else's row looks the same as a missing one. */
async function findOwnSubscription(user: IUserWithRoles, webhookId: string): Promise<WebhookRecord | null> {
  if (user.user_type !== 'internal') return null;
  const webhook = await webhookModel.getById(webhookId, user.tenant);
  return webhook && !isTenantOwnedWebhook(webhook) && webhook.ownerUserId === user.user_id ? webhook : null;
}

export const listOwnMcpSubscriptions = withAuth(async (user): Promise<OwnMcpSubscription[]> => {
  if (user.user_type !== 'internal') return [];
  const rows = await webhookModel.listByTenant(user.tenant, { ownerScope: 'mcp', ownerUserId: user.user_id });
  if (rows.length === 0) return [];

  const { describeMcpSubscriptionOwners } = await import('@product/mcp/entry');
  const owners = await describeMcpSubscriptionOwners(user.tenant, rows);
  return rows.map((row) => ({
    webhookId: row.webhookId,
    eventName: row.subscriptionMeta?.event_name ?? row.eventTypes.join(', '),
    url: row.url,
    connectionName: owners[row.webhookId]?.connectionName ?? null,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    isActive: row.isActive,
  }));
});

/** There is no resume: the pause may be an admin's, and the client can always subscribe again. */
export const pauseOwnMcpSubscription = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<{ paused: true } | ActionMessageError> => {
  const webhook = await findOwnSubscription(user, webhookId);
  if (!webhook) return notFound();
  const updated = await webhookModel.update(webhook.webhookId, user.tenant, { isActive: false });
  return updated ? { paused: true } : notFound();
});

export const deleteOwnMcpSubscription = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<{ deleted: true } | ActionMessageError> => {
  const webhook = await findOwnSubscription(user, webhookId);
  if (!webhook) return notFound();
  const deleted = await webhookModel.delete(webhook.webhookId, user.tenant);
  return deleted ? { deleted: true } : notFound();
});
