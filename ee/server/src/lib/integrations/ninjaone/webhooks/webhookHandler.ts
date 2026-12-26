/**
 * NinjaOne Webhook Handler
 *
 * Processes webhook events from NinjaOne RMM platform.
 * Handles device lifecycle events, alerts, and status changes.
 */

import { Knex } from 'knex';
import crypto from 'crypto';
import { createTenantKnex } from '@/lib/db';
import { isTenantSuspended, tenantDb, withTransaction } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { publishEvent } from '@shared/events/publisher';
import { publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import {
  buildIntegrationWebhookReceivedPayload,
  sanitizeIntegrationWebhookRawPayload,
} from '@alga-psa/workflow-streams';
import { NinjaOneSyncEngine } from '../sync/syncEngine';
import { processRmmAlertEvent } from '@alga-psa/shared/rmm/alerts';
import { buildRmmAlertPipelineDeps } from '@alga-psa/integrations/lib/rmm/alerts/pipelineDeps';
import { safeParseSettings } from '@alga-psa/integrations/lib/rmm/rmmIntegrationStatus';
import { mapNinjaOneWebhookToAlertEvent } from '../alerts/normalizer';
import { enrichMissingDeviceDetails } from '../alerts/deviceDetailsEnrichment';
import {
  NinjaOneWebhookPayload,
  NinjaOneActivityType,
} from '../../../../interfaces/ninjaone.interfaces';
import {
  RmmIntegration,
  RmmIntegrationSettings,
  RmmOrganizationMapping,
} from '../../../../interfaces/rmm.interfaces';

/**
 * Webhook processing result
 */
export interface WebhookProcessingResult {
  success: boolean;
  processed: boolean;
  action?: string;
  entityId?: string;
  error?: string;
}

/**
 * Activity types that trigger device sync
 */
const DEVICE_LIFECYCLE_ACTIVITIES: NinjaOneActivityType[] = [
  'NODE_CREATED',
  'NODE_UPDATED',
  'NODE_DELETED',
  'NODE_APPROVED',
  'NODE_APPROVAL_REJECTED',
  'NODE_MANUALLY_APPROVED',
];

/**
 * Activity types related to device status
 */
const DEVICE_STATUS_ACTIVITIES: NinjaOneActivityType[] = [
  'SYSTEM_REBOOTED',
  'USER_LOGGED_IN',
  'USER_LOGGED_OUT',
  'AGENT_INSTALLED',
  'AGENT_UNINSTALLED',
];

/**
 * Activity types that trigger hardware updates
 */
const HARDWARE_CHANGE_ACTIVITIES: NinjaOneActivityType[] = [
  'CPU_ADDED',
  'CPU_REMOVED',
  'MEMORY_ADDED',
  'MEMORY_REMOVED',
  'DISK_DRIVE_ADDED',
  'DISK_DRIVE_REMOVED',
  'NETWORK_INTERFACE_ADDED',
  'NETWORK_INTERFACE_REMOVED',
];

/**
 * Verify webhook signature
 *
 * NinjaOne sends HMAC-SHA256 signature in the X-Ninja-Signature header
 */
export function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string
): boolean {
  if (!signature || !secret) {
    return false;
  }

  try {
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(payload)
      .digest('hex');

    // Use timing-safe comparison
    return crypto.timingSafeEqual(
      Buffer.from(signature.toLowerCase()),
      Buffer.from(expectedSignature.toLowerCase())
    );
  } catch (error) {
    logger.error('Error verifying webhook signature', { error });
    return false;
  }
}

export interface NinjaOneWebhookIntegration {
  tenantId: string;
  integration: RmmIntegration;
  /** Undefined when nothing usable is stored; such requests must be rejected. */
  webhookSecret?: string;
}

