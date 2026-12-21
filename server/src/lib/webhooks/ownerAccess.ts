import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';

import { getConnection } from '@/lib/db/db';

import { emitWebhookMetric } from './metrics';
import type { WebhookOwnerKind } from './ownerGuard';
import type { WebhookDeliveryJob } from './WebhookDeliveryQueue';
import type { WebhookRecord } from './webhookModel';

/** What a refusal is about. Only `owner` refusals say the subscription itself is no longer valid. */
export type OwnerAccessScope = 'owner' | 'tenant' | 'record';

const DENIAL_SCOPES = {
  connection_inactive: 'owner',
  user_inactive: 'owner',
  user_type_refused: 'owner',
  principal_tier: 'owner',
  principal_archived: 'owner',
  credentials_refused: 'owner',
  ticket_read_refused: 'owner',
  edition_unavailable: 'tenant',
  events_disabled: 'tenant',
  tenant_suspended: 'tenant',
  tenant_awaiting_acceptance: 'tenant',
  product_unavailable: 'tenant',
  unsupported_event: 'record',
  ticket_missing: 'record',
  board_refused: 'record',
  ticket_refused: 'record',
  comment_refused: 'record',
} as const satisfies Record<string, OwnerAccessScope>;

export type OwnerAccessDenialReason = keyof typeof DENIAL_SCOPES;

export type OwnerAccessDecision =
  | { outcome: 'allow' }
  | { outcome: 'deny'; reason: OwnerAccessDenialReason; scope: OwnerAccessScope }
  | { outcome: 'error'; errorClass: string };

/** Everything the check may see: never the URL, the secret or the request body. */
export interface OwnerAccessRequest {
  tenant: string;
  ownerKind: WebhookOwnerKind;
  ownerUserId: string | null;
  ownerConnectionId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
}

const OWNER_SCOPE_REASONS: string[] = Object.entries(DENIAL_SCOPES)
  .filter(([, scope]) => scope === 'owner')
  .map(([reason]) => reason);
const DENIALS_BEFORE_PAUSE = 3;

export function denyOwnerAccess(reason: OwnerAccessDenialReason): Extract<OwnerAccessDecision, { outcome: 'deny' }> {
  return { outcome: 'deny', reason, scope: DENIAL_SCOPES[reason] };
}

/** Whether the owner of an MCP subscription may still see the record this delivery is about. */
export async function checkOwnerAccess(row: WebhookRecord, job: WebhookDeliveryJob): Promise<OwnerAccessDecision> {
  let decision: OwnerAccessDecision;
  try {
    const { checkMcpEventOwnerAccess } = await import('@product/mcp/entry');
    decision = await checkMcpEventOwnerAccess({
      tenant: job.tenantId,
      ownerKind: row.ownerKind ?? 'tenant',
      ownerUserId: row.ownerUserId ?? null,
      ownerConnectionId: row.ownerConnectionId ?? null,
      eventType: job.eventType,
      payload: job.payload,
    });
  } catch (error) {
    // The class only: a database error message can carry bound values.
    decision = { outcome: 'error', errorClass: error instanceof Error ? error.constructor.name : typeof error };
  }

  logger[decision.outcome === 'error' ? 'error' : 'info']('[WebhookOwnerAccess] Checked subscription owner', {
    ...decision,
    webhookId: job.webhookId,
    tenantId: job.tenantId,
    eventId: job.eventId,
    attempt: job.attempt,
  });
  return decision;
}

/**
 * Pauses a row whose last three deliveries were all refused because of the owner. Refusals about one
 * record do not count: a healthy subscription may meet several records its owner cannot read.
 */
export async function pauseAfterRepeatedOwnerDenials(webhook: WebhookRecord): Promise<boolean> {
  const knex = await getConnection(webhook.tenant);
  const db = tenantDb(knex, webhook.tenant);
  // A resumed row starts a new streak.
  const lastPausedAt = webhook.subscriptionMeta?.access_paused_at;
  const recent: Array<{ status: string; error_message: string | null }> = await db.table('webhook_deliveries')
    .where({ webhook_id: webhook.webhookId, is_test: false })
    .modify((query) => {
      if (lastPausedAt) query.andWhere('attempted_at', '>', new Date(lastPausedAt));
    })
    .orderBy('attempted_at', 'desc')
    .limit(DENIALS_BEFORE_PAUSE)
    .select('status', 'error_message');

  const shouldPause = recent.length === DENIALS_BEFORE_PAUSE && recent.every((delivery) =>
    delivery.status === 'skipped_access' && OWNER_SCOPE_REASONS.includes(delivery.error_message ?? ''));
  if (!shouldPause) return false;

  const pausedAt = new Date();
  const updated = await db.table('webhooks')
    .where({ webhook_id: webhook.webhookId, is_active: true })
    .update({
      is_active: false,
      subscription_meta: knex.raw(`COALESCE(subscription_meta, '{}'::jsonb) || ?::jsonb`, [
        JSON.stringify({ access_paused_at: pausedAt.toISOString() }),
      ]),
      updated_at: pausedAt,
    });
  if (!updated) return false;

  emitWebhookMetric('webhook_access_paused_total', { tenant: webhook.tenant, webhook_id: webhook.webhookId }, 'warn');
  return true;
}
