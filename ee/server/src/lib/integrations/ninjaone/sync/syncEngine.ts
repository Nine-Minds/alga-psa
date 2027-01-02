/**
 * NinjaOne Sync Engine
 *
 * Handles bidirectional synchronization of devices between NinjaOne and AlgaPSA.
 * Supports full sync, incremental sync, and single device sync operations.
 */

import { Knex } from 'knex';
import axios from 'axios';
import { createTenantKnex } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { prepareAssetIdentity } from '@alga-psa/shared/services/assetNumbering';

/**
 * Extract safe error info for logging (avoids circular reference issues with axios errors)
 */
function extractErrorInfo(error: unknown): object {
  if (axios.isAxiosError(error)) {
    return {
      message: error.message,
      code: error.code,
      status: error.response?.status,
      data: error.response?.data,
    };
  }
  if (error instanceof Error) {
    return { message: error.message, name: error.name };
  }
  return { message: String(error) };
}
import { createNinjaOneClient, NinjaOneClient } from '../ninjaOneClient';
import {
  mapDevice,
  mapDeviceToAssetBase,
  mapToWorkstationExtension,
  mapToServerExtension,
  mapToNetworkDeviceExtension,
  determineAssetType,
  calculateAssetChanges,
  DeviceMappingResult,
  unixTimestampToIso,
} from '../mappers/deviceMapper';
import {
  NinjaOneDevice,
  NinjaOneDeviceDetail,
  NinjaOneOrganization,
} from '../../../../interfaces/ninjaone.interfaces';
import {
  RmmIntegration,
  RmmOrganizationMapping,
  RmmSyncResult,
  RmmSyncStatus,
} from '../../../../interfaces/rmm.interfaces';
import {
  Asset,
  CreateAssetRequest,
} from '@/interfaces/asset.interfaces';
import { getRedisStreamClient } from '@alga-psa/workflow-streams';
import {
  buildIntegrationSyncCompletedPayload,
  buildIntegrationSyncFailedPayload,
  buildIntegrationSyncStartedPayload,
} from '@alga-psa/workflow-streams';
import { v4 as uuidv4 } from 'uuid';
import { publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { applyRmmSignedInUserAssignment } from '@alga-psa/shared/rmm/autoAssignFromSignedInUser';
import {
  findStrongKeyAssetMatch,
  isPlaceholderAssetSerial,
  normalizeStrongAssetSerial,
  type StrongAssetMatchKey,
} from '@alga-psa/shared/rmm/strongKeyAssetMatcher';

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Hardware identity columns NinjaOne owns (FR-A3). Only non-empty values are
 * written so a device detail payload without a system block never blanks a
 * manufacturer or model a technician entered.
 */
function ninjaOneHardwareIdentityPatch(
  fields: { manufacturer?: string | null; model?: string | null } | undefined
): Record<string, string> {
  const patch: Record<string, string> = {};
  const manufacturer = typeof fields?.manufacturer === 'string' ? fields.manufacturer.trim() : '';
  const model = typeof fields?.model === 'string' ? fields.model.trim() : '';
  if (manufacturer) patch.manufacturer = manufacturer;
  if (model) patch.model = model;
  return patch;
}

/**
 * Sync operation options
 */
export interface SyncOptions {
  /** Only sync specific organization IDs */
  organizationIds?: number[];
  /** Force full refresh even for incremental sync */
  forceRefresh?: boolean;
  /** Batch size for processing devices */
  batchSize?: number;
  /** User ID performing the sync (for audit) */
  performedBy?: string;
}

/**
 * Device sync item result
 */
export interface DeviceSyncItem {
  deviceId: number;
  deviceName: string;
  assetId?: string;
  action: 'created' | 'updated' | 'skipped' | 'failed';
  error?: string;
  changes?: Record<string, { old: unknown; new: unknown }>;
}

/**
 * Sync progress callback
 */
export type SyncProgressCallback = (progress: {
  phase: 'organizations' | 'devices' | 'cleanup';
  current: number;
  total: number;
  message: string;
}) => void;

/**
 * NinjaOne Sync Engine
 *
 * Responsible for synchronizing devices from NinjaOne to AlgaPSA assets.
 */
export class NinjaOneSyncEngine {
  private tenantId: string;
  private integrationId: string;
  private client: NinjaOneClient | null = null;
  private knex: Knex | null = null;
  private isRunning = false;
  private abortController: AbortController | null = null;
  private auditUserId: string | null = null;

  constructor(tenantId: string, integrationId: string) {
    this.tenantId = tenantId;
    this.integrationId = integrationId;
  }

  /**
   * Initialize the sync engine (lazy loading)
   */
  private async initialize(): Promise<void> {
    if (!this.client) {
      this.client = await createNinjaOneClient(this.tenantId, undefined, { integrationId: this.integrationId });
    }
    if (!this.knex) {
      const { knex } = await createTenantKnex();
      this.knex = knex;
    }
    // Get a default user ID for audit trail (required for asset_history)
    if (!this.auditUserId) {
      this.auditUserId = await this.getDefaultAuditUserId();
    }
  }

  /**
   * Get a default user ID for audit purposes.
   * Used when sync is triggered by the system rather than a specific user.
   */
  private async getDefaultAuditUserId(): Promise<string | null> {
    if (!this.knex) return null;

    const db = tenantDb(this.knex, this.tenantId);
    // Query for any user in the tenant to use for audit trail
    const user = await db.table('users')
      .select('user_id')
      .first();

    if (user) {
      return user.user_id;
    }

    logger.warn('No user found in tenant for audit trail', { tenantId: this.tenantId });
    return null;
  }

  /**
   * Check if sync is currently running
   */
  public isSyncRunning(): boolean {
    return this.isRunning;
  }

  /**
   * Abort a running sync operation
   */
  public abortSync(): void {
    if (this.abortController) {
      this.abortController.abort();
    }
  }

  /**
   * Run a full sync of all devices from mapped organizations
   */
  public async runFullSync(
    options: SyncOptions = {},
    onProgress?: SyncProgressCallback
  ): Promise<RmmSyncResult> {
    if (this.isRunning) {
      throw new Error('Sync is already in progress');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    if (options.performedBy) {
      this.auditUserId = options.performedBy;
    }

    const startTime = Date.now();
    const workflowSyncId = uuidv4();
    const result: RmmSyncResult = {
      success: true,
      sync_type: 'full',
      started_at: new Date().toISOString(),
      items_processed: 0,
      items_created: 0,
      items_updated: 0,
      items_deleted: 0,
      items_failed: 0,
      errors: [],
    };

    try {
      await this.initialize();

      // Emit sync started event
      await this.emitSyncStartedEvent('full');
      await this.publishIntegrationSyncStartedWorkflowEvent({
        syncId: workflowSyncId,
        scope: 'rmm:full',
        startedAt: result.started_at,
        initiatedByUserId: options.performedBy,
      });

      // Update integration sync status
      await this.updateSyncStatus('syncing');

      // Get organization mappings
      const mappings = await this.getOrganizationMappings(options.organizationIds);

      if (mappings.length === 0) {
        logger.warn('No organization mappings found for sync', {
          tenantId: this.tenantId,
          integrationId: this.integrationId,
        });
        result.errors?.push('No organization mappings configured');
        return result;
      }

      logger.info('Starting full NinjaOne sync', {
        tenantId: this.tenantId,
        integrationId: this.integrationId,
        organizationCount: mappings.length,
      });

      const batchSize = options.batchSize || 50;
      let totalDevices = 0;
      let processedDevices = 0;

      // Process each organization
      for (let i = 0; i < mappings.length; i++) {
        if (this.abortController?.signal.aborted) {
          result.errors?.push('Sync aborted by user');
          break;
        }

        const mapping = mappings[i];

        onProgress?.({
          phase: 'organizations',
          current: i + 1,
          total: mappings.length,
          message: `Syncing organization: ${mapping.external_organization_name || mapping.external_organization_id}`,
        });

        try {
          // Get all devices for this organization
          const devices = await this.client!.getDevicesByOrganization(
            parseInt(mapping.external_organization_id, 10)
          );

          totalDevices += devices.length;

          // Process devices in batches
          for (let j = 0; j < devices.length; j += batchSize) {
            if (this.abortController?.signal.aborted) break;

            const batch = devices.slice(j, j + batchSize);
            const batchResults = await this.processBatch(batch, mapping);

            // Aggregate results
            for (const item of batchResults) {
              result.items_processed++;
              processedDevices++;

              switch (item.action) {
                case 'created':
                  result.items_created++;
                  break;
                case 'updated':
                  result.items_updated++;
                  break;
                case 'failed':
                  result.items_failed++;
                  if (item.error) {
                    result.errors?.push(`Device ${item.deviceName}: ${item.error}`);
                  }
                  break;
              }

              onProgress?.({
                phase: 'devices',
                current: processedDevices,
                total: totalDevices,
                message: `Processed: ${item.deviceName}`,
              });
            }
          }

          // Update organization mapping last synced
          await this.updateOrganizationMappingLastSynced(mapping.mapping_id);

        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.error('Failed to sync organization', {
            tenantId: this.tenantId,
            integrationId: this.integrationId,
            organizationId: mapping.external_organization_id,
            error: message,
          });
          result.errors?.push(`Organization ${mapping.external_organization_name}: ${message}`);
        }
      }

      // Handle deleted devices (cleanup)
      if (!this.abortController?.signal.aborted) {
        onProgress?.({
          phase: 'cleanup',
          current: 0,
          total: 1,
          message: 'Checking for deleted devices...',
        });

        const deletedCount = await this.handleDeletedDevices(mappings);
        result.items_deleted = deletedCount;
      }

      // Update final status
      result.completed_at = new Date().toISOString();
      result.success = result.items_failed === 0 && !result.errors?.length;

      // Update integration record
      await this.updateIntegrationAfterSync(result);

      // Emit sync completed event
      await this.emitSyncCompletedEvent(result);
      await this.publishIntegrationSyncCompletedWorkflowEvent({
        syncId: workflowSyncId,
        startedAt: result.started_at,
        completedAt: result.completed_at,
        durationMs: Date.now() - startTime,
        created: result.items_created,
        updated: result.items_updated,
        deleted: result.items_deleted,
        skipped: Math.max(
          0,
          result.items_processed - result.items_created - result.items_updated - result.items_failed
        ),
        warnings: result.errors?.slice(0, 10),
      });

      logger.info('Full NinjaOne sync completed', {
        tenantId: this.tenantId,
        integrationId: this.integrationId,
        duration: Date.now() - startTime,
        result,
      });

      return result;

    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.success = false;
      result.completed_at = new Date().toISOString();
      result.errors?.push(message);

      await this.updateSyncStatus('error', message);
      await this.emitSyncFailedEvent(message);
      await this.publishIntegrationSyncFailedWorkflowEvent({
        syncId: workflowSyncId,
        startedAt: result.started_at,
        failedAt: result.completed_at,
        durationMs: Date.now() - startTime,
        errorMessage: message,
      });

      logger.error('Full NinjaOne sync failed', {
        tenantId: this.tenantId,
        integrationId: this.integrationId,
        error: message,
      });

      return result;

    } finally {
      this.isRunning = false;
      this.abortController = null;
    }
  }

  /**
   * Run an incremental sync (only changed devices since last sync)
   */
  public async runIncrementalSync(
    since: Date,
    options: SyncOptions = {},
    onProgress?: SyncProgressCallback
  ): Promise<RmmSyncResult> {
    if (this.isRunning) {
      throw new Error('Sync is already in progress');
    }

    this.isRunning = true;
    this.abortController = new AbortController();

    if (options.performedBy) {
      this.auditUserId = options.performedBy;
    }

    const startTime = Date.now();
    const workflowSyncId = uuidv4();
    const result: RmmSyncResult = {
      success: true,
      sync_type: 'incremental',
      started_at: new Date().toISOString(),
      items_processed: 0,
      items_created: 0,
      items_updated: 0,
      items_deleted: 0,
      items_failed: 0,
      errors: [],
    };

    try {
      await this.initialize();

      await this.emitSyncStartedEvent('incremental');
      await this.publishIntegrationSyncStartedWorkflowEvent({
        syncId: workflowSyncId,
        scope: 'rmm:incremental',
        startedAt: result.started_at,
        initiatedByUserId: options.performedBy,
      });
      await this.updateSyncStatus('syncing');

      const mappings = await this.getOrganizationMappings(options.organizationIds);

      if (mappings.length === 0) {
        result.errors?.push('No organization mappings configured');
        return result;
      }

      logger.info('Starting incremental NinjaOne sync', {
        tenantId: this.tenantId,
        integrationId: this.integrationId,
        since: since.toISOString(),
        organizationCount: mappings.length,
      });

      // For incremental sync, we fetch all devices and filter by lastContact
      // NinjaOne doesn't have a "modified since" filter, so we use lastContact
      const batchSize = options.batchSize || 50;

      for (const mapping of mappings) {
        if (this.abortController?.signal.aborted) break;

        try {
          const devices = await this.client!.getDevicesByOrganization(
            parseInt(mapping.external_organization_id, 10)
          );

          // Filter devices that have been contacted since the last sync
          const changedDevices = devices.filter(d => {
            if (!d.lastContact) return true; // New devices
            return new Date(d.lastContact) > since;
          });

          onProgress?.({
            phase: 'devices',
            current: 0,
            total: changedDevices.length,
            message: `Found ${changedDevices.length} changed devices in ${mapping.external_organization_name}`,
          });

          for (let j = 0; j < changedDevices.length; j += batchSize) {
            if (this.abortController?.signal.aborted) break;

            const batch = changedDevices.slice(j, j + batchSize);
            const batchResults = await this.processBatch(batch, mapping);

            for (const item of batchResults) {
              result.items_processed++;
              switch (item.action) {
                case 'created':
                  result.items_created++;
                  break;
                case 'updated':
                  result.items_updated++;
                  break;
                case 'failed':
                  result.items_failed++;
                  if (item.error) {
                    result.errors?.push(`Device ${item.deviceName}: ${item.error}`);
                  }
                  break;
              }
            }
          }

          await this.updateOrganizationMappingLastSynced(mapping.mapping_id);

        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result.errors?.push(`Organization ${mapping.external_organization_name}: ${message}`);
        }
      }

      result.completed_at = new Date().toISOString();
      result.success = result.items_failed === 0 && !result.errors?.length;

      await this.updateIntegrationAfterSync(result, true);
      await this.emitSyncCompletedEvent(result);
      await this.publishIntegrationSyncCompletedWorkflowEvent({
        syncId: workflowSyncId,
        startedAt: result.started_at,
        completedAt: result.completed_at,
        durationMs: Date.now() - startTime,
        created: result.items_created,
        updated: result.items_updated,
        deleted: result.items_deleted,
        skipped: Math.max(
          0,
          result.items_processed - result.items_created - result.items_updated - result.items_failed
        ),
        warnings: result.errors?.slice(0, 10),
      });

      logger.info('Incremental NinjaOne sync completed', {
        tenantId: this.tenantId,
        integrationId: this.integrationId,
        duration: Date.now() - startTime,
        result,
      });

      return result;

    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.success = false;
      result.completed_at = new Date().toISOString();
      result.errors?.push(message);

      await this.updateSyncStatus('error', message);
      await this.emitSyncFailedEvent(message);
      await this.publishIntegrationSyncFailedWorkflowEvent({
        syncId: workflowSyncId,
        startedAt: result.started_at,
        failedAt: result.completed_at,
        durationMs: Date.now() - startTime,
        errorMessage: message,
      });

      return result;

    } finally {
      this.isRunning = false;
      this.abortController = null;
    }
  }

  /**
   * Sync a single device by ID
   */
  public async syncDevice(deviceId: number): Promise<Asset> {
    const startTime = Date.now();
    const workflowSyncId = uuidv4();
    const startedAt = new Date().toISOString();

    await this.initialize();

    await this.publishIntegrationSyncStartedWorkflowEvent({
      syncId: workflowSyncId,
      scope: 'rmm:single_device',
      startedAt,
    });

    logger.debug('Syncing single device', {
      tenantId: this.tenantId,
      integrationId: this.integrationId,
      deviceId,
    });

    try {
      // Get device details from NinjaOne
      const device = await this.client!.getDevice(deviceId);

      // Find the organization mapping
      const mapping = await tenantDb(this.knex!, this.tenantId).table('rmm_organization_mappings')
        .where({
          integration_id: this.integrationId,
          external_organization_id: String(device.organizationId),
        })
        .first<RmmOrganizationMapping>();

      if (!mapping || !mapping.client_id) {
        throw new Error(`No client mapping found for organization ${device.organizationId}`);
      }

      // Check for existing asset
      const existingMapping = await this.findAssetByDeviceId(deviceId);

      let asset: Asset;
      let action: 'created' | 'updated';
      if (existingMapping) {
        asset = await this.updateExistingAsset(existingMapping.alga_entity_id, device, mapping);
        action = 'updated';
      } else {
        const linked = await this.linkOrCreateAsset(device, mapping);
        asset = linked.asset;
        action = linked.action;
        if (action === 'updated') {
          await this.emitDeviceUpdatedEvent(asset, device);
        } else {
          await this.emitDeviceCreatedEvent(asset, device);
        }
      }

      await this.publishIntegrationSyncCompletedWorkflowEvent({
        syncId: workflowSyncId,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - startTime,
        created: action === 'created' ? 1 : 0,
        updated: action === 'updated' ? 1 : 0,
        skipped: 0,
      });

      return asset;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.publishIntegrationSyncFailedWorkflowEvent({
        syncId: workflowSyncId,
        startedAt,
        failedAt: new Date().toISOString(),
        durationMs: Date.now() - startTime,
        errorMessage: message,
      });
      throw error;
    }
  }

  /**
   * Sync a specific organization
   */
  public async syncOrganization(organizationId: number): Promise<RmmSyncResult> {
    return this.runFullSync({ organizationIds: [organizationId] });
  }

  /**
   * Process a batch of devices
   */
  private async processBatch(
    devices: NinjaOneDevice[],
    mapping: RmmOrganizationMapping
  ): Promise<DeviceSyncItem[]> {
    const results: DeviceSyncItem[] = [];

    for (const device of devices) {
      try {
        // Get detailed device info
        const deviceDetail = await this.client!.getDevice(device.id);

        // Check if asset already exists
        const existingMapping = await this.findAssetByDeviceId(device.id);

        if (existingMapping) {
          // Update existing asset
          const existingAsset = await this.getAssetById(existingMapping.alga_entity_id);
          if (existingAsset) {
            const changes = calculateAssetChanges(existingAsset, deviceDetail);

            if (Object.keys(changes).length > 0) {
              await this.updateExistingAsset(existingMapping.alga_entity_id, deviceDetail, mapping);
              results.push({
                deviceId: device.id,
                deviceName: device.displayName || device.systemName || `Device-${device.id}`,
                assetId: existingMapping.alga_entity_id,
                action: 'updated',
                changes,
              });
            } else {
              // Update last_seen_at even if no changes
              await this.updateAssetLastSeen(existingMapping.alga_entity_id, deviceDetail);
              results.push({
                deviceId: device.id,
                deviceName: device.displayName || device.systemName || `Device-${device.id}`,
                assetId: existingMapping.alga_entity_id,
                action: 'skipped',
              });
            }
          }
        } else {
          // Auto-match an existing unmapped manual asset by strong key, or create a new asset
          if (!mapping.client_id) {
            results.push({
              deviceId: device.id,
              deviceName: device.displayName || device.systemName || `Device-${device.id}`,
              action: 'failed',
              error: 'Organization not mapped to a client',
            });
            continue;
          }

          const { asset, action } = await this.linkOrCreateAsset(deviceDetail, mapping);
          results.push({
            deviceId: device.id,
            deviceName: device.displayName || device.systemName || `Device-${device.id}`,
            assetId: asset.asset_id,
            action,
          });

          if (action === 'updated') {
            await this.emitDeviceUpdatedEvent(asset, deviceDetail);
          } else {
            await this.emitDeviceCreatedEvent(asset, deviceDetail);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          deviceId: device.id,
          deviceName: device.displayName || device.systemName || `Device-${device.id}`,
          action: 'failed',
          error: message,
        });
      }
    }

    return results;
  }

  /**
   * Link an unmapped NinjaOne device to a uniquely matched manual asset by
   * strong key (normalized serial number), or create a new asset when no unique
   * match exists. Runs under an integration row lock to serialize concurrent
   * webhooks and batch syncs.
   */
  private async linkOrCreateAsset(
    device: NinjaOneDeviceDetail,
    mapping: RmmOrganizationMapping
  ): Promise<{ asset: Asset; action: 'created' | 'updated' }> {
    return await withTransaction(this.knex!, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, this.tenantId);

      // Serialize concurrent full/incremental syncs and device webhooks for this integration.
      await db.table('rmm_integrations')
        .where({ integration_id: this.integrationId, provider: 'ninjaone' })
        .forUpdate()
        .first('integration_id');

      // Re-check mapping and RMM columns inside the locked transaction to handle races.
      const existingMapping = await db.table('tenant_external_entity_mappings')
        .where({
          integration_type: 'ninjaone',
          alga_entity_type: 'asset',
          external_entity_id: String(device.id),
        })
        .whereNull('deleted_at')
        .forUpdate()
        .first<{ id: string; alga_entity_id: string }>('id', 'alga_entity_id');

      if (existingMapping?.alga_entity_id) {
        const asset = await this.updateExistingAssetInTransaction(
          trx,
          String(existingMapping.alga_entity_id),
          device,
          mapping,
        );
        return { asset, action: 'updated' as const };
      }

      const existingRmmAsset = await db.table('assets')
        .where({
          rmm_provider: 'ninjaone',
          rmm_device_id: String(device.id),
        })
        .forUpdate()
        .first<{ asset_id: string }>('asset_id');

      if (existingRmmAsset?.asset_id) {
        const asset = await this.updateExistingAssetInTransaction(
          trx,
          String(existingRmmAsset.asset_id),
          device,
          mapping,
          { ensureMapping: true },
        );
        return { asset, action: 'updated' as const };
      }

      // Never pass generateAssetTag(device) — it fabricates synthetic `NINJA-...` tags.
      const strongMatch = await findStrongKeyAssetMatch(trx, {
        tenant: this.tenantId,
        clientId: mapping.client_id!,
        integrationType: 'ninjaone',
        serialNumber: device.system?.serialNumber || device.system?.biosSerialNumber || null,
        assetTag: null,
        forUpdate: true,
      });

      if (strongMatch.outcome === 'matched') {
        const asset = await this.attachNinjaOneMappingInTransaction(
          trx,
          strongMatch.assetId,
          device,
          mapping,
          strongMatch.matchKey,
        );
        return { asset, action: 'updated' as const };
      }

      if (strongMatch.outcome === 'ambiguous') {
        logger.warn('Skipping NinjaOne strong-key auto-match due to multiple candidate assets', {
          tenantId: this.tenantId,
          integrationId: this.integrationId,
          deviceId: device.id,
          clientId: mapping.client_id,
          matchKey: strongMatch.matchKey,
          candidateAssetIds: strongMatch.candidateAssetIds,
        });
      }

      const asset = await this.createNewAssetInTransaction(trx, device, mapping);
      return { asset, action: 'created' as const };
    });
  }

  /**
   * Build extension fields for a NinjaOne device according to target asset type.
   */
  private mapExtensionFieldsForType(
    assetType: string,
    device: NinjaOneDeviceDetail
  ): Record<string, unknown> | undefined {
    switch (assetType) {
      case 'workstation':
        return mapToWorkstationExtension(device) as Record<string, unknown>;
      case 'server':
        return mapToServerExtension(device) as Record<string, unknown>;
      case 'network_device':
        return mapToNetworkDeviceExtension(device) as Record<string, unknown>;
      default:
        return undefined;
    }
  }

  /**
   * Attach NinjaOne identity and mapping to an existing unmapped manual asset
   * without overwriting technician-authored fields or custody history.
   */
  private async attachNinjaOneMappingInTransaction(
    trx: Knex.Transaction,
    assetId: string,
    device: NinjaOneDeviceDetail,
    mapping: RmmOrganizationMapping,
    matchKey: StrongAssetMatchKey
  ): Promise<Asset> {
    const now = new Date().toISOString();
    const db = tenantDb(trx, this.tenantId);

    const existingAsset = await db.table('assets')
      .where({ asset_id: assetId })
      .forUpdate()
      .first<Asset>();

    if (!existingAsset) {
      throw new Error(`Matched asset ${assetId} not found during NinjaOne strong-key attach`);
    }

    const incomingAssetType = determineAssetType(device.nodeClass);
    const baseFields = mapDeviceToAssetBase(device, mapping.client_id!, this.integrationId);
    const effectiveAssetType =
      (!existingAsset.asset_type || existingAsset.asset_type === 'unknown') && incomingAssetType !== 'unknown'
        ? incomingAssetType
        : (existingAsset.asset_type || incomingAssetType);

    const attachPatch: Record<string, unknown> = {
      rmm_provider: 'ninjaone',
      rmm_device_id: String(device.id),
      rmm_organization_id: String(device.organizationId),
      agent_status: baseFields.agent_status,
      last_seen_at: baseFields.last_seen_at,
      last_rmm_sync_at: now,
      updated_at: now,
    };

    if ((!existingAsset.asset_type || existingAsset.asset_type === 'unknown') && incomingAssetType !== 'unknown') {
      attachPatch.asset_type = incomingAssetType;
    }

    if (!hasNonEmptyText(existingAsset.name) && hasNonEmptyText(baseFields.name)) {
      attachPatch.name = baseFields.name;
    }

    if (!hasNonEmptyText(existingAsset.location) && hasNonEmptyText(baseFields.location)) {
      attachPatch.location = baseFields.location;
    }

    const existingSerialMissingOrPlaceholder =
      !hasNonEmptyText(existingAsset.serial_number) || isPlaceholderAssetSerial(existingAsset.serial_number);
    if (existingSerialMissingOrPlaceholder && normalizeStrongAssetSerial(baseFields.serial_number)) {
      attachPatch.serial_number = baseFields.serial_number!.trim();
    }

    const hardwarePatch = ninjaOneHardwareIdentityPatch(baseFields);
    if (!hasNonEmptyText(existingAsset.manufacturer) && hardwarePatch.manufacturer) {
      attachPatch.manufacturer = hardwarePatch.manufacturer;
    }
    if (!hasNonEmptyText(existingAsset.model) && hardwarePatch.model) {
      attachPatch.model = hardwarePatch.model;
    }

    const [asset] = await db.table('assets')
      .where({ asset_id: assetId })
      .update(attachPatch)
      .returning('*');

    const extensionFields = this.mapExtensionFieldsForType(effectiveAssetType, device);
    if (extensionFields && effectiveAssetType !== 'unknown') {
      const extensionTable = `${effectiveAssetType}_assets`;
      const existingExtension = await db.table(extensionTable)
        .where({ asset_id: assetId })
        .first();

      if (existingExtension) {
        await db.table(extensionTable)
          .where({ asset_id: assetId })
          .update(extensionFields);
      } else {
        await db.table(extensionTable).insert({
          tenant: this.tenantId,
          asset_id: assetId,
          ...extensionFields,
        });
      }
    }

    const assignmentClientId = asset?.client_id ? String(asset.client_id) : mapping.client_id ?? null;
    if (assignmentClientId) {
      await applyRmmSignedInUserAssignment(trx, {
        tenant: this.tenantId,
        assetId,
        clientId: assignmentClientId,
        integrationId: this.integrationId,
        provider: 'ninjaone',
        mode: (mapping as { contact_assignment_mode?: string | null }).contact_assignment_mode ?? 'suggest',
        currentUser: device.lastLoggedInUser ?? null,
        actorUserId: this.auditUserId,
      });
    }

    await db.table('tenant_external_entity_mappings').insert({
      id: trx.raw('gen_random_uuid()'),
      tenant: this.tenantId,
      integration_type: 'ninjaone',
      alga_entity_type: 'asset',
      alga_entity_id: assetId,
      external_entity_id: String(device.id),
      external_realm_id: String(device.organizationId),
      sync_status: 'synced',
      last_synced_at: now,
      metadata: {
        deviceName: device.displayName || device.systemName,
        nodeClass: device.nodeClass,
      },
      created_at: now,
      updated_at: now,
    });

    if (this.auditUserId) {
      await db.table('asset_history').insert({
        tenant: this.tenantId,
        asset_id: assetId,
        changed_by: this.auditUserId,
        change_type: 'updated',
        changes: {
          source: 'ninjaone_sync',
          action: 'auto_matched',
          match_key: matchKey,
          device_id: device.id,
          integration_id: this.integrationId,
        },
        changed_at: now,
      });
    }

    logger.debug('Auto-matched manual asset to NinjaOne device', {
      tenantId: this.tenantId,
      assetId,
      deviceId: device.id,
      matchKey,
    });

    return asset as Asset;
  }

  /**
   * Create a new asset from NinjaOne device inside an active transaction
   */
  private async createNewAssetInTransaction(
    trx: Knex.Transaction,
    device: NinjaOneDeviceDetail,
    mapping: RmmOrganizationMapping
  ): Promise<Asset> {
    const mappingResult = mapDevice(device, mapping.client_id!, this.integrationId);

    if (!mappingResult.success || !mappingResult.createRequest) {
      throw new Error(mappingResult.error || 'Failed to map device to asset');
    }

    const createRequest = mappingResult.createRequest;
    const baseAssetData = mappingResult.baseFields!;
    const now = new Date().toISOString();
    const db = tenantDb(trx, this.tenantId);
    const identity = await prepareAssetIdentity(trx, { tenant: this.tenantId, clientId: createRequest.client_id });

    // Insert base asset
    const [asset] = await db.table('assets')
      .insert({
        tenant: this.tenantId,
        asset_type: createRequest.asset_type,
        client_id: createRequest.client_id,
        ...identity,
        name: createRequest.name,
        status: createRequest.status,
        location: createRequest.location || '',
        serial_number: createRequest.serial_number || '',
        ...ninjaOneHardwareIdentityPatch(baseAssetData),
        // RMM fields
        rmm_provider: 'ninjaone',
        rmm_device_id: String(device.id),
        rmm_organization_id: String(device.organizationId),
        agent_status: device.offline ? 'offline' : 'online',
        last_seen_at: unixTimestampToIso(device.lastContact),
        last_rmm_sync_at: now,
        created_at: now,
        updated_at: now,
      })
      .returning('*');

    // Insert extension data
    const assetType = createRequest.asset_type;
    if (assetType && mappingResult.extensionFields) {
      const extensionTable = `${assetType}_assets`;
      await db.table(extensionTable).insert({
        tenant: this.tenantId,
        asset_id: asset.asset_id,
        ...mappingResult.extensionFields,
      });
    }

    // Create external entity mapping
    await db.table('tenant_external_entity_mappings').insert({
      id: trx.raw('gen_random_uuid()'),
      tenant: this.tenantId,
      integration_type: 'ninjaone',
      alga_entity_type: 'asset',
      alga_entity_id: asset.asset_id,
      external_entity_id: String(device.id),
      external_realm_id: String(device.organizationId),
      sync_status: 'synced',
      last_synced_at: now,
      metadata: {
        deviceName: device.displayName || device.systemName,
        nodeClass: device.nodeClass,
      },
      created_at: now,
      updated_at: now,
    });

    await applyRmmSignedInUserAssignment(trx, {
      tenant: this.tenantId,
      assetId: asset.asset_id,
      clientId: createRequest.client_id,
      integrationId: this.integrationId,
      provider: 'ninjaone',
      mode: (mapping as { contact_assignment_mode?: string | null }).contact_assignment_mode ?? 'suggest',
      currentUser: device.lastLoggedInUser ?? null,
      actorUserId: this.auditUserId,
    });

    // Create asset history record (only if we have an audit user)
    if (this.auditUserId) {
      await db.table('asset_history').insert({
        tenant: this.tenantId,
        asset_id: asset.asset_id,
        changed_by: this.auditUserId,
        change_type: 'created',
        changes: {
          source: 'ninjaone_sync',
          device_id: device.id,
          integration_id: this.integrationId,
        },
        changed_at: now,
      });
    }

    logger.debug('Created asset from NinjaOne device', {
      tenantId: this.tenantId,
      assetId: asset.asset_id,
      deviceId: device.id,
    });

    return asset as Asset;
  }

  /**
   * Update an existing asset from NinjaOne device inside an active transaction
   */
  private async updateExistingAssetInTransaction(
    trx: Knex.Transaction,
    assetId: string,
    device: NinjaOneDeviceDetail,
    mapping: RmmOrganizationMapping,
    options?: { ensureMapping?: boolean }
  ): Promise<Asset> {
    const assetType = determineAssetType(device.nodeClass);
    const baseFields = mapDeviceToAssetBase(device, mapping.client_id!, this.integrationId);
    const extensionFields = this.mapExtensionFieldsForType(assetType, device);
    const now = new Date().toISOString();
    const db = tenantDb(trx, this.tenantId);

    // Update base asset — omit serial_number when incoming serial is absent so
    // a non-empty serial_number is never overwritten with ''.
    const [asset] = await db.table('assets')
      .where({ asset_id: assetId })
      .update({
        name: baseFields.name,
        ...(hasNonEmptyText(baseFields.serial_number) ? { serial_number: baseFields.serial_number } : {}),
        location: baseFields.location || '',
        // FR-B6: `status` is the human lifecycle state. Sync sets it on
        // create only, so an MSP's "In repair" survives every run.
        agent_status: baseFields.agent_status,
        last_seen_at: baseFields.last_seen_at,
        last_rmm_sync_at: now,
        ...ninjaOneHardwareIdentityPatch(baseFields),
        updated_at: now,
      })
      .returning('*');

    // Update extension data if applicable
    if (extensionFields && assetType !== 'unknown') {
      const extensionTable = `${assetType}_assets`;

      // Check if extension record exists
      const existingExtension = await db.table(extensionTable)
        .where({ asset_id: assetId })
        .first();

      if (existingExtension) {
        await db.table(extensionTable)
          .where({ asset_id: assetId })
          .update(extensionFields);
      } else {
        await db.table(extensionTable).insert({
          tenant: this.tenantId,
          asset_id: assetId,
          ...extensionFields,
        });
      }
    }

    // FR-D4: assignment from the signed-in user, after the extension row so
    // the matcher sees the value this run reported.
    // The asset's own client, not the mapping's: sync no longer moves it
    // (FR-G5), so a manually moved device matches against where it is now.
    const assignmentClientId = asset?.client_id ? String(asset.client_id) : mapping.client_id ?? null;
    if (assignmentClientId) {
      await applyRmmSignedInUserAssignment(trx, {
        tenant: this.tenantId,
        assetId,
        clientId: assignmentClientId,
        integrationId: this.integrationId,
        provider: 'ninjaone',
        mode: (mapping as { contact_assignment_mode?: string | null }).contact_assignment_mode ?? 'suggest',
        currentUser: device.lastLoggedInUser ?? null,
        actorUserId: this.auditUserId,
      });
    }

    // Update external entity mapping
    const updatedMappings = await db.table('tenant_external_entity_mappings')
      .where({
        integration_type: 'ninjaone',
        alga_entity_type: 'asset',
        external_entity_id: String(device.id),
      })
      .whereNull('deleted_at')
      .update({
        sync_status: 'synced',
        last_synced_at: now,
        metadata: {
          deviceName: device.displayName || device.systemName,
          nodeClass: device.nodeClass,
        },
        updated_at: now,
      });

    if (options?.ensureMapping && !updatedMappings) {
      await db.table('tenant_external_entity_mappings').insert({
        id: trx.raw('gen_random_uuid()'),
        tenant: this.tenantId,
        integration_type: 'ninjaone',
        alga_entity_type: 'asset',
        alga_entity_id: assetId,
        external_entity_id: String(device.id),
        external_realm_id: String(device.organizationId),
        sync_status: 'synced',
        last_synced_at: now,
        metadata: {
          deviceName: device.displayName || device.systemName,
          nodeClass: device.nodeClass,
        },
        created_at: now,
        updated_at: now,
      });
    }

    // Create asset history record (only if we have an audit user)
    if (this.auditUserId) {
      await db.table('asset_history').insert({
        tenant: this.tenantId,
        asset_id: assetId,
        changed_by: this.auditUserId,
        change_type: 'updated',
        changes: {
          source: 'ninjaone_sync',
          device_id: device.id,
          integration_id: this.integrationId,
        },
        changed_at: now,
      });
    }

    logger.debug('Updated asset from NinjaOne device', {
      tenantId: this.tenantId,
      assetId,
      deviceId: device.id,
    });

    return asset as Asset;
  }

  /**
   * Update an existing asset from NinjaOne device
   */
  private async updateExistingAsset(
    assetId: string,
    device: NinjaOneDeviceDetail,
    mapping: RmmOrganizationMapping
  ): Promise<Asset> {
    const asset = await withTransaction(this.knex!, async (trx: Knex.Transaction) =>
      this.updateExistingAssetInTransaction(trx, assetId, device, mapping)
    );

    // Emit device updated event
    await this.emitDeviceUpdatedEvent(asset, device);

    return asset;
  }

  /**
   * Update only the last_seen_at timestamp
   */
  private async updateAssetLastSeen(
    assetId: string,
    device: NinjaOneDeviceDetail
  ): Promise<void> {
    const now = new Date().toISOString();

    await tenantDb(this.knex!, this.tenantId).table('assets')
      .where({ asset_id: assetId })
      .update({
        agent_status: device.offline ? 'offline' : 'online',
        last_seen_at: unixTimestampToIso(device.lastContact),
        last_rmm_sync_at: now,
        updated_at: now,
      });
  }

  /**
   * Handle deleted devices (mark as inactive)
   */
  private async handleDeletedDevices(
    mappings: RmmOrganizationMapping[]
  ): Promise<number> {
    let deletedCount = 0;

    for (const mapping of mappings) {
      // Get all NinjaOne device IDs for this org
      const devices = await this.client!.getDevicesByOrganization(
        parseInt(mapping.external_organization_id, 10)
      );
      const ninjaDeviceIds = new Set(devices.map(d => String(d.id)));

      // Find Alga assets that no longer exist in NinjaOne
      const existingMappings = await tenantDb(this.knex!, this.tenantId).table('tenant_external_entity_mappings')
        .where({
          integration_type: 'ninjaone',
          alga_entity_type: 'asset',
          external_realm_id: mapping.external_organization_id,
        })
        .select('alga_entity_id', 'external_entity_id');

      for (const existingMapping of existingMappings) {
        if (!ninjaDeviceIds.has(existingMapping.external_entity_id)) {
          // Device no longer exists in NinjaOne
          await this.markAssetAsDeleted(existingMapping.alga_entity_id);
          deletedCount++;

          // Emit device deleted event
          await this.emitDeviceDeletedEvent(existingMapping.alga_entity_id, existingMapping.external_entity_id);
        }
      }
    }

    return deletedCount;
  }

  /**
   * Mark an asset as deleted/inactive
   */
  private async markAssetAsDeleted(assetId: string): Promise<void> {
    const now = new Date().toISOString();

    await withTransaction(this.knex!, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, this.tenantId);
      // FR-B6: a deleted/tombstoned device is retired; connectivity lives in
      // agent_status.
      await db.table('assets')
        .where({ asset_id: assetId })
        .update({
          status: 'retired',
          agent_status: 'offline',
          updated_at: now,
        });

      // Update mapping status
      await db.table('tenant_external_entity_mappings')
        .where({
          integration_type: 'ninjaone',
          alga_entity_id: assetId,
        })
        .update({
          sync_status: 'error',
          metadata: { deleted: true, deletedAt: now },
          updated_at: now,
        });

      // Create history record (only if we have an audit user)
      if (this.auditUserId) {
        await db.table('asset_history').insert({
          tenant: this.tenantId,
          asset_id: assetId,
          changed_by: this.auditUserId,
          change_type: 'updated',
          changes: {
            source: 'ninjaone_sync',
            reason: 'device_deleted_in_rmm',
            integration_id: this.integrationId,
          },
          changed_at: now,
        });
      }
    });

    logger.info('Marked asset as deleted (device removed from NinjaOne)', {
      tenantId: this.tenantId,
      assetId,
    });
  }

  /**
   * Find asset by NinjaOne device ID
   */
  private async findAssetByDeviceId(deviceId: number): Promise<{
    alga_entity_id: string;
    external_entity_id: string;
  } | null> {
    const knex = this.knex!;
    const db = tenantDb(knex, this.tenantId);
    const query = db.table('tenant_external_entity_mappings as m');
    db.tenantJoin(query, 'assets as a', 'a.tenant', 'm.tenant', {
      on(join) {
        // alga_entity_id is stored as string; assets.asset_id is UUID.
        // Compare as text to avoid varchar=uuid operator errors.
        join.andOn(knex.raw('a.asset_id::text = m.alga_entity_id'));
      },
    });
    const mapping = await query
      .where({
        'm.integration_type': 'ninjaone',
        'm.alga_entity_type': 'asset',
        'm.external_entity_id': String(deviceId),
      })
      .whereNull('m.deleted_at')
      .select('m.alga_entity_id as alga_entity_id', 'm.external_entity_id as external_entity_id')
      .first<{ alga_entity_id: string; external_entity_id: string }>();

    return mapping || null;
  }

  /**
   * Get asset by ID
   */
  private async getAssetById(assetId: string): Promise<Asset | null> {
    const asset = await tenantDb(this.knex!, this.tenantId).table('assets')
      .where({ asset_id: assetId })
      .first();
    return asset || null;
  }

  /**
   * Get organization mappings
   */
  private async getOrganizationMappings(
    organizationIds?: number[]
  ): Promise<RmmOrganizationMapping[]> {
    const query = tenantDb(this.knex!, this.tenantId).table('rmm_organization_mappings')
      .where({
        integration_id: this.integrationId,
        auto_sync_assets: true,
      })
      .whereNotNull('client_id');

    if (organizationIds && organizationIds.length > 0) {
      query.whereIn('external_organization_id', organizationIds.map(String));
    }

    return await query;
  }

  /**
   * Update organization mapping last synced timestamp
   */
  private async updateOrganizationMappingLastSynced(mappingId: string): Promise<void> {
    await tenantDb(this.knex!, this.tenantId).table('rmm_organization_mappings')
      .where({ mapping_id: mappingId })
      .update({ last_synced_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  }

  /**
   * Update sync status in integration record
   */
  private async updateSyncStatus(status: RmmSyncStatus, errorMessage?: string): Promise<void> {
    const updateData: Partial<RmmIntegration> = {
      sync_status: status,
      updated_at: new Date().toISOString(),
    };

    if (errorMessage) {
      updateData.sync_error = errorMessage;
    } else if (status === 'completed' || status === 'syncing') {
      updateData.sync_error = undefined;
    }

    await tenantDb(this.knex!, this.tenantId).table('rmm_integrations')
      .where({ integration_id: this.integrationId })
      .update(updateData);
  }

  /**
   * Update integration after sync completes
   */
  private async updateIntegrationAfterSync(
    result: RmmSyncResult,
    isIncremental = false
  ): Promise<void> {
    const now = new Date().toISOString();
    const updateData: Partial<RmmIntegration> = {
      sync_status: result.success ? 'completed' : 'error',
      updated_at: now,
    };

    if (isIncremental) {
      updateData.last_incremental_sync_at = now;
    } else {
      updateData.last_full_sync_at = now;
    }

    if (result.errors && result.errors.length > 0) {
      updateData.sync_error = result.errors.slice(0, 5).join('; ');
    } else {
      updateData.sync_error = undefined;
    }

    await tenantDb(this.knex!, this.tenantId).table('rmm_integrations')
      .where({ integration_id: this.integrationId })
      .update(updateData);
  }

  // Event emission methods
  private async emitSyncStartedEvent(syncType: 'full' | 'incremental'): Promise<void> {
    try {
      const eventType = 'RMM_SYNC_STARTED';
      await getRedisStreamClient().publishEvent({
        event_id: uuidv4(),
        event_name: eventType,
        event_type: eventType,
        tenant: this.tenantId,
        timestamp: new Date().toISOString(),
        payload: {
          integration_id: this.integrationId,
          provider: 'ninjaone',
          sync_type: syncType,
          started_at: new Date().toISOString(),
        },
      });
    } catch (error) {
      logger.warn('Failed to emit sync started event', { error: extractErrorInfo(error) });
    }
  }

  private async emitSyncCompletedEvent(result: RmmSyncResult): Promise<void> {
    try {
      const eventType = 'RMM_SYNC_COMPLETED';
      await getRedisStreamClient().publishEvent({
        event_id: uuidv4(),
        event_name: eventType,
        event_type: eventType,
        tenant: this.tenantId,
        timestamp: new Date().toISOString(),
        payload: {
          integration_id: this.integrationId,
          provider: 'ninjaone',
          sync_type: result.sync_type,
          items_processed: result.items_processed,
          items_created: result.items_created,
          items_updated: result.items_updated,
          items_deleted: result.items_deleted,
          items_failed: result.items_failed,
          completed_at: result.completed_at,
        },
      });
    } catch (error) {
      logger.warn('Failed to emit sync completed event', { error: extractErrorInfo(error) });
    }
  }

  private async emitSyncFailedEvent(errorMessage: string): Promise<void> {
    try {
      const eventType = 'RMM_SYNC_FAILED';
      await getRedisStreamClient().publishEvent({
        event_id: uuidv4(),
        event_name: eventType,
        event_type: eventType,
        tenant: this.tenantId,
        timestamp: new Date().toISOString(),
        payload: {
          integration_id: this.integrationId,
          provider: 'ninjaone',
          error: errorMessage,
          failed_at: new Date().toISOString(),
        },
      });
    } catch (error) {
      logger.warn('Failed to emit sync failed event', { error: extractErrorInfo(error) });
    }
  }

  private async publishIntegrationSyncStartedWorkflowEvent(params: {
    syncId: string;
    scope: string;
    startedAt: string;
    initiatedByUserId?: string;
  }): Promise<void> {
    try {
      const ctx = {
        tenantId: this.tenantId,
        actor: params.initiatedByUserId
          ? ({ actorType: 'USER', actorUserId: params.initiatedByUserId } as const)
          : ({ actorType: 'SYSTEM' } as const),
        correlationId: params.syncId,
      };

      await publishWorkflowEvent({
        eventType: 'INTEGRATION_SYNC_STARTED',
        payload: buildIntegrationSyncStartedPayload({
          integrationId: this.integrationId,
          provider: 'ninjaone',
          syncId: params.syncId,
          scope: params.scope,
          initiatedByUserId: params.initiatedByUserId,
          startedAt: params.startedAt,
        }),
        ctx,
        idempotencyKey: `integration_sync_started:${this.tenantId}:${this.integrationId}:${params.syncId}`,
      });
    } catch (error) {
      logger.warn('Failed to publish workflow INTEGRATION_SYNC_STARTED event', {
        error: extractErrorInfo(error),
      });
    }
  }

  private async publishIntegrationSyncCompletedWorkflowEvent(params: {
    syncId: string;
    startedAt: string;
    completedAt?: string;
    durationMs?: number;
    created?: number;
    updated?: number;
    deleted?: number;
    skipped?: number;
    warnings?: string[];
  }): Promise<void> {
    try {
      const summary =
        params.created !== undefined ||
        params.updated !== undefined ||
        params.deleted !== undefined ||
        params.skipped !== undefined
          ? {
              created: params.created,
              updated: params.updated,
              deleted: params.deleted,
              skipped: params.skipped,
            }
          : undefined;

      await publishWorkflowEvent({
        eventType: 'INTEGRATION_SYNC_COMPLETED',
        payload: buildIntegrationSyncCompletedPayload({
          integrationId: this.integrationId,
          provider: 'ninjaone',
          syncId: params.syncId,
          startedAt: params.startedAt,
          completedAt: params.completedAt,
          durationMs: params.durationMs,
          summary,
          warnings: params.warnings,
        }),
        ctx: {
          tenantId: this.tenantId,
          actor: { actorType: 'SYSTEM' },
          correlationId: params.syncId,
        },
        idempotencyKey: `integration_sync_completed:${this.tenantId}:${this.integrationId}:${params.syncId}`,
      });
    } catch (error) {
      logger.warn('Failed to publish workflow INTEGRATION_SYNC_COMPLETED event', {
        error: extractErrorInfo(error),
      });
    }
  }

  private async publishIntegrationSyncFailedWorkflowEvent(params: {
    syncId: string;
    startedAt: string;
    failedAt?: string;
    durationMs?: number;
    errorCode?: string;
    errorMessage: string;
    retryable?: boolean;
  }): Promise<void> {
    try {
      await publishWorkflowEvent({
        eventType: 'INTEGRATION_SYNC_FAILED',
        payload: buildIntegrationSyncFailedPayload({
          integrationId: this.integrationId,
          provider: 'ninjaone',
          syncId: params.syncId,
          startedAt: params.startedAt,
          failedAt: params.failedAt,
          durationMs: params.durationMs,
          errorCode: params.errorCode,
          errorMessage: params.errorMessage,
          retryable: params.retryable,
        }),
        ctx: {
          tenantId: this.tenantId,
          actor: { actorType: 'SYSTEM' },
          correlationId: params.syncId,
        },
        idempotencyKey: `integration_sync_failed:${this.tenantId}:${this.integrationId}:${params.syncId}`,
      });
    } catch (error) {
      logger.warn('Failed to publish workflow INTEGRATION_SYNC_FAILED event', {
        error: extractErrorInfo(error),
      });
    }
  }

  private async emitDeviceCreatedEvent(asset: Asset, device: NinjaOneDeviceDetail): Promise<void> {
    try {
      const eventType = 'RMM_DEVICE_CREATED';
      await getRedisStreamClient().publishEvent({
        event_id: uuidv4(),
        event_name: eventType,
        event_type: eventType,
        tenant: this.tenantId,
        timestamp: new Date().toISOString(),
        payload: {
          asset_id: asset.asset_id,
          device_id: String(device.id),
          device_name: device.displayName || device.systemName,
          provider: 'ninjaone',
          created_at: new Date().toISOString(),
        },
      });
    } catch (error) {
      logger.warn('Failed to emit device created event', { error: extractErrorInfo(error) });
    }
  }

  private async emitDeviceUpdatedEvent(asset: Asset, device: NinjaOneDeviceDetail): Promise<void> {
    try {
      const eventType = 'RMM_DEVICE_UPDATED';
      await getRedisStreamClient().publishEvent({
        event_id: uuidv4(),
        event_name: eventType,
        event_type: eventType,
        tenant: this.tenantId,
        timestamp: new Date().toISOString(),
        payload: {
          asset_id: asset.asset_id,
          device_id: String(device.id),
          device_name: device.displayName || device.systemName,
          provider: 'ninjaone',
          updated_at: new Date().toISOString(),
        },
      });
    } catch (error) {
      logger.warn('Failed to emit device updated event', { error: extractErrorInfo(error) });
    }
  }

  private async emitDeviceDeletedEvent(assetId: string, deviceId: string): Promise<void> {
    try {
      const eventType = 'RMM_DEVICE_DELETED';
      await getRedisStreamClient().publishEvent({
        event_id: uuidv4(),
        event_name: eventType,
        event_type: eventType,
        tenant: this.tenantId,
        timestamp: new Date().toISOString(),
        payload: {
          asset_id: assetId,
          device_id: deviceId,
          provider: 'ninjaone',
          deleted_at: new Date().toISOString(),
        },
      });
    } catch (error) {
      logger.warn('Failed to emit device deleted event', { error: extractErrorInfo(error) });
    }
  }
}

/**
 * Factory function to create a sync engine instance
 */
export async function createSyncEngine(
  tenantId: string,
  integrationId: string
): Promise<NinjaOneSyncEngine> {
  return new NinjaOneSyncEngine(tenantId, integrationId);
}

/**
 * Run a full sync for a tenant/integration
 */
export async function runFullSync(
  tenantId: string,
  integrationId: string,
  options?: SyncOptions
): Promise<RmmSyncResult> {
  const engine = new NinjaOneSyncEngine(tenantId, integrationId);
  return engine.runFullSync(options);
}

/**
 * Run an incremental sync for a tenant/integration
 */
export async function runIncrementalSync(
  tenantId: string,
  integrationId: string,
  since: Date,
  options?: SyncOptions
): Promise<RmmSyncResult> {
  const engine = new NinjaOneSyncEngine(tenantId, integrationId);
  return engine.runIncrementalSync(since, options);
}

/**
 * Sync a single device by NinjaOne device ID
 */
export async function syncSingleDevice(
  tenantId: string,
  integrationId: string,
  deviceId: number
): Promise<Asset> {
  const engine = new NinjaOneSyncEngine(tenantId, integrationId);
  return engine.syncDevice(deviceId);
}

/**
 * Sync a single device by Alga asset ID
 * Used for on-demand refresh from the asset detail page
 * @see ee/docs/plans/asset-detail-view-enhancement.md §1.3.2
 */
export async function syncSingleDeviceByAssetId(
  tenantId: string,
  assetId: string
): Promise<Asset> {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenantId);

  // Look up the asset to get rmm_device_id and integration info
  const asset = await db.table('assets')
    .where({ asset_id: assetId })
    .first();

  if (!asset) {
    throw new Error('Asset not found');
  }

  if (asset.rmm_provider !== 'ninjaone' || !asset.rmm_device_id) {
    throw new Error('Asset is not managed by NinjaOne');
  }

  // Find the integration for this tenant
  const integration = await db.table('rmm_integrations')
    .where({
      provider: 'ninjaone',
      is_active: true,
    })
    .first();

  if (!integration) {
    throw new Error('No active NinjaOne integration found');
  }

  const engine = new NinjaOneSyncEngine(tenantId, integration.integration_id);
  return engine.syncDevice(parseInt(asset.rmm_device_id, 10));
}
