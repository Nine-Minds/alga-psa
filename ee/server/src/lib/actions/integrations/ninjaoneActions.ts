'use server';

/**
 * NinjaOne Server Actions
 *
 * Server-side actions for NinjaOne RMM integration management.
 * These actions handle connection status, organization sync, and integration settings.
 */

import { authorizeRmmMappingUpdate, RmmOrganizationMappingNotFoundError } from '@alga-psa/integrations/lib/rmm/mappingAuthorization';
import logger from '@alga-psa/core/logger';
import type { Knex } from 'knex';
import { moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import { resolveMappingBillingProfileId } from '@alga-psa/shared/rmm/mappingBillingProfile';
import { isRmmContactAssignmentMode } from '@alga-psa/shared/rmm/userMatching';
import axios from 'axios';
import crypto from 'crypto';
import fs from 'fs';
import { revalidatePath } from 'next/cache';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { isMspPrincipalUserType, TIER_FEATURES } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { createTenantKnex } from '@/lib/db';
import { auditLog } from '@/lib/logging/auditLog';
import { publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import {
  isOperationClosed,
  isRmmAssetAccessible,
  OPERATION_CLOSED_MESSAGE,
} from '@alga-psa/integrations/lib/rmm/assetRmmApi';
import { createNinjaOneClient, disconnectNinjaOne } from '../../integrations/ninjaone';
import {
  isNinjaOneWebhookSetupRequired,
  safeParseSettings,
} from '@alga-psa/integrations/lib/rmm/rmmIntegrationStatus';
import { removeNinjaOneWebhook } from '../../integrations/ninjaone/webhooks/webhookRegistration';
import { cancelNinjaOneProactiveRefresh } from '../../integrations/ninjaone/proactiveRefresh';
import type { SyncOptions } from '../../integrations/ninjaone/sync/syncEngine';
import { getNinjaOneSyncStrategy } from '../../integrations/ninjaone/sync/syncStrategy';
import {
  RmmConnectionStatus,
  RmmIntegration,
  RmmOrganizationMapping,
  RmmSyncResult,
  RmmAlert,
} from '../../../interfaces/rmm.interfaces';
import { Asset } from '@/interfaces/asset.interfaces';
import {
  NINJAONE_REGIONS,
  NinjaOneRegion,
  NinjaOneOAuthCredentials,
} from '../../../interfaces/ninjaone.interfaces';
import { buildIntegrationDisconnectedPayload } from '@alga-psa/workflow-streams';
import {
  RMM_INVENTORY_SYNC_JOB,
  annotateInventorySyncLiveness,
  isInventorySyncRunningFresh,
  inventorySyncSettingsPatch,
  readInventorySyncSettings,
  type RmmInventorySyncKind,
  type RmmInventorySyncSettings,
} from '@alga-psa/shared/rmm/inventorySync';

// Secret names for NinjaOne credentials
const NINJAONE_CREDENTIALS_SECRET = 'ninjaone_credentials';
const NINJAONE_CLIENT_ID_SECRET = 'ninjaone_client_id';
const NINJAONE_CLIENT_SECRET_SECRET = 'ninjaone_client_secret';
const NINJAONE_SCOPES = 'monitoring management offline_access';

// Path to ngrok URL file (written by ngrok-sync container)
const NGROK_URL_FILE = '/app/ngrok/url';

const readNgrokUrl = () => {
  try {
    if (fs.existsSync(NGROK_URL_FILE)) {
      const ngrokUrl = fs.readFileSync(NGROK_URL_FILE, 'utf-8').trim();
      if (ngrokUrl) {
        return ngrokUrl;
      }
    }
  } catch {
    // Ignore file read errors, fall back to env vars
  }
  return null;
};

// Redirect URI - priority: NINJAONE_REDIRECT_URI, ngrok file, NEXTAUTH_URL
const getRedirectUri = () => {
  if (process.env.NINJAONE_REDIRECT_URI) {
    return process.env.NINJAONE_REDIRECT_URI;
  }

  const ngrokUrl = readNgrokUrl();
  if (ngrokUrl) {
    return `${ngrokUrl}/api/integrations/ninjaone/callback`;
  }

  const baseUrl = process.env.NEXTAUTH_URL || process.env.APP_BASE_URL || 'http://localhost:3000';
  return `${baseUrl}/api/integrations/ninjaone/callback`;
};

function withAdvancedAssetsAccess<TArgs extends unknown[], TResult>(
  handler: (user: any, context: { tenant: string }, ...args: TArgs) => Promise<TResult>,
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    if (!isMspPrincipalUserType(user.user_type)) {
      throw new Error('NinjaOne integration actions are restricted to MSP users.');
    }
    await assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS);
    return handler(user, context as { tenant: string }, ...args);
  });
}

/**
 * Extract safe error info for logging (avoids circular reference issues with axios errors)
 */
function extractErrorInfo(error: unknown): object {
  if (axios.isAxiosError(error)) {
    return {
      message: error.message,
      code: error.code,
      status: error.response?.status,
      statusText: error.response?.statusText,
      data: error.response?.data,
      url: error.config?.url,
    };
  }
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
    };
  }
  return { message: String(error) };
}

