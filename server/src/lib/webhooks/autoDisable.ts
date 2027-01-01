import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getSystemEmailService } from '@alga-psa/email';

import { getConnection } from '@/lib/db/db';

import { WebhookRecord } from './webhookModel';
import { emitWebhookMetric } from './metrics';
import { isTenantOwnedWebhook } from './ownerGuard';

const AUTO_DISABLE_WINDOW_MS = 24 * 60 * 60 * 1000;
// `rejected`: the receiver answered 410 for one MCP delivery. `skipped_access`: the owner may not see the record.
// `wait_expired`: never sent, it only waited too long.
const NON_FAILURE_DELIVERY_STATUSES = ['delivered', 'rejected', 'skipped_access', 'wait_expired'];

export async function maybeAutoDisable(webhook: WebhookRecord): Promise<void> {
  if (!webhook.isActive || webhook.autoDisabledAt) {
    return;
  }

  const resumedAt = webhook.subscriptionMeta?.failures_counted_from;
  const countFrom = Math.max(
    webhook.lastSuccessAt ? new Date(webhook.lastSuccessAt).getTime() : 0,
    resumedAt ? new Date(resumedAt).getTime() : 0,
  );

  const knex = await getConnection(webhook.tenant);
  const db = tenantDb(knex, webhook.tenant);
  const firstFailure = await db.table('webhook_deliveries')
    .where({
      webhook_id: webhook.webhookId,
    })
    .modify((query) => {
      if (countFrom) {
        query.andWhere('attempted_at', '>', new Date(countFrom));
      }
    })
    .whereNotIn('status', NON_FAILURE_DELIVERY_STATUSES)
    .orderBy('attempted_at', 'asc')
    .select('attempted_at')
    .first<{ attempted_at: Date | string | null }>();

  if (!firstFailure?.attempted_at) {
    return;
  }

  const firstFailureAt = new Date(firstFailure.attempted_at);
  if (Number.isNaN(firstFailureAt.getTime())) {
    return;
  }

  if (Date.now() - firstFailureAt.getTime() < AUTO_DISABLE_WINDOW_MS) {
    return;
  }

  const autoDisabledAt = new Date();
  const [updated] = await db.table('webhooks')
    .where({
      webhook_id: webhook.webhookId,
      is_active: true,
    })
    .update({
      is_active: false,
      auto_disabled_at: autoDisabledAt,
      updated_at: knex.fn.now(),
    })
    .returning([
      'webhook_id',
      'tenant',
      'name',
      'created_by_user_id',
      'owner_kind',
    ]);

  if (!updated) {
    return;
  }

  emitWebhookMetric('webhook_auto_disabled_total', {
    tenant: updated.tenant,
    webhook_id: updated.webhook_id,
  }, 'warn');

  // MCP clients renew or resubscribe themselves; there is nothing for the user to reactivate.
  if (!isTenantOwnedWebhook({ ownerKind: updated.owner_kind })) {
    return;
  }

  await notifyWebhookOwner({
    webhookId: updated.webhook_id,
    tenantId: updated.tenant,
    webhookName: updated.name,
    userId: updated.created_by_user_id,
    autoDisabledAt,
  });
}

async function notifyWebhookOwner(input: {
  webhookId: string;
  tenantId: string;
  webhookName: string;
  userId: string;
  autoDisabledAt: Date;
}): Promise<void> {
  const knex = await getConnection(input.tenantId);
  const user = await tenantDb(knex, input.tenantId).table('users')
    .select('user_id', 'email', 'first_name', 'last_name')
    .where({
      user_id: input.userId,
    })
    .first<{
      user_id: string;
      email: string | null;
      first_name: string | null;
      last_name: string | null;
    }>();

  if (!user?.email) {
    logger.warn('[WebhookAutoDisable] Skipping owner notification, user email missing', {
      tenantId: input.tenantId,
      webhookId: input.webhookId,
      userId: input.userId,
    });
    return;
  }

  const ownerName = `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || 'there';
  const subject = `Webhook "${input.webhookName}" was disabled after repeated delivery failures`;
  const text = [
    `Hi ${ownerName},`,
    '',
    `The webhook "${input.webhookName}" (${input.webhookId}) was automatically disabled after 24 hours of continuous delivery failures.`,
    `Disabled at: ${input.autoDisabledAt.toISOString()}`,
    '',
    'Review the endpoint configuration and reactivate the webhook once the target is healthy again.',
  ].join('\n');
  const html = [
    `<p>Hi ${escapeHtml(ownerName)},</p>`,
    `<p>The webhook <strong>${escapeHtml(input.webhookName)}</strong> (${escapeHtml(input.webhookId)}) was automatically disabled after 24 hours of continuous delivery failures.</p>`,
    `<p>Disabled at: <code>${escapeHtml(input.autoDisabledAt.toISOString())}</code></p>`,
    '<p>Review the endpoint configuration and reactivate the webhook once the target is healthy again.</p>',
  ].join('');

  try {
    const emailService = await getSystemEmailService();
    await emailService.sendEmail({
      to: user.email,
      subject,
      text,
      html,
      tenantId: input.tenantId,
      userId: user.user_id,
    });
  } catch (error) {
    logger.error('[WebhookAutoDisable] Failed to notify webhook owner', {
      tenantId: input.tenantId,
      webhookId: input.webhookId,
      userId: input.userId,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
