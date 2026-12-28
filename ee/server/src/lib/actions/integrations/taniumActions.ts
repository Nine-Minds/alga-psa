'use server';

import { authorizeRmmMappingUpdate, RmmOrganizationMappingNotFoundError } from '@alga-psa/integrations/lib/rmm/mappingAuthorization';
import { withAuth } from '@alga-psa/auth';
import type { Knex } from 'knex';
import { moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import { resolveMappingBillingProfileId } from '@alga-psa/shared/rmm/mappingBillingProfile';
import { isRmmContactAssignmentMode } from '@alga-psa/shared/rmm/userMatching';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { TIER_FEATURES } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { createTenantKnex } from '@/lib/db';
import {
  ingestNormalizedRmmDeviceSnapshot,
  type IngestNormalizedRmmDeviceSnapshotInput,
} from '@alga-psa/integrations/lib/rmm/sharedAssetIngestionService';
import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/integrations/lib/rmm/contracts';
import {
  normalizeTaniumGatewayUrl,
  TaniumGatewayClient,
  type TaniumEndpointCriticalityReading,
  type TaniumEndpointRecord,
} from '../../integrations/tanium/taniumGatewayClient';
import { runRmmSyncWithTransport } from '../../integrations/rmm/sync/syncOrchestration';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { upsertAssetFact } from '@alga-psa/assets/lib/assetFactsService';
// Sync engine and the helpers it shares with this module; they live outside
// 'use server' because every export here is a callable RPC endpoint.
import {
  buildConfiguredTaniumClient,
  runTaniumDeviceSync,
  sanitizeError,
} from '../../integrations/tanium/sync/deviceSyncEngine';

const PROVIDER = 'tanium' as const;

const TANIUM_GATEWAY_URL_SECRET = 'tanium_gateway_url';
const TANIUM_API_TOKEN_SECRET = 'tanium_api_token';
const TANIUM_ASSET_API_URL_SECRET = 'tanium_asset_api_url';
const TANIUM_CRITICALITY_SENSOR_NAME = 'Endpoint Criticality with Level';

function withAdvancedAssetsAccess<TArgs extends unknown[], TResult>(
  handler: (user: any, context: { tenant: string }, ...args: TArgs) => Promise<TResult>,
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS);
    return handler(user, context as { tenant: string }, ...args);
  });
}

async function upsertTaniumIntegrationRow(args: {
  tenant: string;
  gatewayUrl: string;
  assetApiUrl?: string | null;
  isActive?: boolean;
  connectedAt?: Date | null;
  syncStatus?: 'pending' | 'syncing' | 'completed' | 'error';
  syncError?: string | null;
  useAssetApiFallback?: boolean;
}) {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, args.tenant);

  const settings = {
    provider_settings: {
      tanium: {
        gateway_url: args.gatewayUrl,
        asset_api_url: args.assetApiUrl ?? null,
        use_asset_api_fallback: Boolean(args.useAssetApiFallback),
      },
    },
  };

  const response = await db.table('rmm_integrations')
    .insert({
      tenant: args.tenant,
      provider: PROVIDER,
      instance_url: args.gatewayUrl,
      is_active: args.isActive ?? false,
      connected_at: args.connectedAt ?? null,
      sync_status: args.syncStatus ?? 'pending',
      sync_error: args.syncError ?? null,
      settings,
      updated_at: knex.fn.now(),
    })
    .onConflict(['tenant', 'provider'])
    .merge({
      instance_url: args.gatewayUrl,
      is_active: typeof args.isActive === 'boolean' ? args.isActive : knex.raw('rmm_integrations.is_active'),
      connected_at: args.connectedAt ?? knex.raw('rmm_integrations.connected_at'),
      sync_status: args.syncStatus ?? knex.raw('rmm_integrations.sync_status'),
      sync_error: args.syncError ?? null,
      settings,
      updated_at: new Date().toISOString(),
    })
    .returning(['integration_id', 'is_active', 'instance_url', 'settings', 'connected_at', 'sync_status', 'sync_error']);

  return Array.isArray(response) ? response[0] : response;
}