/** An authenticated webhook's integration and organization mapping. */
export interface NinjaOneWebhookContext {
  integration: RmmIntegration;
  tenantId: string;
  mapping: RmmOrganizationMapping;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isWebhookTenantId(value: string | null | undefined): value is string {
  return !!value && UUID_PATTERN.test(value);
}

/**
 * Load a tenant's active NinjaOne integration and its webhook secret.
 *
 * `tenantId` is the `?tenant=` the registered webhook URL carries
 * (buildWebhookUrl). It is not trusted: the caller must verify the request
 * against the returned secret before doing anything on the tenant's behalf.
 */
export async function findNinjaOneWebhookIntegration(
  tenantId: string,
): Promise<NinjaOneWebhookIntegration | null> {
  const { knex } = await createTenantKnex();
  const row = await tenantDb(knex, tenantId)
    .table('rmm_integrations')
    .where({ provider: 'ninjaone', is_active: true })
    .first('integration_id', 'instance_url', 'settings', 'created_at', 'updated_at');

  if (!row) {
    return null;
  }

  // `settings` is jsonb, so the driver normally hands back an object.
  const settings = ((typeof row.settings === 'string' ? safeParseSettings(row.settings) : row.settings)
    ?? {}) as RmmIntegrationSettings;
  const storedSecret = settings.webhookSecret;

  return {
    tenantId,
    integration: {
      tenant: tenantId,
      integration_id: row.integration_id,
      provider: 'ninjaone',
      is_active: true,
      instance_url: row.instance_url || undefined,
      settings,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    webhookSecret: typeof storedSecret === 'string' && storedSecret ? storedSecret : undefined,
  };
}

/**
 * Find the integration's mapping for a NinjaOne organization.
 */
export async function findNinjaOneOrganizationMapping(
  tenantId: string,
  integrationId: string,
  organizationId: number,
): Promise<RmmOrganizationMapping | null> {
  const { knex } = await createTenantKnex();
  const row = await tenantDb(knex, tenantId)
    .table('rmm_organization_mappings')
    .where({
      integration_id: integrationId,
      external_organization_id: String(organizationId),
    })
    .first(
      'mapping_id',
      'external_organization_id',
      'external_organization_name',
      'client_id',
      'auto_sync_assets',
    );

  if (!row) {
    return null;
  }

  return {
    tenant: tenantId,
    mapping_id: row.mapping_id,
    integration_id: integrationId,
    external_organization_id: row.external_organization_id,
    external_organization_name: row.external_organization_name || undefined,
    client_id: row.client_id || undefined,
    auto_sync_assets: row.auto_sync_assets,
  };
}

/**
 * Main webhook handler. `context` must come from a request whose credentials
 * were verified against the tenant's webhook secret.
 */
export async function handleNinjaOneWebhook(
  payload: NinjaOneWebhookPayload,
  context: NinjaOneWebhookContext,
): Promise<WebhookProcessingResult> {
  logger.debug('Processing NinjaOne webhook', {
    activityType: payload.activityType,
    deviceId: payload.deviceId,
    organizationId: payload.organizationId,
  });

  const { tenantId, integration, mapping } = context;

  // Suspended tenants (cancelled, pending deletion) are acked without any
  // processing or events so NinjaOne neither retries nor alerts.
  {
    const { knex } = await createTenantKnex();
    if (await isTenantSuspended(knex, tenantId)) {
      logger.debug('Ignoring NinjaOne webhook for suspended tenant', {
        tenantId,
        organizationId: payload.organizationId,
        event: 'rmm_webhook_tenant_suspended',
      });
      return {
        success: true,
        processed: false,
      };
    }
  }

  // Emit webhook received event
  try {
    await publishEvent({
      eventType: 'RMM_WEBHOOK_RECEIVED',
      tenant: tenantId,
      payload: {
        integration_id: integration.integration_id,
        provider: 'ninjaone',
        activity_type: payload.activityType,
        device_id: payload.deviceId?.toString(),
        received_at: new Date().toISOString(),
      },
    });
  } catch (error) {
    logger.warn('Failed to emit webhook received event', { error });
  }

  // Emit workflow v2 integration webhook received event (safe payload reference)
  try {
    const payloadRef = `integration-webhook:${crypto.randomUUID()}`;
    const snapshot = sanitizeIntegrationWebhookRawPayload(payload, { maxBytes: 10_000 });
    logger.debug('[NinjaOne Webhook] Payload snapshot (redacted)', {
      tenantId,
      integrationId: integration.integration_id,
      provider: 'ninjaone',
      payloadRef,
      truncated: snapshot.truncated,
      snapshot: snapshot.snapshot,
    });

    const webhookId =
      (payload.id != null ? String(payload.id) : null) ??
      (payload.activityId != null ? String(payload.activityId) : null) ??
      (() => {
        try {
          const hash = crypto
            .createHash('sha256')
            .update(JSON.stringify(payload))
            .digest('hex')
            .slice(0, 24);
          return `sha256:${hash}`;
        } catch {
          return crypto.randomUUID();
        }
      })();

    let receivedAt = new Date().toISOString();
    if (payload.activityTime) {
      try {
        const parsed = new Date(payload.activityTime);
        if (!Number.isNaN(parsed.getTime())) {
          receivedAt = parsed.toISOString();
        }
      } catch {
        // ignore invalid activityTime
      }
    }

    await publishWorkflowEvent({
      eventType: 'INTEGRATION_WEBHOOK_RECEIVED',
      payload: buildIntegrationWebhookReceivedPayload({
        integrationId: integration.integration_id,
        provider: 'ninjaone',
        webhookId,
        eventName: payload.activityType,
        receivedAt,
        rawPayloadRef: payloadRef,
      }),
      ctx: {
        tenantId,
        actor: { actorType: 'SYSTEM' },
        correlationId: payloadRef,
        occurredAt: receivedAt,
      },
      idempotencyKey: `integration_webhook_received:${tenantId}:${integration.integration_id}:${webhookId}:${payload.activityType}`,
      eventName: payload.activityType,
    });
  } catch (error) {
    logger.warn('[NinjaOne Webhook] Failed to publish workflow INTEGRATION_WEBHOOK_RECEIVED event', {
      error,
    });
  }

  // Route to appropriate handler
  const activityType = payload.activityType as NinjaOneActivityType;

  // Alert conditions (TRIGGERED / RESET / ACKNOWLEDGED) run through the
  // provider-agnostic pipeline in @alga-psa/shared/rmm/alerts.
  if (payload.type === 'CONDITION') {
    return handleAlertConditionEvent(tenantId, integration, mapping, payload);
  }

  // Device lifecycle events
  if (DEVICE_LIFECYCLE_ACTIVITIES.includes(activityType)) {
    return handleDeviceLifecycleEvent(tenantId, integration, mapping, payload);
  }

  // Device status events
  if (DEVICE_STATUS_ACTIVITIES.includes(activityType)) {
    return handleDeviceStatusEvent(tenantId, integration, mapping, payload);
  }

  // Hardware change events
  if (HARDWARE_CHANGE_ACTIVITIES.includes(activityType)) {
    return handleHardwareChangeEvent(tenantId, integration, mapping, payload);
  }

  // Unknown or unhandled event type
  logger.debug('Unhandled webhook activity type', {
    activityType: payload.activityType,
    type: payload.type,
    status: payload.status,
  });

  return {
    success: true,
    processed: false,
    action: 'ignored',
  };
}

/**
 * Handle device lifecycle events (created, updated, deleted)
 */
async function handleDeviceLifecycleEvent(
  tenantId: string,
  integration: RmmIntegration,
  mapping: RmmOrganizationMapping,
  payload: NinjaOneWebhookPayload
): Promise<WebhookProcessingResult> {
  const activityType = payload.activityType as NinjaOneActivityType;

  // Skip if auto-sync is disabled
  if (!mapping.auto_sync_assets) {
    return {
      success: true,
      processed: false,
      action: 'skipped_auto_sync_disabled',
    };
  }

  // Skip if no client mapping
  if (!mapping.client_id) {
    return {
      success: true,
      processed: false,
      action: 'skipped_no_client_mapping',
    };
  }

  try {
    const syncEngine = new NinjaOneSyncEngine(tenantId, integration.integration_id);

    switch (activityType) {
      case 'NODE_CREATED':
      case 'NODE_APPROVED':
      case 'NODE_MANUALLY_APPROVED':
        if (payload.deviceId) {
          const asset = await syncEngine.syncDevice(payload.deviceId);
          await publishEvent({
            eventType: 'RMM_DEVICE_CREATED',
            tenant: tenantId,
            payload: {
              asset_id: asset.asset_id,
              device_id: String(payload.deviceId),
              device_name: payload.device?.displayName || payload.device?.systemName,
              provider: 'ninjaone',
              created_at: new Date().toISOString(),
            },
          });
          return {
            success: true,
            processed: true,
            action: 'device_created',
            entityId: asset.asset_id,
          };
        }
        break;

      case 'NODE_UPDATED':
        if (payload.deviceId) {
          const asset = await syncEngine.syncDevice(payload.deviceId);
          await publishEvent({
            eventType: 'RMM_DEVICE_UPDATED',
            tenant: tenantId,
            payload: {
              asset_id: asset.asset_id,
              device_id: String(payload.deviceId),
              provider: 'ninjaone',
              updated_at: new Date().toISOString(),
            },
          });
          return {
            success: true,
            processed: true,
            action: 'device_updated',
            entityId: asset.asset_id,
          };
        }
        break;

      case 'NODE_DELETED':
      case 'NODE_APPROVAL_REJECTED':
        if (payload.deviceId) {
          await handleDeviceDeleted(tenantId, integration.integration_id, payload.deviceId);
          return {
            success: true,
            processed: true,
            action: 'device_deleted',
          };
        }
        break;
    }

    return {
      success: true,
      processed: false,
      action: 'no_device_id',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Error handling device lifecycle event', {
      tenantId,
      activityType,
      deviceId: payload.deviceId,
      error: message,
    });
    return {
      success: false,
      processed: false,
      error: message,
    };
  }
}

/**
 * Handle device status events (reboot, login, etc.)
 */
async function handleDeviceStatusEvent(
  tenantId: string,
  integration: RmmIntegration,
  mapping: RmmOrganizationMapping,
  payload: NinjaOneWebhookPayload
): Promise<WebhookProcessingResult> {
  if (!payload.deviceId) {
    return { success: true, processed: false, action: 'no_device_id' };
  }

  try {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const now = new Date().toISOString();

    // Find the asset by device ID
    const assetMapping = await db.table('tenant_external_entity_mappings')
      .where({
        integration_type: 'ninjaone',
        alga_entity_type: 'asset',
        external_entity_id: String(payload.deviceId),
      })
      .first();

    if (!assetMapping) {
      // Device not synced yet, trigger a sync
      if (mapping.auto_sync_assets && mapping.client_id) {
        const syncEngine = new NinjaOneSyncEngine(tenantId, integration.integration_id);
        await syncEngine.syncDevice(payload.deviceId);
        return {
          success: true,
          processed: true,
          action: 'device_synced_on_status',
        };
      }
      return { success: true, processed: false, action: 'device_not_found' };
    }

    const activityType = payload.activityType as NinjaOneActivityType;

    // Update asset based on event type
    const updateData: Record<string, unknown> = {
      last_seen_at: now,
      agent_status: 'online',
      updated_at: now,
    };

    if (activityType === 'SYSTEM_REBOOTED') {
      // Also update the extension table for last_reboot_at
      const asset = await db.table('assets')
        .where({ asset_id: assetMapping.alga_entity_id })
        .first();

      if (asset && (asset.asset_type === 'workstation' || asset.asset_type === 'server')) {
        await db.table(`${asset.asset_type}_assets`)
          .where({ asset_id: assetMapping.alga_entity_id })
          .update({ last_reboot_at: now });
      }
    }

    await db.table('assets')
      .where({ asset_id: assetMapping.alga_entity_id })
      .update(updateData);

    // Emit online event if coming back online
    await publishEvent({
      eventType: 'RMM_DEVICE_ONLINE',
      tenant: tenantId,
      payload: {
        asset_id: assetMapping.alga_entity_id,
        device_id: String(payload.deviceId),
        provider: 'ninjaone',
        timestamp: now,
      },
    });

    return {
      success: true,
      processed: true,
      action: 'status_updated',
      entityId: assetMapping.alga_entity_id,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Error handling device status event', {
      tenantId,
      deviceId: payload.deviceId,
      error: message,
    });
    return { success: false, processed: false, error: message };
  }
}

