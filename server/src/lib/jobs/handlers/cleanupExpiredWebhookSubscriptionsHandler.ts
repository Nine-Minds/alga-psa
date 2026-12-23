import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import type { TenantSelector } from '@alga-psa/jobs/fanout';

import { getConnection } from 'server/src/lib/db/db';
import { webhookModel } from 'server/src/lib/webhooks/webhookModel';

export const tenantsWithWebhookSubscriptions: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>('webhooks', 'maintenance fanout narrows subscription cleanup to tenants holding a subscription row')
  .where((query) => query.whereNotNull('expires_at').orWhereNot('owner_kind', 'tenant'))
  .distinct('tenant');

/** Deletes expired subscriptions, and MCP subscriptions whose owner is inactive or gone, with their secrets. */
export async function cleanupExpiredWebhookSubscriptionsHandler({ tenantId }: { tenantId: string }): Promise<{
  expired: number;
  orphaned: number;
}> {
  const knex = await getConnection(tenantId);
  const db = tenantDb(knex, tenantId);

  const expired: string[] = await db.table('webhooks')
    .where('expires_at', '<=', new Date())
    .pluck('webhook_id');

  const orphanQuery = db.table('webhooks as w');
  db.tenantJoin(orphanQuery, 'users as u', 'w.owner_user_id', 'u.user_id', { type: 'left' });
  const ownerGone: string[] = await orphanQuery
    .whereNot('w.owner_kind', 'tenant')
    .where((query) => query.whereNull('u.user_id').orWhere('u.is_inactive', true))
    .pluck('w.webhook_id');
  const orphaned = ownerGone.filter((webhookId) => !expired.includes(webhookId));

  for (const webhookId of [...expired, ...orphaned]) {
    await webhookModel.delete(webhookId, tenantId);
  }

  const result = { expired: expired.length, orphaned: orphaned.length };
  if (result.expired + result.orphaned > 0) {
    logger.info('[WebhookSubscriptionCleanup] Deleted subscriptions', { tenantId, ...result });
  }
  return result;
}