export const getTaniumSettings = withAdvancedAssetsAccess(async (user, { tenant }) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'read');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantDb(knex, tenant).table('rmm_integrations')
      .where({ provider: PROVIDER })
      .first(['integration_id', 'instance_url', 'is_active', 'connected_at', 'last_sync_at', 'sync_status', 'sync_error', 'settings']);

    const secretProvider = await getSecretProviderInstance();
    const [gatewayUrl, apiToken, assetApiUrl] = await Promise.all([
      secretProvider.getTenantSecret(tenant, TANIUM_GATEWAY_URL_SECRET),
      secretProvider.getTenantSecret(tenant, TANIUM_API_TOKEN_SECRET),
      secretProvider.getTenantSecret(tenant, TANIUM_ASSET_API_URL_SECRET),
    ]);

    const providerSettings = integration?.settings?.provider_settings?.tanium || {};

    return {
      success: true,
      config: {
        integrationId: integration?.integration_id || null,
        gatewayUrl: integration?.instance_url || gatewayUrl || '',
        assetApiUrl: providerSettings.asset_api_url || assetApiUrl || '',
        useAssetApiFallback: Boolean(providerSettings.use_asset_api_fallback),
        isActive: Boolean(integration?.is_active),
        connectedAt: integration?.connected_at || null,
        lastSyncAt: integration?.last_sync_at || null,
        syncStatus: integration?.sync_status || 'pending',
        syncError: integration?.sync_error || null,
      },
      credentials: {
        hasApiToken: Boolean(apiToken),
      },
    };
  } catch (error) {
    return { success: false, error: sanitizeError(error, 'Unable to load Tanium settings.') };
  }
});

export const saveTaniumConfiguration = withAdvancedAssetsAccess(async (
  user,
  { tenant },
  input: {
    gatewayUrl: string;
    apiToken?: string;
    assetApiUrl?: string;
    useAssetApiFallback?: boolean;
  }
) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const gatewayUrl = normalizeTaniumGatewayUrl(input.gatewayUrl);
  if (!gatewayUrl) {
    return { success: false, error: 'Gateway URL is required.' };
  }

  try {
    const secretProvider = await getSecretProviderInstance();
    await secretProvider.setTenantSecret(tenant, TANIUM_GATEWAY_URL_SECRET, gatewayUrl);

    if (input.apiToken) {
      await secretProvider.setTenantSecret(tenant, TANIUM_API_TOKEN_SECRET, input.apiToken);
    }

    if (typeof input.assetApiUrl === 'string') {
      const normalizedAssetUrl = normalizeTaniumGatewayUrl(input.assetApiUrl);
      if (normalizedAssetUrl) {
        await secretProvider.setTenantSecret(tenant, TANIUM_ASSET_API_URL_SECRET, normalizedAssetUrl);
      } else {
        await secretProvider.deleteTenantSecret(tenant, TANIUM_ASSET_API_URL_SECRET);
      }
    }

    const row = await upsertTaniumIntegrationRow({
      tenant,
      gatewayUrl,
      assetApiUrl: input.assetApiUrl ? normalizeTaniumGatewayUrl(input.assetApiUrl) : null,
      useAssetApiFallback: Boolean(input.useAssetApiFallback),
      syncError: null,
    });

    return {
      success: true,
      integrationId: row.integration_id as string,
    };
  } catch (error) {
    return { success: false, error: sanitizeError(error, 'Unable to save Tanium configuration.') };
  }
});

export const testTaniumConnection = withAdvancedAssetsAccess(async (user, { tenant }) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const client = await buildConfiguredTaniumClient({ tenant });
    await client.testConnection();

    const secretProvider = await getSecretProviderInstance();
    const gatewayUrl = normalizeTaniumGatewayUrl((await secretProvider.getTenantSecret(tenant, TANIUM_GATEWAY_URL_SECRET)) || '');
    const assetApiUrl = (await secretProvider.getTenantSecret(tenant, TANIUM_ASSET_API_URL_SECRET)) || '';

    await upsertTaniumIntegrationRow({
      tenant,
      gatewayUrl,
      assetApiUrl: assetApiUrl || null,
      isActive: true,
      connectedAt: new Date(),
      syncStatus: 'pending',
      syncError: null,
    });

    return { success: true };
  } catch (error) {
    try {
      const { knex } = await createTenantKnex();
      await tenantDb(knex, tenant).table('rmm_integrations')
        .where({ provider: PROVIDER })
        .update({
          is_active: false,
          sync_error: sanitizeError(error, 'Unable to test the Tanium connection.'),
          updated_at: knex.fn.now(),
        });
    } catch {
      // Best effort.
    }

    return { success: false, error: sanitizeError(error, 'Unable to test the Tanium connection.') };
  }
});

