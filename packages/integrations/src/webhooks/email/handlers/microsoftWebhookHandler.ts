import { isEmailInboundProductCode } from '../productAccess';
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { IngressBodyTooLarge, limitPublicIngress, readBoundedBody } from '@alga-psa/core/rateLimit';
import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { enqueueUnifiedInboundEmailQueueJob } from '@alga-psa/shared/services/email/unifiedInboundEmailQueue';
import { persistIngressPointer } from '@alga-psa/shared/services/email/inboundEmailProducer';

const PROVIDER_TENANT_DISCOVERY = 'tenant-discovery';
const WEBHOOK_RATE_LIMIT_NAMESPACE = 'email-webhook-inbound';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_NOTIFICATIONS = 100;

function safeEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

async function enforceWebhookRateLimit(request: NextRequest): Promise<NextResponse | null> {
  const retryAfterSeconds = await limitPublicIngress(request, WEBHOOK_RATE_LIMIT_NAMESPACE);
  if (retryAfterSeconds === null) return null;
  return NextResponse.json(
    { error: 'Too many webhook requests' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
  );
}

interface MicrosoftNotification {
  changeType: string;
  clientState: string;
  resource: string;
  resourceData: {
    '@odata.type': string;
    '@odata.id': string;
    id: string;
    subject?: string;
  };
  subscriptionExpirationDateTime: string;
  subscriptionId: string;
  tenantId: string;
}

interface MicrosoftWebhookPayload {
  value: MicrosoftNotification[];
}

function isMicrosoftNotification(value: unknown): value is MicrosoftNotification {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<MicrosoftNotification>;
  return typeof item.subscriptionId === 'string' && item.subscriptionId.length > 0 &&
    typeof item.clientState === 'string' && item.clientState.length > 0 &&
    typeof item.resource === 'string' && typeof item.changeType === 'string' &&
    (item.resourceData == null || (typeof item.resourceData === 'object' &&
      !Array.isArray(item.resourceData) &&
      (item.resourceData.id == null || typeof item.resourceData.id === 'string')));
}

async function assertTenantEmailProductAccess(trx: any, tenantId: string): Promise<void> {
  const tenant = await tenantDb(trx, tenantId).table('tenants').first('product_code');
  if (!isEmailInboundProductCode(tenant?.product_code)) {
    throw new Error(`Product access denied for tenant ${tenantId}`);
  }
}

// Handle GET for Microsoft validation handshake
export async function handleMicrosoftWebhookGet(request: NextRequest) {
  try {
    const rateLimited = await enforceWebhookRateLimit(request);
    if (rateLimited) return rateLimited;
    const url = request.nextUrl;
    const validationToken = url.searchParams.get('validationtoken') || url.searchParams.get('validationToken');
    if (validationToken) {
      console.log('Microsoft webhook validation (GET) received');
      return new NextResponse(validationToken, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' }
      });
    }
    // If no token, just acknowledge
    return new NextResponse('OK', { status: 200 });
  } catch (error) {
    console.error('Microsoft webhook GET handler error:', error);
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}

export async function handleMicrosoftWebhookPost(request: NextRequest) {
  try {
    const rateLimited = await enforceWebhookRateLimit(request);
    if (rateLimited) return rateLimited;
    // Handle subscription validation
    // Microsoft may send validation either via querystring (GET) or header on POST in some flows/tests
    const url = request.nextUrl;
    const validationToken =
      request.headers.get('validationtoken') ||
      request.headers.get('ValidationToken') ||
      url.searchParams.get('validationtoken') ||
      url.searchParams.get('validationToken');
    if (validationToken) {
      console.log('Microsoft webhook validation (POST) received (header/query)');
      return new NextResponse(validationToken, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain'
        }
      });
    }

    let payload: MicrosoftWebhookPayload;
    try {
      payload = JSON.parse((await readBoundedBody(request, MAX_BODY_BYTES)).toString('utf8'));
    } catch (error) {
      const tooLarge = error instanceof IngressBodyTooLarge;
      return NextResponse.json(
        { error: tooLarge ? 'Payload too large' : 'Invalid notification payload' },
        { status: tooLarge ? 413 : 400 },
      );
    }
    if (!Array.isArray(payload?.value) || payload.value.length > MAX_NOTIFICATIONS ||
        !payload.value.every(isMicrosoftNotification)) {
      return NextResponse.json({ error: 'Invalid notification batch' }, { status: 400 });
    }
    console.log('✅ Microsoft webhook notification received:', {
      notificationCount: payload.value?.length || 0,
      timestamp: new Date().toISOString(),
      firstNotification: payload.value?.[0] ? {
        subscriptionId: payload.value[0].subscriptionId,
        changeType: payload.value[0].changeType,
        resourceType: payload.value[0].resourceData?.['@odata.type'],
      } : null,
    });

    if (!payload.value || payload.value.length === 0) {
      return NextResponse.json({ success: true, message: 'No notifications to process' });
    }

    const knex = await getAdminConnection();
    const processedNotifications: string[] = [];
    let unifiedQueuedCount = 0;
    let gatedNotificationCount = 0;
    const enqueueFailures: Array<{
      subscriptionId: string;
      messageId: string;
      providerId: string;
      tenantId: string;
      reason: string;
    }> = [];

    // Process each notification
    for (const notification of payload.value) {
      try {
        // Validate client state
        const providerId = notification.subscriptionId;
        console.log(`🔍 Processing notification for subscription: ${providerId}`);

        let securityRejection: 'missing_stored_client_state' | 'missing_client_state' | 'invalid_client_state' | null = null;
        await withTransaction(knex, async (trx) => {
          // Look up provider by subscription ID via microsoft vendor config (consistent with Google design)
          const discoveryDb = tenantDb(trx, PROVIDER_TENANT_DISCOVERY);
          const providerQuery = discoveryDb.unscoped(
            'microsoft_email_provider_config as mc',
            'tenant discovery from Microsoft email webhook subscription'
          );
          discoveryDb.tenantJoin(providerQuery, 'email_providers as ep', 'mc.email_provider_id', 'ep.id', {
            rootTenantColumn: 'mc.tenant',
          });

          const row: any = await providerQuery
            .where('mc.webhook_subscription_id', providerId)
            .andWhere('ep.provider_type', 'microsoft')
            .andWhere('ep.is_active', true)
            .whereNull('ep.inbound_paused_at')
            // Serialize accepted-delivery stamping with the silence detector's
            // conditional counter/mode updates. Without this lock, a handler
            // could validate the old subscription, pause, and reset the counter
            // only after reconciliation had already culled it.
            .forUpdate('mc')
            .first(
              'ep.*',
              trx.raw('mc.client_id as mc_client_id'),
              trx.raw('mc.client_secret as mc_client_secret'),
              trx.raw('mc.tenant_id as mc_tenant_id'),
              trx.raw('mc.access_token as mc_access_token'),
              trx.raw('mc.refresh_token as mc_refresh_token'),
              trx.raw('mc.token_expires_at as mc_token_expires_at'),
              trx.raw('mc.webhook_subscription_id as mc_webhook_subscription_id'),
              trx.raw('mc.webhook_expires_at as mc_webhook_expires_at'),
              trx.raw('mc.webhook_verification_token as mc_webhook_verification_token'),
              trx.raw('mc.folder_filters as mc_folder_filters')
            );

        if (!row) {
          gatedNotificationCount += 1;
          // Distinguish a deliberately gated provider (paused/inactive) from a
          // subscription we have no record of — the latter stays a warning so
          // leaked or rogue subscriptions remain visible in production logs.
          const ungatedProbe = discoveryDb.unscoped(
            'microsoft_email_provider_config as mc',
            'tenant discovery from Microsoft email webhook subscription'
          );
          discoveryDb.tenantJoin(ungatedProbe, 'email_providers as ep', 'mc.email_provider_id', 'ep.id', {
            rootTenantColumn: 'mc.tenant',
          });
          const gatedProvider = await ungatedProbe
            .where('mc.webhook_subscription_id', providerId)
            .andWhere('ep.provider_type', 'microsoft')
            .first('ep.id');
          if (gatedProvider) {
            console.debug('[MicrosoftWebhook] Acknowledging notification for a gated provider', {
              subscriptionId: providerId,
              event: 'microsoft_email_provider_gated',
            });
          } else {
            console.warn('[MicrosoftWebhook] Ignoring notification for unknown subscription', {
              subscriptionId: providerId,
              event: 'microsoft_email_unknown_subscription',
            });
          }
          return;
        }

        console.log(`✅ Found provider for subscription ${providerId}:`, {
          providerId: row.id,
          mailbox: row.mailbox,
          tenant: row.tenant,
        });
          await assertTenantEmailProductAccess(trx, row.tenant);

          // Graph does not sign notifications; clientState is the origin check.
          const storedToken = (row as any).mc_webhook_verification_token as string | undefined;
          if (!storedToken) {
            securityRejection = 'missing_stored_client_state';
          } else if (!notification.clientState) {
            securityRejection = 'missing_client_state';
          } else if (!safeEquals(notification.clientState, storedToken)) {
            securityRejection = 'invalid_client_state';
          }
          if (securityRejection) {
            console.warn('[MicrosoftWebhook] Rejected notification clientState validation', {
              event: 'microsoft_email_webhook_client_state_rejected',
              reason: securityRejection,
              providerId: row.id,
              tenantId: row.tenant,
              subscriptionId: notification.subscriptionId,
            });
            return;
          }

          const acceptedAt = new Date().toISOString();
          const providerDb = tenantDb(trx, row.tenant);
          await providerDb.table('microsoft_email_provider_config')
            .where({ email_provider_id: row.id })
            .update({
              last_webhook_delivery_at: acceptedAt,
              webhook_silent_runs: 0,
              updated_at: acceptedAt,
            });
          await providerDb.table('email_provider_health')
            .where({ provider_id: row.id })
            .update({
              last_notification_received_at: acceptedAt,
              updated_at: acceptedAt,
            });

          // Extract message ID from resource
          const messageId = notification.resourceData?.id || extractMessageId(notification.resource);
          if (!messageId) {
            console.error('Could not extract message ID from notification');
            return;
          }

          // Durable path: persist the ingress pointer before the Redis handoff.
          // A failed durable handoff must surface as a retryable webhook failure
          // so the message is not lost; the persisted row is also swept later.
          // Only `enforce` diverts the handoff; `shadow` falls through to the
          // legacy enqueue so legacy effects stay authoritative.
          try {
            const durable = await persistIngressPointer({
              tenant: row.tenant,
              providerId: row.id,
              providerType: 'microsoft',
              pointer: {
                providerType: 'microsoft',
                providerMessageId: messageId,
                extra: {
                  subscriptionId: notification.subscriptionId,
                  resource: notification.resource,
                  changeType: notification.changeType,
                },
              },
            });

            if (durable.mode === 'enforce') {
              if (durable.ingressId) {
                processedNotifications.push(messageId);
                unifiedQueuedCount += 1;
                console.log('✅ Recorded durable Microsoft ingress', {
                  providerId: row.id,
                  tenantId: row.tenant,
                  subscriptionId: notification.subscriptionId,
                  messageId,
                  ingressId: durable.ingressId,
                  enqueued: durable.enqueued,
                });
                return;
              }
              throw new Error('Failed to derive durable Microsoft ingress key');
            }
          } catch (durableError: any) {
            const enrichedError = new Error(
              `Failed to record durable Microsoft ingress for message ${messageId}`
            ) as Error & {
              code?: string;
              details?: {
                subscriptionId: string;
                messageId: string;
                providerId: string;
                tenantId: string;
                reason: string;
              };
            };
            enrichedError.code = 'UNIFIED_INBOUND_ENQUEUE_FAILED';
            enrichedError.details = {
              subscriptionId: notification.subscriptionId,
              messageId,
              providerId: row.id,
              tenantId: row.tenant,
              reason: durableError?.message || String(durableError),
            };
            throw enrichedError;
          }

          let enqueueResult;
          try {
            enqueueResult = await enqueueUnifiedInboundEmailQueueJob({
              tenantId: row.tenant,
              providerId: row.id,
              provider: 'microsoft',
              pointer: {
                subscriptionId: notification.subscriptionId,
                messageId,
                resource: notification.resource,
                changeType: notification.changeType,
              },
            });
          } catch (enqueueError: any) {
            const enrichedError = new Error(
              `Failed to enqueue Microsoft pointer job for message ${messageId}`
            ) as Error & {
              code?: string;
              details?: {
                subscriptionId: string;
                messageId: string;
                providerId: string;
                tenantId: string;
                reason: string;
              };
            };
            enrichedError.code = 'UNIFIED_INBOUND_ENQUEUE_FAILED';
            enrichedError.details = {
              subscriptionId: notification.subscriptionId,
              messageId,
              providerId: row.id,
              tenantId: row.tenant,
              reason: enqueueError?.message || String(enqueueError),
            };
            throw enrichedError;
          }

          processedNotifications.push(messageId);
          unifiedQueuedCount += 1;
          console.log('✅ Enqueued unified inbound email pointer job (Microsoft)', {
            providerId: row.id,
            tenantId: row.tenant,
            subscriptionId: notification.subscriptionId,
            messageId,
            queueDepth: enqueueResult.queueDepth,
            jobId: enqueueResult.job.jobId,
          });
        });
        if (securityRejection) {
          return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }
      } catch (error: any) {
        console.error('Error processing Microsoft notification:', error);
        if (error?.code === 'UNIFIED_INBOUND_ENQUEUE_FAILED' && error?.details) {
          enqueueFailures.push(error.details);
        }
        // Continue processing other notifications
      }
    }

    if (enqueueFailures.length > 0) {
      return NextResponse.json(
        {
          error: 'Failed to enqueue one or more Microsoft pointer jobs',
          failureCount: enqueueFailures.length,
          failures: enqueueFailures,
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      {
        success: true,
        queued: unifiedQueuedCount > 0,
        handoff: 'unified_pointer_queue',
        unifiedQueuedCount,
        processedCount: processedNotifications.length,
        messageIds: processedNotifications,
      },
      { status: gatedNotificationCount > 0 && unifiedQueuedCount === 0 ? 202 : 200 }
    );

  } catch (error: any) {
    console.error('Microsoft webhook handler error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// Extract message ID from resource URL
function extractMessageId(resource: string): string | null {
  // Resource format: /users/{userId}/messages/{messageId}
  const match = resource.match(/\/messages\/([^\/]+)/);
  return match ? match[1] : null;
}