function ninjaOneActionErrorMessage(error: unknown, fallback: string): string {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;

    if (!status) {
      return 'Unable to reach NinjaOne. Check the selected region and try again.';
    }

    if (status === 400) {
      return 'NinjaOne rejected the request. Check the integration settings and try again.';
    }

    if (status === 401) {
      return 'NinjaOne credentials are invalid or expired. Reconnect the integration.';
    }

    if (status === 403) {
      return 'The connected NinjaOne account does not have permission for this operation.';
    }

    if (status === 404) {
      return 'The requested NinjaOne resource was not found. Refresh the integration and try again.';
    }

    if (status === 429) {
      return 'NinjaOne rate limit reached. Please try again later.';
    }

    if (status >= 500) {
      return 'NinjaOne is temporarily unavailable. Please try again later.';
    }

    return fallback;
  }

  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '';

  if (!message) {
    return fallback;
  }

  if (message.startsWith('Insufficient permissions')) {
    return 'You do not have permission to perform this NinjaOne action.';
  }

  if (message === 'Client ID is required' || message === 'Client secret is required') {
    return message;
  }

  if (message === 'NinjaOne integration not configured' || message === 'No active NinjaOne integration found') {
    return 'NinjaOne is not connected. Connect the integration before running this action.';
  }

  if (message.includes('client ID not configured')) {
    return 'NinjaOne client ID is not configured. Save the client ID before starting OAuth.';
  }

  if (message.includes('client credentials not configured')) {
    return 'NinjaOne client credentials are not configured. Save the client ID and client secret before continuing.';
  }

  if (
    message === 'No refresh token available' ||
    message === 'NinjaOne reconnect required' ||
    message.includes('requires reconnection')
  ) {
    return 'NinjaOne needs to be reconnected before this action can continue.';
  }

  if (message.startsWith('Invalid region:')) {
    return 'Selected NinjaOne region is not supported.';
  }

  if (message === 'Asset not found') {
    return 'Asset not found. It may have been deleted or moved.';
  }

  if (message === 'Permission denied: Cannot update assets') {
    return 'You do not have permission to perform this NinjaOne action.';
  }

  if (message === 'Asset is not managed by NinjaOne') {
    return 'This asset is not managed by NinjaOne.';
  }

  if (message === 'Alert not found') {
    return 'Alert not found. It may have already been cleared.';
  }

  if (message === 'Sync is already in progress') {
    return 'A NinjaOne sync is already in progress. Please wait for it to finish.';
  }

  if (message.startsWith('No client mapping found for organization')) {
    return 'One or more NinjaOne organizations must be mapped to clients before devices can sync.';
  }

  if (message.startsWith('Invalid device ID:')) {
    return 'One or more selected assets has an invalid NinjaOne device ID.';
  }

  if (
    message === 'Software inventory only available for workstations and servers' ||
    message === 'Patch status only available for workstations and servers'
  ) {
    return message;
  }

  return fallback;
}

/**
 * Save NinjaOne API credentials for a tenant
 * These credentials are used for OAuth authentication with NinjaOne
 */
export const saveNinjaOneCredentials = withAdvancedAssetsAccess(async (
  user,
  { tenant },
  clientId: string,
  clientSecret: string
): Promise<{ success: boolean; error?: string }> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to update NinjaOne settings');
    }

    // Validate inputs
    if (!clientId || !clientId.trim()) {
      throw new Error('Client ID is required');
    }
    if (!clientSecret || !clientSecret.trim()) {
      throw new Error('Client secret is required');
    }

    // Store credentials in tenant secrets
    const secretProvider = await getSecretProviderInstance();
    await secretProvider.setTenantSecret(tenant, NINJAONE_CLIENT_ID_SECRET, clientId.trim());
    await secretProvider.setTenantSecret(tenant, NINJAONE_CLIENT_SECRET_SECRET, clientSecret.trim());

    logger.info('[NinjaOneActions] Successfully saved NinjaOne credentials', { tenant });
    revalidatePath('/msp/settings');

    return { success: true };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to save NinjaOne credentials.');
    logger.error('[NinjaOneActions] Error saving NinjaOne credentials:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Get the status of stored NinjaOne credentials
 * Returns whether credentials exist and a masked version of the secret
 */
export const getNinjaOneCredentialsStatus = withAdvancedAssetsAccess(async (user, { tenant }): Promise<{
  hasCredentials: boolean;
  clientId?: string;
  clientSecretMasked?: string;
}> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'settings', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view NinjaOne settings');
    }

    const secretProvider = await getSecretProviderInstance();
    const clientId = await secretProvider.getTenantSecret(tenant, NINJAONE_CLIENT_ID_SECRET);
    const clientSecret = await secretProvider.getTenantSecret(tenant, NINJAONE_CLIENT_SECRET_SECRET);

    if (!clientId || !clientSecret) {
      return { hasCredentials: false };
    }

    // Mask the client secret - show only last 4 characters
    const maskedSecret = clientSecret.length > 4
      ? '•'.repeat(clientSecret.length - 4) + clientSecret.slice(-4)
      : '•'.repeat(clientSecret.length);

    return {
      hasCredentials: true,
      clientId,
      clientSecretMasked: maskedSecret,
    };
  } catch (error) {
    logger.error('[NinjaOneActions] Error getting NinjaOne credentials status:', extractErrorInfo(error));
    return { hasCredentials: false };
  }
});

/**
 * Clear NinjaOne API credentials for a tenant
 */
export const clearNinjaOneCredentials = withAdvancedAssetsAccess(async (user, { tenant }): Promise<{ success: boolean; error?: string }> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to update NinjaOne settings');
    }

    const secretProvider = await getSecretProviderInstance();
    await secretProvider.deleteTenantSecret(tenant, NINJAONE_CLIENT_ID_SECRET);
    await secretProvider.deleteTenantSecret(tenant, NINJAONE_CLIENT_SECRET_SECRET);

    logger.info('[NinjaOneActions] Successfully cleared NinjaOne credentials', { tenant });
    revalidatePath('/msp/settings');

    return { success: true };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to clear NinjaOne credentials.');
    logger.error('[NinjaOneActions] Error clearing NinjaOne credentials:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Get the current NinjaOne connection status
 */
export const getNinjaOneConnectionStatus = withAdvancedAssetsAccess(async (user, { tenant }): Promise<RmmConnectionStatus> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'settings', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view NinjaOne settings');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get integration record
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      return {
        provider: 'ninjaone',
        is_connected: false,
        is_active: false,
      };
    }

    // Check if we have valid credentials
    const secretProvider = await getSecretProviderInstance();
    const credentialsJson = await secretProvider.getTenantSecret(tenant, NINJAONE_CREDENTIALS_SECRET);
    const hasCredentials = !!credentialsJson;

    // Get organization and device counts
    const orgCount = await db.table('rmm_organization_mappings')
      .where('integration_id', integration.integration_id)
      .count('mapping_id as count')
      .first();

    // Get active alert count
    const alertCount = await db.table('rmm_alerts')
      .where({ integration_id: integration.integration_id, status: 'active' })
      .count('alert_id as count')
      .first();

    // The proactive token-refresh job marks the token lifecycle 'reconnect_required'
    // when the OAuth refresh permanently fails (e.g. invalid_token). Credentials are
    // still stored (is_connected true), so surface this so the UI can prompt re-auth.
    const tokenLifecycleStatus = (integration as { settings?: { tokenLifecycle?: { status?: string } } })
      ?.settings?.tokenLifecycle?.status;
    const reconnectRequired = tokenLifecycleStatus === 'reconnect_required';

    const rawSettings: unknown = integration.settings;
    const settings = (typeof rawSettings === 'string' ? safeParseSettings(rawSettings) : rawSettings) ?? {};
    const webhookSetupRequired =
      integration.is_active && isNinjaOneWebhookSetupRequired(settings as Record<string, unknown>);

    return {
      provider: 'ninjaone',
      is_connected: hasCredentials && integration.is_active,
      is_active: integration.is_active,
      reconnect_required: reconnectRequired,
      webhook_setup_required: webhookSetupRequired,
      instance_url: integration.instance_url || undefined,
      connected_at: integration.connected_at || undefined,
      last_sync_at: integration.last_sync_at || undefined,
      sync_status: integration.sync_status as RmmConnectionStatus['sync_status'],
      sync_error: integration.sync_error || undefined,
      organization_count: Number(orgCount?.count) || 0,
      active_alert_count: Number(alertCount?.count) || 0,
    };
  } catch (error) {
    logger.error('[NinjaOneActions] Error getting connection status:', extractErrorInfo(error));
    return {
      provider: 'ninjaone',
      is_connected: false,
      is_active: false,
    };
  }
});