/**
 * Handle hardware change events
 */
async function handleHardwareChangeEvent(
  tenantId: string,
  integration: RmmIntegration,
  mapping: RmmOrganizationMapping,
  payload: NinjaOneWebhookPayload
): Promise<WebhookProcessingResult> {
  if (!payload.deviceId) {
    return { success: true, processed: false, action: 'no_device_id' };
  }

  // Hardware changes require a full device sync to get updated hardware info
  if (!mapping.auto_sync_assets || !mapping.client_id) {
    return { success: true, processed: false, action: 'auto_sync_disabled' };
  }

  try {
    const syncEngine = new NinjaOneSyncEngine(tenantId, integration.integration_id);
    const asset = await syncEngine.syncDevice(payload.deviceId);

    return {
      success: true,
      processed: true,
      action: 'hardware_updated',
      entityId: asset.asset_id,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Error handling hardware change event', {
      tenantId,
      deviceId: payload.deviceId,
      error: message,
    });
    return { success: false, processed: false, error: message };
  }
}

/**
 * Alert condition events (TRIGGERED / RESET / ACKNOWLEDGED) run through the
 * shared provider-agnostic pipeline: maintenance windows, rules, dedup,
 * ticketing, and lifecycle live in @alga-psa/shared/rmm/alerts.
 */