export const disconnectTaniumIntegration = withAdvancedAssetsAccess(async (user, { tenant }) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const secretProvider = await getSecretProviderInstance();
    await Promise.all([
      secretProvider.deleteTenantSecret(tenant, TANIUM_GATEWAY_URL_SECRET),
      secretProvider.deleteTenantSecret(tenant, TANIUM_API_TOKEN_SECRET),
      secretProvider.deleteTenantSecret(tenant, TANIUM_ASSET_API_URL_SECRET),
    ]);

    const { knex } = await createTenantKnex();
    await tenantDb(knex, tenant).table('rmm_integrations')
      .where({ provider: PROVIDER })
      .update({
        is_active: false,
        connected_at: null,
        sync_status: 'pending',
        sync_error: null,
        updated_at: knex.fn.now(),
      });

    return { success: true };
  } catch (error) {
    return { success: false, error: sanitizeError(error, 'Unable to disconnect Tanium.') };
  }
});

export const syncTaniumScopes = withAdvancedAssetsAccess(async (user, { tenant }) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);

  try {
    const integration = await db.table('rmm_integrations')
      .where({ provider: PROVIDER })
      .first(['integration_id', 'instance_url', 'settings']);
    if (!integration?.integration_id) {
      return { success: false, error: 'Tanium integration not configured.' };
    }

    await db.table('rmm_integrations')
      .where({ provider: PROVIDER })
      .update({
        sync_status: 'syncing',
        sync_error: null,
        updated_at: knex.fn.now(),
      });

    const client = await buildConfiguredTaniumClient({
      tenant,
      gatewayUrl: integration.instance_url || undefined,
      assetApiUrl: integration?.settings?.provider_settings?.tanium?.asset_api_url || undefined,
    });

    const scopes = await client.listComputerGroups();
    const existing = await db.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id })
      .select(['mapping_id', 'external_organization_id', 'client_id', 'auto_sync_assets', 'auto_create_tickets', 'default_contact_id']);

    const byExternalId = new Map(existing.map((row: any) => [String(row.external_organization_id), row]));

    let created = 0;
    let updated = 0;
    for (const scope of scopes) {
      const prior = byExternalId.get(scope.id);
      if (prior) {
        await db.table('rmm_organization_mappings')
          .where({ mapping_id: prior.mapping_id })
          .update({
            external_organization_name: scope.name,
            metadata: { kind: 'computer_group' },
            last_synced_at: knex.fn.now(),
            updated_at: knex.fn.now(),
          });
        updated += 1;
      } else {
        await db.table('rmm_organization_mappings').insert({
          tenant,
          integration_id: integration.integration_id,
          external_organization_id: scope.id,
          external_organization_name: scope.name,
          auto_sync_assets: true,
          auto_create_tickets: false,
          metadata: { kind: 'computer_group' },
          last_synced_at: knex.fn.now(),
          created_at: knex.fn.now(),
          updated_at: knex.fn.now(),
        });
        created += 1;
      }
    }

    await db.table('rmm_integrations')
      .where({ provider: PROVIDER })
      .update({
        sync_status: 'completed',
        last_sync_at: knex.fn.now(),
        sync_error: null,
        updated_at: knex.fn.now(),
      });

    return {
      success: true,
      items_processed: scopes.length,
      items_created: created,
      items_updated: updated,
      items_failed: 0,
      errors: [],
    };
  } catch (error) {
    await db.table('rmm_integrations')
      .where({ provider: PROVIDER })
      .update({
        sync_status: 'error',
        sync_error: sanitizeError(error, 'Unable to sync Tanium scopes.'),
        updated_at: knex.fn.now(),
      });

    return { success: false, error: sanitizeError(error, 'Unable to sync Tanium scopes.') };
  }
});

export const getTaniumOrganizationMappings = withAdvancedAssetsAccess(async (user, { tenant }) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'read');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);
    const integration = await db.table('rmm_integrations')
      .where({ provider: PROVIDER })
      .first(['integration_id']);

    if (!integration?.integration_id) {
      return { success: true, mappings: [] };
    }

    const rowsQuery = db.table('rmm_organization_mappings as rom');
    db.tenantJoin(rowsQuery, 'clients as c', 'c.client_id', 'rom.client_id', { type: 'left' });
    const rows = await rowsQuery
      .where({
        'rom.integration_id': integration.integration_id,
      })
      .select([
        'rom.mapping_id',
        'rom.external_organization_id',
        'rom.external_organization_name',
        'rom.client_id',
        'rom.auto_sync_assets',
        'rom.auto_create_tickets',
        'rom.default_contact_id',
        'rom.contact_assignment_mode',
        'rom.billing_profile_id',
        'rom.last_synced_at',
        'c.client_name as client_name',
      ])
      .orderBy('rom.external_organization_name', 'asc');


    return { success: true, mappings: rows };
  } catch (error) {
    return { success: false, error: sanitizeError(error, 'Unable to load Tanium organization mappings.') };
  }
});

