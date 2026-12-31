import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';

import { getConnection } from '@/lib/db/db';

import type { WebhookOwnerKind } from './ownerGuard';
import { webhookModel } from './webhookModel';

export type McpWebhookOwner =
  | { ownerKind: Exclude<WebhookOwnerKind, 'tenant'>; connectionId: string }
  | { ownerUserId: string };

/** Deletes the owner's MCP subscriptions with their stored secrets; throws when a row cannot be deleted. */
export async function deleteMcpWebhooksForOwnerOrThrow(tenant: string, owner: McpWebhookOwner): Promise<number> {
  const knex = await getConnection(tenant);
  const webhookIds: string[] = await tenantDb(knex, tenant).table('webhooks')
    .whereNot('owner_kind', 'tenant')
    .where('ownerUserId' in owner
      ? { owner_user_id: owner.ownerUserId }
      : { owner_kind: owner.ownerKind, owner_connection_id: owner.connectionId })
    .pluck('webhook_id');

  for (const webhookId of webhookIds) {
    await webhookModel.delete(webhookId, tenant);
  }
  return webhookIds.length;
}

/**
 * Best-effort form for use after the owner's access was already withdrawn: the delivery-time check is
 * the guarantee, so a failure here must not fail the revocation.
 */
export async function deleteMcpWebhooksForOwner(tenant: string, owner: McpWebhookOwner): Promise<number> {
  try {
    const deleted = await deleteMcpWebhooksForOwnerOrThrow(tenant, owner);
    if (deleted > 0) logger.info('[WebhookOwnerLifecycle] Deleted MCP subscriptions', { tenant, ...owner, deleted });
    return deleted;
  } catch (error) {
    logger.error('[WebhookOwnerLifecycle] Failed to delete MCP subscriptions', {
      tenant,
      ...owner,
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
    return 0;
  }
}