/**
 * Disconnect NinjaOne integration
 */
export const disconnectNinjaOneIntegration = withAdvancedAssetsAccess(async (user, { tenant }): Promise<{ success: boolean; error?: string }> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to disconnect NinjaOne');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // 1. Try to remove webhook from NinjaOne before clearing credentials
    // This is best-effort - we proceed even if it fails
    try {
      const client = await createNinjaOneClient(tenant);
      const webhookResult = await removeNinjaOneWebhook(client, tenant);
      if (webhookResult.success) {
        logger.info('[NinjaOneActions] Successfully removed webhook from NinjaOne', { tenant });
      } else {
        logger.warn('[NinjaOneActions] Failed to remove webhook (may not exist)', {
          tenant,
          error: webhookResult.error
        });
      }
    } catch (webhookError) {
      // Log but don't fail - webhook may already be removed or credentials may be invalid
      logger.warn('[NinjaOneActions] Error removing webhook during disconnect', {
        tenant,
        error: extractErrorInfo(webhookError),
      });
    }

    // 2. Load the integration row and stop its lifecycle workflow before mutating secrets.
    let existingIntegration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first();

    if (existingIntegration?.integration_id) {
      await cancelNinjaOneProactiveRefresh(
        tenant,
        existingIntegration.integration_id,
        'disconnect'
      );

      existingIntegration = await db.table('rmm_integrations')
        .where('provider', 'ninjaone')
        .first();
    }

    // 3. Remove OAuth token credentials from secret storage
    await disconnectNinjaOne(tenant);

    // 4. Remove client credentials (client ID and secret) from secret storage
    const secretProvider = await getSecretProviderInstance();
    await secretProvider.deleteTenantSecret(tenant, NINJAONE_CLIENT_ID_SECRET);
    await secretProvider.deleteTenantSecret(tenant, NINJAONE_CLIENT_SECRET_SECRET);
    logger.info('[NinjaOneActions] Cleared NinjaOne client credentials', { tenant });

    // 5. Update integration record (clear webhook-related settings)
    if (existingIntegration) {
      // Parse existing settings - handle both string and object cases
      let settings: Record<string, any> = {};
      if (existingIntegration.settings) {
        if (typeof existingIntegration.settings === 'string') {
          try {
            settings = JSON.parse(existingIntegration.settings);
          } catch (e) {
            logger.warn('[NinjaOneActions] Failed to parse existing settings during disconnect, using empty object:', e);
            settings = {};
          }
        } else if (typeof existingIntegration.settings === 'object') {
          settings = existingIntegration.settings as Record<string, any>;
        }
      }

      // Remove webhook-related settings
      delete settings.webhookSecret;
      delete settings.webhookRegisteredAt;

      await db.table('rmm_integrations')
        .where('provider', 'ninjaone')
        .update({
          is_active: false,
          sync_status: 'pending',
          sync_error: null,
          settings: JSON.stringify(settings),
          updated_at: knex.fn.now(),
        });

      // Now that the integration is inactive, converge polling jobs so the
      // recurring alert reconciliation is cancelled immediately rather than
      // waiting for the periodic reconciler tick.
      try {
        const { reconcileRmmPollingSchedules } = await import(
          '@alga-psa/jobs/handlers/rmmAlertPollingHandlers'
        );
        const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
        await reconcileRmmPollingSchedules(await initializeJobRunner());
      } catch (scheduleError) {
        logger.warn('[NinjaOneActions] Failed to converge polling schedules on disconnect', {
          tenant,
          error: extractErrorInfo(scheduleError),
        });
      }
    }

    // Emit workflow v2 integration disconnected event (best-effort)
    if (existingIntegration?.integration_id) {
      const disconnectedAt = new Date().toISOString();
      try {
        await publishWorkflowEvent({
          eventType: 'INTEGRATION_DISCONNECTED',
          payload: buildIntegrationDisconnectedPayload({
            integrationId: existingIntegration.integration_id,
            provider: 'ninjaone',
            connectionId: existingIntegration.integration_id,
            disconnectedAt,
            disconnectedByUserId: user.user_id,
            reason: 'user_requested',
          }),
          ctx: {
            tenantId: tenant,
            actor: { actorType: 'USER', actorUserId: user.user_id },
            occurredAt: disconnectedAt,
          },
          idempotencyKey: `integration_disconnected:${tenant}:${existingIntegration.integration_id}:${disconnectedAt}`,
        });
      } catch (publishError) {
        logger.warn('[NinjaOneActions] Failed to publish workflow INTEGRATION_DISCONNECTED event', {
          tenant,
          error: extractErrorInfo(publishError),
        });
      }
    }

    logger.info('[NinjaOneActions] Successfully disconnected NinjaOne', { tenant });
    revalidatePath('/msp/settings');

    return { success: true };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to disconnect NinjaOne.');
    logger.error('[NinjaOneActions] Error disconnecting NinjaOne:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Test the NinjaOne connection
 */
export const testNinjaOneConnection = withAdvancedAssetsAccess(async (user, { tenant }): Promise<{ success: boolean; error?: string }> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'settings', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to test NinjaOne connection');
    }

    // Create client and test connection
    const client = await createNinjaOneClient(tenant);
    const isConnected = await client.testConnection();

    if (!isConnected) {
      return { success: false, error: 'Unable to connect to NinjaOne. Verify the credentials and selected region.' };
    }

    return { success: true };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to test the NinjaOne connection.');
    logger.error('[NinjaOneActions] Error testing NinjaOne connection:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Sync organizations from NinjaOne
 */
export const syncNinjaOneOrganizations = withAdvancedAssetsAccess(async (user, { tenant }): Promise<RmmSyncResult> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to sync NinjaOne organizations');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get integration
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      throw new Error('NinjaOne integration not configured');
    }

    const strategy = getNinjaOneSyncStrategy();
    const result = await strategy.syncOrganizations({
      tenantId: tenant,
      integrationId: integration.integration_id,
      performedBy: user.user_id,
    });

    revalidatePath('/msp/settings');

    return result;
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to sync NinjaOne organizations.');
    logger.error('[NinjaOneActions] Error syncing organizations:', extractErrorInfo(error));

    // Try to update sync status to error
    try {
      const { knex } = await createTenantKnex();
      const db = tenantDb(knex, tenant);
      await db.table('rmm_integrations')
        .where('provider', 'ninjaone')
        .update({
          sync_status: 'error',
          sync_error: errorMessage,
          updated_at: knex.fn.now(),
        });
    } catch (updateError) {
      // Ignore update errors
    }

    return {
      success: false,
      provider: 'ninjaone',
      sync_type: 'organizations',
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      items_processed: 0,
      items_created: 0,
      items_updated: 0,
      items_failed: 1,
      errors: [errorMessage],
    };
  }
});