async function handleAlertConditionEvent(
  tenantId: string,
  integration: RmmIntegration,
  mapping: RmmOrganizationMapping,
  payload: NinjaOneWebhookPayload
): Promise<WebhookProcessingResult> {
  try {
    const event = mapNinjaOneWebhookToAlertEvent({
      tenantId,
      integrationId: integration.integration_id,
      payload,
      externalOrganizationId: mapping.external_organization_id,
    });
    if (!event) {
      return { success: true, processed: false, action: 'alert_ignored' };
    }

    const { knex } = await createTenantKnex(tenantId);
    const [enrichedEvent] = await enrichMissingDeviceDetails([event], tenantId);
    const result = await processRmmAlertEvent(
      { knex, deps: buildRmmAlertPipelineDeps({ logger }) },
      enrichedEvent
    );

    for (const warning of result.warnings) {
      logger.warn('[NinjaOne Webhook] Alert pipeline warning', { tenantId, warning });
    }

    return {
      success: true,
      processed: result.outcome !== 'skipped',
      action: `alert_${result.outcome}`,
      entityId: result.alertId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Error handling alert condition event', { tenantId, payload, error: message });
    return { success: false, processed: false, error: message };
  }
}

/**
 * Handle device deleted
 */
async function handleDeviceDeleted(
  tenantId: string,
  integrationId: string,
  deviceId: number
): Promise<void> {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenantId);
  const now = new Date().toISOString();

  // Find the asset mapping
  const mapping = await db.table('tenant_external_entity_mappings')
    .where({
      integration_type: 'ninjaone',
      alga_entity_type: 'asset',
      external_entity_id: String(deviceId),
    })
    .first();

  if (mapping) {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const trxDb = tenantDb(trx, tenantId);
      // Mark asset as inactive
      await trxDb.table('assets')
        .where({ asset_id: mapping.alga_entity_id })
        .update({
          status: 'inactive',
          agent_status: 'offline',
          updated_at: now,
        });

      // Update mapping
      await trxDb.table('tenant_external_entity_mappings')
        .where({
          id: mapping.id,
        })
        .update({
          sync_status: 'error',
          metadata: JSON.stringify({ deleted: true, deletedAt: now }),
          updated_at: now,
        });

      // Create history record
      await trxDb.table('asset_history').insert({
        tenant: tenantId,
        asset_id: mapping.alga_entity_id,
        changed_by: null,
        change_type: 'updated',
        changes: {
          source: 'ninjaone_webhook',
          reason: 'device_deleted_in_rmm',
          integration_id: integrationId,
        },
        changed_at: now,
      });
    });

    // Emit device deleted event
    await publishEvent({
      eventType: 'RMM_DEVICE_DELETED',
      tenant: tenantId,
      payload: {
        asset_id: mapping.alga_entity_id,
        device_id: String(deviceId),
        provider: 'ninjaone',
        deleted_at: now,
      },
    });

    logger.info('Marked asset as deleted via webhook', {
      tenantId,
      assetId: mapping.alga_entity_id,
      deviceId,
    });
  }
}