export const updateTaniumOrganizationMapping = withAdvancedAssetsAccess(async (
  user,
  { tenant },
  input: {
    mappingId: string;
    clientId?: string | null;
    autoSyncAssets?: boolean;
    autoCreateTickets?: boolean;
    defaultContactId?: string | null;
    /** FR-D3: off | suggest | auto. */
    contactAssignmentMode?: string;
    /** FR-F1: the organization's billing profile, or null. */
    billingProfileId?: string | null;
  }
) => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);
    const patch: Record<string, unknown> = {
      updated_at: knex.fn.now(),
    };
    if (typeof input.clientId !== 'undefined') patch.client_id = input.clientId || null;
    if (typeof input.autoSyncAssets !== 'undefined') patch.auto_sync_assets = input.autoSyncAssets;
    if (typeof input.autoCreateTickets !== 'undefined') patch.auto_create_tickets = input.autoCreateTickets;
    if (typeof input.defaultContactId !== 'undefined') patch.default_contact_id = input.defaultContactId || null;
    if (typeof input.contactAssignmentMode !== 'undefined') {
      if (!isRmmContactAssignmentMode(input.contactAssignmentMode)) {
        return { success: false, error: 'Invalid people mode' };
      }
      patch.contact_assignment_mode = input.contactAssignmentMode;
    }
    // FR-G4: a client change moves the organization's assets in the same
    // transaction as the mapping update, so the two can never disagree.
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const trxDb = tenantDb(trx, tenant);
      const existing = await trxDb.table('rmm_organization_mappings')
        .where({ mapping_id: input.mappingId })
        .forUpdate().first('client_id', 'integration_id', 'external_organization_id');
      if (!existing) throw new RmmOrganizationMappingNotFoundError();
      const requestedClientId = input.clientId;
      const requestedContactId = input.defaultContactId;
      const authorizedAssetIds = await authorizeRmmMappingUpdate(trx, tenant, user, {
        mapping: existing,
        provider: 'tanium',
        nextClientId: requestedClientId,
        contactId: requestedContactId,
        billingProfileId: input.billingProfileId,
      });
      if (requestedClientId !== undefined && requestedClientId !== existing.client_id && requestedContactId === undefined) {
        patch.default_contact_id = null;
      }


      // FR-F1: validated against the client the mapping ends up on, and
      // cleared by a client change whatever else the patch carries.
      const billingProfileId = await resolveMappingBillingProfileId(trx, tenant, {
        existingClientId: existing?.client_id ?? null,
        nextClientId: input.clientId,
        billingProfileId: input.billingProfileId,
      });
      if (typeof billingProfileId !== 'undefined') patch.billing_profile_id = billingProfileId;

      await trxDb.table('rmm_organization_mappings')
        .where({ mapping_id: input.mappingId })
        .update(patch);

      const nextClientId = patch.client_id as string | null | undefined;
      if (nextClientId && existing && String(existing.client_id ?? '') !== String(nextClientId)) {
        await moveRmmOrganizationAssets(trx, tenant, {
          authorizedAssetIds,
          integrationId: String(existing.integration_id),
          provider: 'tanium',
          externalOrganizationId: String(existing.external_organization_id),
          newClientId: String(nextClientId),
          actorUserId: (user as { user_id?: string }).user_id ?? null,
        });
      }
    });

    return { success: true };
  } catch (error) {
    if (error instanceof RmmOrganizationMappingNotFoundError) return { success: false, error: error.message };
    return { success: false, error: sanitizeError(error, 'Unable to update the Tanium organization mapping.') };
  }
});

export const triggerTaniumFullSync = withAdvancedAssetsAccess(async (_user, { tenant }) => {
  const permitted = await hasPermission(_user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  // Same signature and result shape as before; the work moved to a plain module
  // so the scheduled job can call it without a session or an acting user.
  return runTaniumDeviceSync({ tenant });
});