/**
 * Get organization mappings
 */
export const getNinjaOneOrganizationMappings = withAdvancedAssetsAccess(async (user, { tenant }): Promise<RmmOrganizationMapping[]> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'settings', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view NinjaOne organizations');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get integration
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      return [];
    }

    // Get mappings with company names
    const mappingsQuery = db.table('rmm_organization_mappings as rom');
    db.tenantJoin(mappingsQuery, 'clients as c', 'c.client_id', 'rom.client_id', { type: 'left' });
    type OrganizationMappingRow = Omit<RmmOrganizationMapping, 'metadata'> & {
      metadata?: string | Record<string, unknown> | null;
    };
    const mappings = (await mappingsQuery
      .where('rom.integration_id', integration.integration_id)
      .select(
        'rom.*',
        'c.client_name as company_name'
      )
      .orderBy('rom.external_organization_name')) as unknown as OrganizationMappingRow[];

    return mappings.map((m): RmmOrganizationMapping => ({
      ...m,
      metadata: typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata || {},
    }));
  } catch (error) {
    logger.error('[NinjaOneActions] Error getting organization mappings:', extractErrorInfo(error));
    return [];
  }
});

/**
 * Update organization mapping
 */
export const updateNinjaOneOrganizationMapping = withAdvancedAssetsAccess(async (
  user,
  { tenant },
  mappingId: string,
  updates: {
    company_id?: string | null;
    default_contact_id?: string | null;
    auto_sync_assets?: boolean;
    auto_create_tickets?: boolean;
    /** FR-D3: off | suggest | auto. */
    contact_assignment_mode?: string;
      /** FR-F1: the organization's billing profile, or null. */
      billing_profile_id?: string | null;
  }
): Promise<{ success: boolean; error?: string }> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to update NinjaOne mapping');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Map company_id to client_id (database column name)
    const dbUpdates: Record<string, unknown> = {};
    if ('company_id' in updates) {
      dbUpdates.client_id = updates.company_id;
    }
    if ('auto_sync_assets' in updates) {
      dbUpdates.auto_sync_assets = updates.auto_sync_assets;
    }
    if ('auto_create_tickets' in updates) {
      dbUpdates.auto_create_tickets = updates.auto_create_tickets;
    }
    if ('default_contact_id' in updates) {
      dbUpdates.default_contact_id = updates.default_contact_id;
    }
    if ('contact_assignment_mode' in updates) {
      if (!isRmmContactAssignmentMode(updates.contact_assignment_mode)) {
        return { success: false, error: 'Invalid people mode' };
      }
      dbUpdates.contact_assignment_mode = updates.contact_assignment_mode;
    }
    // FR-G4: a client change moves the organization's assets in the same
    // transaction as the mapping update, so the two can never disagree.
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      const existing = await db.table('rmm_organization_mappings')
        .where('mapping_id', mappingId)
        .forUpdate().first('client_id', 'integration_id', 'external_organization_id');
      if (!existing) throw new RmmOrganizationMappingNotFoundError();
      const requestedClientId = 'company_id' in updates ? updates.company_id ?? null : undefined;
      const requestedContactId = updates.default_contact_id;
      const authorizedAssetIds = await authorizeRmmMappingUpdate(trx, tenant, user, {
        mapping: existing,
        provider: 'ninjaone',
        nextClientId: requestedClientId,
        contactId: requestedContactId,
        billingProfileId: updates.billing_profile_id,
      });
      if (requestedClientId !== undefined && requestedClientId !== existing.client_id && requestedContactId === undefined) {
        dbUpdates.default_contact_id = null;
      }


      // FR-F1: validated against the client the mapping ends up on, and
      // cleared by a client change whatever else the patch carries.
      const billingProfileId = await resolveMappingBillingProfileId(trx, tenant, {
        existingClientId: existing?.client_id ?? null,
        nextClientId: 'company_id' in updates ? updates.company_id ?? null : undefined,
        billingProfileId: 'billing_profile_id' in updates ? updates.billing_profile_id ?? null : undefined,
      });
      if (typeof billingProfileId !== 'undefined') dbUpdates.billing_profile_id = billingProfileId;

      await db.table('rmm_organization_mappings')
        .where('mapping_id', mappingId)
        .update({ ...dbUpdates, updated_at: trx.fn.now() });

      const nextClientId = dbUpdates.client_id as string | null | undefined;
      if (nextClientId && existing && String(existing.client_id ?? '') !== String(nextClientId)) {
        await moveRmmOrganizationAssets(trx, tenant, {
          authorizedAssetIds,
          integrationId: String(existing.integration_id),
          provider: 'ninjaone',
          externalOrganizationId: String(existing.external_organization_id),
          newClientId: String(nextClientId),
          actorUserId: (user as { user_id?: string }).user_id ?? null,
        });
      }
    });

    revalidatePath('/msp/settings');

    return { success: true };
  } catch (error) {
    if (error instanceof RmmOrganizationMappingNotFoundError) return { success: false, error: error.message };
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to update the NinjaOne organization mapping.');
    logger.error('[NinjaOneActions] Error updating organization mapping:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Get connect URL for NinjaOne OAuth
 */
export const getNinjaOneConnectUrl = withAdvancedAssetsAccess(async (user, { tenant }, region: NinjaOneRegion = 'US'): Promise<{
  success: boolean;
  url?: string;
  error?: string;
}> => {
  try {
    if (!NINJAONE_REGIONS[region]) {
      throw new Error(`Invalid region: ${region}`);
    }

    const canView = await hasPermission(user, 'settings', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view NinjaOne settings');
    }

    const secretProvider = await getSecretProviderInstance();
    const clientId = await secretProvider.getTenantSecret(tenant, NINJAONE_CLIENT_ID_SECRET);
    if (!clientId) {
      throw new Error('NinjaOne client ID not configured for this tenant.');
    }

    const csrfToken = crypto.randomBytes(16).toString('hex');
    const statePayload = {
      tenantId: tenant,
      region,
      csrf: csrfToken,
      timestamp: Date.now(),
    };
    // Persisted so the OAuth callback can verify the state round-tripped from
    // this tenant's own connect request (one-time use; the callback deletes it).
    await secretProvider.setTenantSecret(tenant, 'ninjaone_oauth_state', csrfToken);
    const state = Buffer.from(JSON.stringify(statePayload)).toString('base64url');

    const instanceUrl = NINJAONE_REGIONS[region];
    const redirectUri = getRedirectUri();
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      scope: NINJAONE_SCOPES,
      redirect_uri: redirectUri,
      state,
    });

    return { success: true, url: `${instanceUrl}/oauth/authorize?${params.toString()}` };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to start NinjaOne authorization.');
    logger.error('[NinjaOneActions] Error creating connect URL:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Trigger a full device sync
 */
export const triggerNinjaOneFullSync = withAdvancedAssetsAccess(async (
  user,
  { tenant },
  options?: Partial<SyncOptions>
): Promise<RmmSyncResult> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to trigger sync');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get integration
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      throw new Error('NinjaOne integration not configured');
    }

    const strategy = getNinjaOneSyncStrategy();
    const result = await strategy.syncDevicesFull({
      tenantId: tenant,
      integrationId: integration.integration_id,
      options: {
        ...options,
        performedBy: user.user_id,
      },
    });

    revalidatePath('/msp/settings');
    revalidatePath('/msp/assets');

    return result;
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to start the NinjaOne full sync.');
    logger.error('[NinjaOneActions] Error triggering full sync:', extractErrorInfo(error));
    return {
      success: false,
      sync_type: 'full',
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      items_processed: 0,
      items_created: 0,
      items_updated: 0,
      items_deleted: 0,
      items_failed: 0,
      errors: [errorMessage],
    };
  }
});

/**
 * Trigger an incremental device sync
 */
export const triggerNinjaOneIncrementalSync = withAdvancedAssetsAccess(async (user, { tenant }): Promise<RmmSyncResult> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'settings', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to trigger sync');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get integration
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      throw new Error('NinjaOne integration not configured');
    }

    // Determine the since date (use last incremental sync, or last full sync, or 24 hours ago)
    const since = integration.last_incremental_sync_at
      || integration.last_full_sync_at
      || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    // Run the sync
    const strategy = getNinjaOneSyncStrategy();
    const result = await strategy.syncDevicesIncremental({
      tenantId: tenant,
      integrationId: integration.integration_id,
      since: new Date(since),
      options: { performedBy: user.user_id },
    });

    revalidatePath('/msp/settings');
    revalidatePath('/msp/assets');

    return result;
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to start the NinjaOne incremental sync.');
    logger.error('[NinjaOneActions] Error triggering incremental sync:', extractErrorInfo(error));
    return {
      success: false,
      sync_type: 'incremental',
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      items_processed: 0,
      items_created: 0,
      items_updated: 0,
      items_deleted: 0,
      items_failed: 0,
      errors: [errorMessage],
    };
  }
});

/**
 * Sync a single device by its NinjaOne ID
 */
export const syncNinjaOneDevice = withAdvancedAssetsAccess(async (user, { tenant }, deviceId: number): Promise<{
  success: boolean;
  asset?: Asset;
  error?: string;
}> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'asset', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to sync device');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get integration
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      throw new Error('NinjaOne integration not configured');
    }

    // Sync the device
    const strategy = getNinjaOneSyncStrategy();
    const asset = await strategy.syncDevice({
      tenantId: tenant,
      integrationId: integration.integration_id,
      deviceId,
    });

    revalidatePath('/msp/assets');
    revalidatePath(`/msp/assets/${asset.asset_id}`);

    return { success: true, asset };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to sync this NinjaOne device.');
    logger.error('[NinjaOneActions] Error syncing device:', { deviceId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
});

/**
 * Get remote access URL for a device
 */
export const getNinjaOneRemoteAccessUrl = withAdvancedAssetsAccess(async (user, { tenant }, assetId: string): Promise<{
  success: boolean;
  url?: string;
  error?: string;
}> => {
  try {
    // A remote session changes the device's state, so it needs update as well as read
    const canView = await hasPermission(user, 'asset', 'read');
    const canUpdate = await hasPermission(user, 'asset', 'update');
    if (!canView || !canUpdate) {
      throw new Error('Insufficient permissions to access remote tools');
    }
    if (await isOperationClosed(user, tenant, 'remote_access')) {
      return { success: false, error: OPERATION_CLOSED_MESSAGE };
    }

    const { knex } = await createTenantKnex();
    const asset = await withTransaction(knex, async (trx) => {
      const row = await tenantDb(trx, tenant).table('assets').where('asset_id', assetId).first();
      if (!row || !(await isRmmAssetAccessible(trx, user, tenant, row, 'update'))) {
        throw new Error('Asset not found');
      }
      if (!await hasPermission(user, 'rmm', 'execute_command', trx)) {
        throw new Error('Insufficient permissions to execute RMM commands');
      }
      return row;
    });

    if (asset.rmm_provider !== 'ninjaone' || !asset.rmm_device_id) {
      throw new Error('Asset is not managed by NinjaOne');
    }

    // Create client and get remote access URL
    const client = await createNinjaOneClient(tenant);
    const linkInfo = await client.getDeviceLink(parseInt(asset.rmm_device_id, 10));
    const url = linkInfo.url;

    // Log remote access for audit trail
    logger.info('[NinjaOneActions] Remote access URL requested', {
      tenant,
      assetId,
      deviceId: asset.rmm_device_id,
      userId: user.user_id,
    });

    // Write formal audit log entry
    try {
      await auditLog(knex, {
        tenant: tenant,
        userId: user.user_id,
        operation: 'REMOTE_ACCESS_INITIATED',
        tableName: 'assets',
        recordId: assetId,
        changedData: {},
        details: {
          action: 'remote_access',
          provider: 'ninjaone',
          rmm_device_id: asset.rmm_device_id,
          asset_name: asset.name,
          user_email: user.email,
          user_name: `${user.first_name} ${user.last_name}`,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (auditError) {
      // Don't fail the request if audit logging fails, just log the error
      logger.warn('[NinjaOneActions] Failed to write audit log for remote access', { error: auditError });
    }

    return { success: true, url };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to start NinjaOne remote access.');
    logger.error('[NinjaOneActions] Error getting remote access URL:', { assetId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
});

/**
 * Get active RMM alerts for an asset
 */
export const getAssetAlerts = withAdvancedAssetsAccess(async (user, { tenant }, assetId: string): Promise<{
  success: boolean;
  alerts?: RmmAlert[];
  error?: string;
}> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'asset', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view alerts');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get the asset to verify RMM management
    const asset = await db.table('assets')
      .where('asset_id', assetId)
      .first();

    if (!asset) {
      throw new Error('Asset not found');
    }

    if (!asset.rmm_provider || !asset.rmm_device_id) {
      return { success: true, alerts: [] };
    }

    // Get alerts for this asset
    const alerts = await db.table('rmm_alerts')
      .where('asset_id', assetId)
      .whereIn('status', ['active', 'acknowledged'])
      .orderBy('triggered_at', 'desc')
      .limit(50);

    return {
      success: true,
      alerts: alerts.map(a => ({
        ...a,
        source_data: typeof a.source_data === 'string' ? JSON.parse(a.source_data) : a.source_data,
      })),
    };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to load NinjaOne alerts for this asset.');
    logger.error('[NinjaOneActions] Error getting asset alerts:', { assetId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
});

/**
 * Acknowledge an RMM alert
 */
export const acknowledgeRmmAlert = withAdvancedAssetsAccess(async (user, { tenant }, alertId: string): Promise<{
  success: boolean;
  error?: string;
}> => {
  try {
    // Check permission
    const canUpdate = await hasPermission(user, 'asset', 'update');
    if (!canUpdate) {
      throw new Error('Insufficient permissions to acknowledge alerts');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Update the alert
    const updated = await db.table('rmm_alerts')
      .where('alert_id', alertId)
      .update({
        status: 'acknowledged',
        acknowledged_at: knex.fn.now(),
        acknowledged_by: user.user_id,
        updated_at: knex.fn.now(),
      });

    if (updated === 0) {
      throw new Error('Alert not found');
    }

    logger.info('[NinjaOneActions] Alert acknowledged', { alertId, userId: user.user_id });

    return { success: true };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to acknowledge this alert.');
    logger.error('[NinjaOneActions] Error acknowledging alert:', { alertId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
});

/**
 * Create a ticket from an RMM alert
 */
export const createTicketFromRmmAlert = withAdvancedAssetsAccess(async (user, { tenant }, alertId: string): Promise<{
  success: boolean;
  ticketId?: string;
  error?: string;
}> => {
  try {
    // Check permission
    const canCreate = await hasPermission(user, 'ticket', 'create');
    if (!canCreate) {
      throw new Error('Insufficient permissions to create tickets');
    }

    const { knex } = await createTenantKnex();

    const { createTicketForAlertId } = await import('@alga-psa/shared/rmm/alerts');
    const ticket = await createTicketForAlertId(knex, { tenantId: tenant, alertId });

    logger.info('[NinjaOneActions] Ticket created from alert', { alertId, ticketId: ticket.ticket_id });

    return { success: true, ticketId: ticket.ticket_id };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to create a ticket from this alert.');
    logger.error('[NinjaOneActions] Error creating ticket from alert:', { alertId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
});

/**
 * Get NinjaOne device details for an asset
 */
export const getNinjaOneDeviceDetails = withAdvancedAssetsAccess(async (user, { tenant }, assetId: string): Promise<{
  success: boolean;
  device?: any;
  error?: string;
}> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'asset', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view device details');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get the asset to find the RMM device ID
    const asset = await db.table('assets')
      .where('asset_id', assetId)
      .first();

    if (!asset) {
      throw new Error('Asset not found');
    }

    if (asset.rmm_provider !== 'ninjaone' || !asset.rmm_device_id) {
      throw new Error('Asset is not managed by NinjaOne');
    }

    // Create client and get device details
    const client = await createNinjaOneClient(tenant);
    const device = await client.getDevice(parseInt(asset.rmm_device_id, 10));

    return { success: true, device };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to load NinjaOne device details.');
    logger.error('[NinjaOneActions] Error getting device details:', { assetId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
});

/** jobs.status values that mean the job can still make progress. */
const NON_TERMINAL_JOB_STATUSES = new Set(['pending', 'queued', 'active', 'processing']);

/**
 * Schedules the 'rmm-inventory-sync' background job and returns at once.
 *
 * The whole-fleet walk (one provider call per device plus pauses between
 * batches) used to run inside this request and timed out on large fleets; it now
 * runs in the job, and this function must never import or call the sync modules.
 *
 * Duplicate guard: `settings.inventorySync[kind]` is the primary guard because it
 * does not depend on the job backend's dedupe. The singletonKey passed to the
 * runner is secondary — pg-boss only applies it to recurring jobs, and
 * Temporal's dedupe is not something to bet a UI on.
 *
 * Known race: the guard is read-then-schedule with no lock, so two clicks landing
 * in the same instant can both see "not running" and both schedule a job. The
 * walks are idempotent upserts and the later `running` record simply wins, so this
 * costs duplicate provider traffic, not wrong data. Not worth a lock here.
 */
async function scheduleInventorySync(
  user: { user_id: string },
  tenant: string,
  kind: RmmInventorySyncKind,
  options: { assetIds?: string[]; trackChanges?: boolean } | undefined,
  messages: { permission: string; fallback: string },
): Promise<{ success: boolean; jobId?: string; error?: string }> {
  try {
    const canUpdate = await hasPermission(user as any, 'asset', 'update');
    if (!canUpdate) {
      throw new Error(messages.permission);
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first() as RmmIntegration | undefined;

    if (!integration) {
      throw new Error('NinjaOne integration not configured');
    }

    const integrationId = integration.integration_id;

    // Already running? Attach the caller to the in-flight job instead of starting another.
    // Liveness comes from the stored record's heartbeat, NOT jobs.status: on Temporal
    // the job is forwarded fire-and-forget, so its row reads terminal the moment the
    // event is published, long before the fleet walk ends.
    const existing = readInventorySyncSettings(integration.settings)[kind];
    if (existing?.status === 'running' && existing.jobId) {
      const job = await db.table('jobs')
        .where({ job_id: existing.jobId })
        .first('status', 'runner_type') as { status?: string; runner_type?: string } | undefined;
      // Extra stale signal, pg-boss only: there the job row is terminal exactly when
      // the handler returned, so a still-`running` record means it died or no-op'd.
      // A terminal job alone is never proof for any other runner.
      const pgBossFinished = job?.runner_type === 'pgboss'
        && !!job.status && !NON_TERMINAL_JOB_STATUSES.has(String(job.status));
      if (isInventorySyncRunningFresh(existing) && !pgBossFinished) {
        return { success: true, jobId: existing.jobId };
      }
      // Heartbeat expired (or pg-boss finished without an outcome): it died without
      // writing one. Stale — fall through and overwrite it.
      logger.warn('[NinjaOneActions] Overwriting stale running inventory sync record', {
        tenant, integrationId, kind, jobId: existing.jobId, jobStatus: job?.status ?? 'missing',
        heartbeatAt: existing.heartbeatAt, startedAt: existing.startedAt,
      });
    }

    // Loaded lazily: the runner module registers every job handler, and importing
    // that whole graph at module load would make this action module (and every
    // page/test importing it) depend on all of them.
    const { getJobRunnerInstance, initializeJobRunner } = await import(
      'server/src/lib/jobs/initializeJobRunner'
    );
    const runner = getJobRunnerInstance() ?? (await initializeJobRunner());
    const { jobId } = await runner.scheduleJob(
      RMM_INVENTORY_SYNC_JOB,
      {
        tenantId: tenant,
        integrationId,
        provider: 'ninjaone',
        kind,
        assetIds: options?.assetIds,
        trackChanges: options?.trackChanges,
        performedBy: user.user_id,
      },
      {
        singletonKey: `${RMM_INVENTORY_SYNC_JOB}:${tenant}:${integrationId}:${kind}`,
        userId: user.user_id,
      },
    );

    // `running` is a stored-record state only (the outcome status type has none).
    // The job may already have finished and written its outcome before we get
    // here; never overwrite an outcome that belongs to this very job.
    await db.table('rmm_integrations')
      .where({ integration_id: integrationId })
      .whereRaw(`COALESCE(settings->'inventorySync'->?->>'jobId', '') <> ?`, [kind, jobId])
      .update({
        settings: inventorySyncSettingsPatch(knex, kind, {
          status: 'running',
          jobId,
          startedAt: new Date().toISOString(),
        }) as never,
        updated_at: new Date().toISOString(),
      });

    return { success: true, jobId };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, messages.fallback);
    logger.error(`[NinjaOneActions] Error scheduling ${kind} inventory sync:`, extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
}

/**
 * Schedule a patch status sync for all RMM-managed assets (runs as a background job).
 */
export const triggerPatchStatusSync = withAdvancedAssetsAccess(async (user, { tenant }, options?: {
  assetIds?: string[];
}): Promise<{ success: boolean; jobId?: string; error?: string }> =>
  // LEVERAGE: pattern inventory-kind-trigger — per-kind trigger actions differ only by kind + messages; the kind registry could generate them
  scheduleInventorySync(user, tenant, 'patches', options, {
    permission: 'Insufficient permissions to sync patch status',
    fallback: 'Unable to sync NinjaOne patch status.',
  }));

/**
 * Schedule a software inventory sync for all RMM-managed assets (runs as a background job).
 */
export const triggerSoftwareInventorySync = withAdvancedAssetsAccess(async (user, { tenant }, options?: {
  assetIds?: string[];
  trackChanges?: boolean;
}): Promise<{ success: boolean; jobId?: string; error?: string }> =>
  // LEVERAGE: pattern inventory-kind-trigger — see triggerPatchStatusSync
  scheduleInventorySync(user, tenant, 'software', { ...options, trackChanges: options?.trackChanges ?? true }, {
    permission: 'Insufficient permissions to sync software inventory',
    fallback: 'Unable to sync NinjaOne software inventory.',
  }));

/**
 * Search for software across all assets
 */
export const searchSoftware = withAdvancedAssetsAccess(async (
  user,
  { tenant },
  searchTerm: string,
  options?: {
    companyId?: string;
    limit?: number;
  }
): Promise<{
  success: boolean;
  results?: Array<{
    assetId: string;
    assetName: string;
    companyId: string;
    clientName: string;
    software: {
      softwareId: string;
      name: string;
      version: string | null;
      publisher: string | null;
      category: string | null;
      installDate: string | null;
    };
  }>;
  error?: string;
}> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'asset', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to search software');
    }

    // Import software sync dynamically
    const { searchSoftwareAcrossAssets } = await import('../../integrations/ninjaone/sync/softwareSync');

    const results = await searchSoftwareAcrossAssets(tenant, searchTerm, {
      companyId: options?.companyId,
      limit: options?.limit,
    });

    return { success: true, results };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to search NinjaOne software inventory.');
    logger.error('[NinjaOneActions] Error searching software:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});

/**
 * Lightweight read of just `settings.inventorySync`, for the panel's 2s poll while
 * a sync runs (the full summary runs several aggregate queries). Running records
 * carry a server-computed `stale` flag so the client never compares clocks.
 */
export const getRmmInventorySyncStatus = withAdvancedAssetsAccess(async (user, { tenant }): Promise<{
  success: boolean;
  inventorySync?: RmmInventorySyncSettings;
  error?: string;
}> => {
  try {
    const canView = await hasPermission(user, 'asset', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view sync status');
    }
    const { knex } = await createTenantKnex();
    const integration = await tenantDb(knex, tenant).table('rmm_integrations')
      .where('provider', 'ninjaone')
      .first('settings') as { settings?: unknown } | undefined;
    return {
      success: true,
      inventorySync: annotateInventorySyncLiveness(readInventorySyncSettings(integration?.settings)),
    };
  } catch (error) {
    logger.error('[NinjaOneActions] Error getting inventory sync status:', extractErrorInfo(error));
    return { success: false, error: ninjaOneActionErrorMessage(error, 'Unable to load NinjaOne sync status.') };
  }
});

/**
 * Get compliance summary for RMM-managed assets
 */
export const getRmmComplianceSummary = withAdvancedAssetsAccess(async (user, { tenant }): Promise<{
  success: boolean;
  summary?: {
    totalDevices: number;
    devicesOnline: number;
    devicesOffline: number;
    devicesWithAlerts: number;
    devicesNeedingPatches: number;
    patchesPending: number;
    patchesFailed: number;
    lastSyncAt?: string;
    /** Last (or in-flight) whole-fleet sync per kind, from rmm_integrations.settings.inventorySync. */
    inventorySync: RmmInventorySyncSettings;
  };
  error?: string;
}> => {
  try {
    // Check permission
    const canView = await hasPermission(user, 'asset', 'read');
    if (!canView) {
      throw new Error('Insufficient permissions to view compliance summary');
    }

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    // Get total RMM-managed devices
    const totalDevicesResult = await db.table('assets')
      .where('rmm_provider', 'ninjaone')
      .whereNotNull('rmm_device_id')
      .count('asset_id as count')
      .first();

    // Get devices by status
    const devicesByStatus = await db.table('assets')
      .where('rmm_provider', 'ninjaone')
      .whereNotNull('rmm_device_id')
      .select('agent_status')
      .count('asset_id as count')
      .groupBy('agent_status');

    const statusCounts: Record<string, number> = {};
    devicesByStatus.forEach(row => {
      statusCounts[row.agent_status || 'unknown'] = Number(row.count);
    });

    // Get devices with active alerts
    const devicesWithAlertsResult = await db.table('rmm_alerts')
      .where('status', 'active')
      .countDistinct('asset_id as count')
      .first();

    // Get patch statistics from workstations
    const workstationPatchesQuery = db.table('workstation_assets as aw');
    db.tenantJoin(workstationPatchesQuery, 'assets as a', 'a.asset_id', 'aw.asset_id');
    const workstationPatches = await workstationPatchesQuery
      .where('a.rmm_provider', 'ninjaone')
      .select(
        knex.raw('COALESCE(SUM(COALESCE(aw.pending_patches, 0)), 0) as pending'),
        knex.raw('COALESCE(SUM(COALESCE(aw.failed_patches, 0)), 0) as failed'),
        knex.raw('COUNT(CASE WHEN COALESCE(aw.pending_patches, 0) > 0 THEN 1 END) as needing_patches')
      )
      .first<{ pending: string | number; failed: string | number; needing_patches: string | number }>();

    // Get patch statistics from servers
    const serverPatchesQuery = db.table('server_assets as asrv');
    db.tenantJoin(serverPatchesQuery, 'assets as a', 'a.asset_id', 'asrv.asset_id');
    const serverPatches = await serverPatchesQuery
      .where('a.rmm_provider', 'ninjaone')
      .select(
        knex.raw('COALESCE(SUM(COALESCE(asrv.pending_patches, 0)), 0) as pending'),
        knex.raw('COALESCE(SUM(COALESCE(asrv.failed_patches, 0)), 0) as failed'),
        knex.raw('COUNT(CASE WHEN COALESCE(asrv.pending_patches, 0) > 0 THEN 1 END) as needing_patches')
      )
      .first<{ pending: string | number; failed: string | number; needing_patches: string | number }>();

    // Get last sync time
    const integration = await db.table('rmm_integrations')
      .where('provider', 'ninjaone')
      .select('last_sync_at', 'settings')
      .first();

    const totalPending = Number(workstationPatches?.pending || 0) + Number(serverPatches?.pending || 0);
    const totalFailed = Number(workstationPatches?.failed || 0) + Number(serverPatches?.failed || 0);
    const devicesNeedingPatches = Number(workstationPatches?.needing_patches || 0) + Number(serverPatches?.needing_patches || 0);

    return {
      success: true,
      summary: {
        totalDevices: Number(totalDevicesResult?.count || 0),
        devicesOnline: statusCounts['online'] || 0,
        devicesOffline: statusCounts['offline'] || 0,
        devicesWithAlerts: Number(devicesWithAlertsResult?.count || 0),
        devicesNeedingPatches,
        patchesPending: totalPending,
        patchesFailed: totalFailed,
        lastSyncAt: integration?.last_sync_at,
        inventorySync: annotateInventorySyncLiveness(readInventorySyncSettings(integration?.settings)),
      },
    };
  } catch (error) {
    const errorMessage = ninjaOneActionErrorMessage(error, 'Unable to load NinjaOne compliance summary.');
    logger.error('[NinjaOneActions] Error getting compliance summary:', extractErrorInfo(error));
    return { success: false, error: errorMessage };
  }
});
