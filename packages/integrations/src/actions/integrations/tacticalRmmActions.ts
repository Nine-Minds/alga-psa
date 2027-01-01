'use server';

import { isMspPrincipalUserType } from '@alga-psa/types';
import { createTacticalWebhookSecret } from '../../lib/rmm/tacticalrmm/webhookSecret';
import { authorizeRmmMappingUpdate, createRmmMappingAuthorization, RmmOrganizationMappingNotFoundError } from '../../lib/rmm/mappingAuthorization';
import axios, { AxiosError } from 'axios';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import type { Knex } from 'knex';
import { isAxiosUnauthorized, TacticalRmmClient, normalizeTacticalBaseUrl } from '../../lib/rmm/tacticalrmm/tacticalApiClient';
import { computeTacticalAgentStatus } from '../../lib/rmm/tacticalrmm/agentStatus';
import { getWebhookBaseUrl } from '../../utils/email/webhookHelpers';
import { isRmmContactAssignmentMode } from '@alga-psa/shared/rmm/userMatching';
import { countRmmOrganizationAssets, moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import { resolveMappingBillingProfileId } from '@alga-psa/shared/rmm/mappingBillingProfile';
import {
  TACTICAL_WEBHOOK_HEADER_NAME,
  TACTICAL_API_KEY_SECRET,
  TACTICAL_INSTANCE_URL_SECRET,
  TACTICAL_KNOX_PASSWORD_SECRET,
  TACTICAL_KNOX_TOKEN_SECRET,
  TACTICAL_KNOX_USERNAME_SECRET,
  TACTICAL_WEBHOOK_SECRET,
  type TacticalRmmAuthMode,
} from '../../lib/rmm/tacticalrmm/shared';
// Device sync and its helpers live in a plain lib module: exports from this
// 'use server' file are callable RPC endpoints, so an unguarded sync could not
// live here.
import {
  axiosErrorToMessage,
  buildConfiguredTacticalClient,
  createTacticalAssetRecord,
  extractOsFields,
  extractVitals,
  inferAssetTypeFromTacticalAgent,
  publishRmmSyncEvent,
  runTacticalRmmDeviceSync,
  tenantScopedTable,
  type TacticalDeviceSyncResult,
} from '../../lib/rmm/tacticalrmm/deviceSync';

const PROVIDER = 'tacticalrmm' as const;

/** Stands in for the integration id when authorizing against a tenant that has no Tactical row. */
const NO_INTEGRATION_ID = '00000000-0000-0000-0000-000000000000';

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '•'.repeat(value.length);
  return `${'•'.repeat(Math.max(0, value.length - 4))}${value.slice(-4)}`;
}

function normalizeBaseUrl(input: string): string {
  return normalizeTacticalBaseUrl(input);
}

async function upsertIntegrationRow(args: {
  tenant: string;
  instance_url: string;
  auth_mode: TacticalRmmAuthMode;
  is_active?: boolean;
  connected_at?: Date | null;
  sync_error?: string | null;
}) {
  const { knex } = await createTenantKnex();
  const now = new Date();
  const settings = { auth_mode: args.auth_mode };

  // Postgres: rely on unique (tenant, provider) to be idempotent.
  const insertRow = {
    tenant: args.tenant,
    provider: PROVIDER,
    instance_url: args.instance_url,
    is_active: args.is_active ?? false,
    connected_at: args.connected_at ?? null,
    sync_error: args.sync_error ?? null,
    settings,
    updated_at: now,
  };

  const res = await tenantScopedTable(knex, 'rmm_integrations', args.tenant)
    .insert(insertRow)
    .onConflict(['tenant', 'provider'])
    .merge({
      instance_url: args.instance_url,
      is_active: args.is_active ?? knex.raw('rmm_integrations.is_active'),
      connected_at: args.connected_at ?? knex.raw('rmm_integrations.connected_at'),
      sync_error: args.sync_error ?? null,
      settings,
      updated_at: now,
    })
    .returning(['integration_id', 'is_active', 'instance_url', 'settings', 'connected_at', 'sync_error']);

  const row = Array.isArray(res) ? res[0] : res;
  return row as {
    integration_id: string;
    is_active: boolean;
    instance_url: string | null;
    settings: any;
    connected_at: string | null;
    sync_error: string | null;
  };
}

export const getTacticalRmmSettings = withAuth(async (user, { tenant }): Promise<{
  success: boolean;
  error?: string;
  config?: {
    instanceUrl?: string;
    authMode: TacticalRmmAuthMode;
    isActive: boolean;
    connectedAt?: string | null;
    syncError?: string | null;
  };
  credentials?: {
    hasApiKey: boolean;
    apiKeyMasked?: string;
    hasKnoxCredentials: boolean;
    username?: string;
    hasKnoxToken: boolean;
    knoxTokenMasked?: string;
  };
}> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'read');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .first(['instance_url', 'is_active', 'connected_at', 'sync_error', 'settings']);

    const secretProvider = await getSecretProviderInstance();
    const [instanceUrlSecret, apiKey, username, token] = await Promise.all([
      secretProvider.getTenantSecret(tenant, TACTICAL_INSTANCE_URL_SECRET),
      secretProvider.getTenantSecret(tenant, TACTICAL_API_KEY_SECRET),
      secretProvider.getTenantSecret(tenant, TACTICAL_KNOX_USERNAME_SECRET),
      secretProvider.getTenantSecret(tenant, TACTICAL_KNOX_TOKEN_SECRET),
    ]);

    const authMode = (integration?.settings?.auth_mode as TacticalRmmAuthMode) || 'api_key';
    const instanceUrl = (integration?.instance_url as string | undefined) || instanceUrlSecret || undefined;

    return {
      success: true,
      config: {
        instanceUrl,
        authMode,
        isActive: Boolean(integration?.is_active),
        connectedAt: integration?.connected_at ?? null,
        syncError: integration?.sync_error ?? null,
      },
      credentials: {
        hasApiKey: Boolean(apiKey),
        apiKeyMasked: apiKey ? maskSecret(apiKey) : undefined,
        hasKnoxCredentials: Boolean(username),
        username: username || undefined,
        hasKnoxToken: Boolean(token),
        knoxTokenMasked: token ? maskSecret(token) : undefined,
      },
    };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const getTacticalRmmConnectionSummary = withAuth(async (
  user,
  { tenant }
): Promise<{
  success: boolean;
  error?: string;
  summary?: {
    isActive: boolean;
    instanceUrl?: string;
    authMode: TacticalRmmAuthMode;
    connectedAt?: string | null;
    lastSyncAt?: string | null;
    syncError?: string | null;
    counts: {
      mappedOrganizations: number;
      syncedDevices: number;
      activeAlerts: number;
      byAgentStatus: Record<string, number>;
    };
  };
}> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'read');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .first([
        'integration_id',
        'instance_url',
        'is_active',
        'connected_at',
        'last_sync_at',
        'sync_error',
        'settings',
      ]);

    const secretProvider = await getSecretProviderInstance();
    const instanceUrlSecret = await secretProvider.getTenantSecret(tenant, TACTICAL_INSTANCE_URL_SECRET);

    const authMode = (integration?.settings?.auth_mode as TacticalRmmAuthMode) || 'api_key';
    const instanceUrl = (integration?.instance_url as string | undefined) || instanceUrlSecret || undefined;

    if (!integration?.integration_id) {
      return {
        success: true,
        summary: {
          isActive: false,
          instanceUrl,
          authMode,
          connectedAt: null,
          lastSyncAt: null,
          syncError: null,
          counts: { mappedOrganizations: 0, syncedDevices: 0, activeAlerts: 0, byAgentStatus: {} },
        },
      };
    }

    const integrationId = integration.integration_id as string;

    const [
      mappedOrganizationsRow,
      syncedDevicesRow,
      activeAlertsRow,
      statusRows,
    ] = await Promise.all([
      tenantScopedTable(knex, 'rmm_organization_mappings', tenant)
        .where('integration_id', integrationId)
        .count<{ count: string }[]>('* as count')
        .first(),
      tenantScopedTable(knex, 'assets', tenant)
        .where('rmm_provider', PROVIDER)
        .whereNotNull('rmm_device_id')
        .count<{ count: string }[]>('* as count')
        .first(),
      tenantScopedTable(knex, 'rmm_alerts', tenant)
        .where({ integration_id: integrationId, status: 'active' })
        .count<{ count: string }[]>('* as count')
        .first(),
      tenantScopedTable(knex, 'assets', tenant)
        .where('rmm_provider', PROVIDER)
        .select('agent_status')
        .count<{ agent_status: string | null; count: string }[]>('* as count')
        .groupBy('agent_status'),
    ]);

    const byAgentStatus: Record<string, number> = {};
    for (const row of statusRows || []) {
      const key = row.agent_status || 'unknown';
      byAgentStatus[key] = Number(row.count || 0);
    }

    return {
      success: true,
      summary: {
        isActive: Boolean(integration.is_active),
        instanceUrl,
        authMode,
        connectedAt: integration.connected_at ?? null,
        lastSyncAt: integration.last_sync_at ?? null,
        syncError: integration.sync_error ?? null,
        counts: {
          mappedOrganizations: Number((mappedOrganizationsRow as any)?.count || 0),
          syncedDevices: Number((syncedDevicesRow as any)?.count || 0),
          activeAlerts: Number((activeAlertsRow as any)?.count || 0),
          byAgentStatus,
        },
      },
    };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const saveTacticalRmmConfiguration = withAuth(async (
  user,
  { tenant },
  input: {
    instanceUrl: string;
    authMode: TacticalRmmAuthMode;
    apiKey?: string;
    username?: string;
    password?: string;
  }
): Promise<{ success: boolean; error?: string }> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const instanceUrl = normalizeBaseUrl(input.instanceUrl);
  if (!instanceUrl) return { success: false, error: 'Instance URL is required' };

  try {
    const secretProvider = await getSecretProviderInstance();
    await secretProvider.setTenantSecret(tenant, TACTICAL_INSTANCE_URL_SECRET, instanceUrl);

    if (input.authMode === 'api_key') {
      const apiKey = (input.apiKey || '').trim();
      if (!apiKey) return { success: false, error: 'API key is required for API key auth mode' };
      await secretProvider.setTenantSecret(tenant, TACTICAL_API_KEY_SECRET, apiKey);

      // Clear Knox secrets when switching modes.
      await Promise.all([
        secretProvider.deleteTenantSecret(tenant, TACTICAL_KNOX_USERNAME_SECRET).catch(() => undefined),
        secretProvider.deleteTenantSecret(tenant, TACTICAL_KNOX_PASSWORD_SECRET).catch(() => undefined),
        secretProvider.deleteTenantSecret(tenant, TACTICAL_KNOX_TOKEN_SECRET).catch(() => undefined),
      ]);
    } else {
      const username = (input.username || '').trim();
      const password = (input.password || '').trim();
      if (!username || !password) {
        return { success: false, error: 'Username and password are required for Knox auth mode' };
      }
      await secretProvider.setTenantSecret(tenant, TACTICAL_KNOX_USERNAME_SECRET, username);
      await secretProvider.setTenantSecret(tenant, TACTICAL_KNOX_PASSWORD_SECRET, password);

      // Clear API key when switching modes.
      await Promise.all([
        secretProvider.deleteTenantSecret(tenant, TACTICAL_API_KEY_SECRET).catch(() => undefined),
      ]);
    }

    await upsertIntegrationRow({
      tenant,
      instance_url: instanceUrl,
      auth_mode: input.authMode,
      // Keep inactive until a successful connection test.
      is_active: false,
      connected_at: null,
      sync_error: null,
    });

    return { success: true };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const disconnectTacticalRmmIntegration = withAuth(async (
  user,
  { tenant }
): Promise<{ success: boolean; error?: string }> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const secretProvider = await getSecretProviderInstance();
    await Promise.all([
      secretProvider.deleteTenantSecret(tenant, TACTICAL_INSTANCE_URL_SECRET).catch(() => undefined),
      secretProvider.deleteTenantSecret(tenant, TACTICAL_API_KEY_SECRET).catch(() => undefined),
      secretProvider.deleteTenantSecret(tenant, TACTICAL_KNOX_USERNAME_SECRET).catch(() => undefined),
      secretProvider.deleteTenantSecret(tenant, TACTICAL_KNOX_PASSWORD_SECRET).catch(() => undefined),
      secretProvider.deleteTenantSecret(tenant, TACTICAL_KNOX_TOKEN_SECRET).catch(() => undefined),
    ]);

    const { knex } = await createTenantKnex();
    await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .update({ is_active: false, connected_at: null, sync_error: null, updated_at: new Date().toISOString() });

    return { success: true };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const testTacticalRmmConnection = withAuth(async (
  user,
  { tenant },
  input?: { totpCode?: string }
): Promise<{ success: boolean; error?: string; totpRequired?: boolean }> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const secretProvider = await getSecretProviderInstance();
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .first(['instance_url', 'settings']);

    const authMode = (integration?.settings?.auth_mode as TacticalRmmAuthMode) || 'api_key';
    const instanceUrl = normalizeBaseUrl(
      (integration?.instance_url as string | undefined) ||
      (await secretProvider.getTenantSecret(tenant, TACTICAL_INSTANCE_URL_SECRET)) ||
      ''
    );
    if (!instanceUrl) return { success: false, error: 'Instance URL is not configured' };

    if (authMode === 'api_key') {
      const apiKey = await secretProvider.getTenantSecret(tenant, TACTICAL_API_KEY_SECRET);
      if (!apiKey) return { success: false, error: 'API key is not configured' };

      await axios.get(new URL('/beta/v1/client/', instanceUrl).toString(), {
        headers: { 'X-API-KEY': apiKey },
        timeout: 15_000,
      });
    } else {
      const username = await secretProvider.getTenantSecret(tenant, TACTICAL_KNOX_USERNAME_SECRET);
      const password = await secretProvider.getTenantSecret(tenant, TACTICAL_KNOX_PASSWORD_SECRET);
      if (!username || !password) {
        return { success: false, error: 'Username/password are not configured' };
      }

      const check = await axios.post(new URL('/v2/checkcreds/', instanceUrl).toString(), {
        username,
        password,
      }, { timeout: 15_000 });

      const needsTotp = Boolean((check.data as any)?.totp);
      if (needsTotp && !input?.totpCode) {
        return { success: false, totpRequired: true, error: 'TOTP code required' };
      }

      const buildLoginPayload = (): Record<string, any> => {
        const payload: Record<string, any> = { username, password };
        if (needsTotp && input?.totpCode) {
          payload.twofactor = String(input.totpCode).trim();
        }
        return payload;
      };

      const extractToken = (data: any): string | undefined =>
        data?.token || data?.auth_token || data?.key;

      const doLogin = async (): Promise<string> => {
        const login = await axios.post(
          new URL('/v2/login/', instanceUrl).toString(),
          buildLoginPayload(),
          { timeout: 15_000 }
        );
        const token = extractToken(login.data);
        if (!token) throw new Error('Login succeeded but no token was returned');
        await secretProvider.setTenantSecret(tenant, TACTICAL_KNOX_TOKEN_SECRET, token);
        return token;
      };

      const verifyToken = async (token: string): Promise<void> => {
        await axios.get(new URL('/beta/v1/client/', instanceUrl).toString(), {
          headers: { Authorization: `Token ${token}` },
          timeout: 15_000,
        });
      };

      const token = await doLogin();
      try {
        await verifyToken(token);
      } catch (err) {
        // Best-effort retry once on 401 in case the token is stale/invalid immediately.
        if (isAxiosUnauthorized(err)) {
          const retryToken = await doLogin();
          await verifyToken(retryToken);
        } else {
          throw err;
        }
      }
    }

    await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .update({ is_active: true, connected_at: knex.fn.now(), sync_error: null, updated_at: new Date().toISOString() });

    return { success: true };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const syncTacticalRmmOrganizations = withAuth(async (
  user,
  { tenant }
): Promise<{
  success: boolean;
  error?: string;
  items_processed?: number;
  items_created?: number;
  items_updated?: number;
  items_failed?: number;
  errors?: string[];
}> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const errors: string[] = [];
  const actorUserId = (user as any)?.user_id as string | undefined;
  // Used for emitting failure events in the catch block.
  let integrationId: string | undefined;

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .first(['integration_id', 'instance_url', 'settings']);

    if (!integration?.integration_id) {
      return { success: false, error: 'Tactical RMM is not configured yet. Save settings first.' };
    }

    const integrationIdForEvents = String(integration.integration_id);
    integrationId = integrationIdForEvents;

    await publishRmmSyncEvent({
      eventType: 'RMM_SYNC_STARTED',
      tenantId: tenant,
      actorUserId,
      integrationId: integrationIdForEvents,
      syncType: 'organizations',
    });

    const authMode = (integration.settings?.auth_mode as TacticalRmmAuthMode) || 'api_key';
    const client = await buildConfiguredTacticalClient({
      tenant,
      instanceUrl: integration.instance_url,
      authMode,
    });

    const remoteClients = await client.listAllBeta<any>({ path: '/beta/v1/client/' });

    const existingRows = await tenantScopedTable(knex, 'rmm_organization_mappings', tenant)
      .where('integration_id', integration.integration_id)
      .select('external_organization_id');

    const existing = new Set(existingRows.map((r: any) => String(r.external_organization_id)));

    let created = 0;
    let updated = 0;

    for (const rc of remoteClients) {
      const externalId = String((rc as any).id ?? (rc as any).pk ?? (rc as any).client_id ?? '');
      if (!externalId) {
        errors.push('Client record missing id');
        continue;
      }

      const name =
        (rc as any).name ||
        (rc as any).client_name ||
        (rc as any).company_name ||
        (rc as any).organization ||
        externalId;

      if (existing.has(externalId)) updated += 1;
      else created += 1;

      await tenantScopedTable(knex, 'rmm_organization_mappings', tenant)
        .insert({
          tenant,
          integration_id: integration.integration_id,
          external_organization_id: externalId,
          external_organization_name: String(name),
          metadata: rc,
        })
        .onConflict(['tenant', 'integration_id', 'external_organization_id'])
        .merge({
          external_organization_name: String(name),
          metadata: rc,
          updated_at: new Date().toISOString(),
        });
    }

    await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where('provider', PROVIDER)
      .update({ last_sync_at: knex.fn.now(), sync_error: errors.length ? errors.slice(0, 5).join('; ') : null, updated_at: new Date().toISOString() });

    await publishRmmSyncEvent({
      eventType: 'RMM_SYNC_COMPLETED',
      tenantId: tenant,
      actorUserId,
      integrationId: integrationIdForEvents,
      syncType: 'organizations',
      itemsProcessed: remoteClients.length,
      itemsCreated: created,
      itemsUpdated: updated,
      itemsFailed: errors.length,
    });

    return {
      success: true,
      items_processed: remoteClients.length,
      items_created: created,
      items_updated: updated,
      items_failed: errors.length,
      errors: errors.length ? errors : undefined,
    };
  } catch (err) {
    if (integrationId) {
      await publishRmmSyncEvent({
        eventType: 'RMM_SYNC_FAILED',
        tenantId: tenant,
        actorUserId,
        integrationId,
        syncType: 'organizations',
        errorMessage: axiosErrorToMessage(err),
      });
    }
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const syncTacticalRmmDevices = withAuth(async (
  user,
  { tenant }
): Promise<TacticalDeviceSyncResult> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  // The work itself lives in the lib module so the scheduled job can call it
  // without an acting user; passing actorUserId here keeps a manual run
  // attributed to the operator who pressed the button.
  return runTacticalRmmDeviceSync({
    tenant,
    actorUserId: (user as any)?.user_id as string | undefined,
  });
});

export const listTacticalRmmOrganizationMappings = withAuth(async (
  user,
  { tenant }
): Promise<{
  success: boolean;
  error?: string;
  mappings?: Array<{
    mapping_id: string;
    external_organization_id: string;
    external_organization_name: string | null;
    client_id: string | null;
    default_contact_id: string | null;
    contact_assignment_mode: string;
    billing_profile_id: string | null;
    company_name?: string | null;
    auto_sync_assets: boolean;
    metadata?: Record<string, unknown> | null;
  }>;
}> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'read');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx) => {
      const integration = await tenantScopedTable(trx, 'rmm_integrations', tenant)
        .where({ provider: PROVIDER })
        .first(['integration_id']);

      if (!integration?.integration_id) {
        return { success: true, mappings: [] };
      }

      const db = tenantDb(trx, tenant);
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
          'rom.default_contact_id',
          'rom.contact_assignment_mode',
          'rom.billing_profile_id',
          'rom.auto_sync_assets',
          'rom.metadata',
          trx.raw('c.client_name as company_name'),
        ])
        .orderBy('rom.external_organization_name', 'asc');

      const auth = createRmmMappingAuthorization(trx, tenant, user);
      const mappings: typeof rows = [];
      for (const row of rows) {
        if (!await auth.permitsIntegration('read', integration.integration_id, row.client_id)) continue;
        if (row.default_contact_id && (!row.client_id || !await auth.permitsContact(row.default_contact_id, row.client_id))) {
          row.default_contact_id = null;
        }
        mappings.push(row);
      }
      return { success: true, mappings };
    });
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const updateTacticalRmmOrganizationMapping = withAuth(async (
  user,
  { tenant },
  input: {
    mappingId: string;
    clientId?: string | null;
    defaultContactId?: string | null;
    autoSyncAssets?: boolean;
    /** FR-D3: off | suggest | auto. */
    contactAssignmentMode?: string;
    /** FR-F1: the organization's billing profile, or null. */
    billingProfileId?: string | null;
  }
): Promise<{ success: boolean; error?: string }> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  try {
    const { knex } = await createTenantKnex();
    const patch: Record<string, any> = {};
    if (typeof input.clientId !== 'undefined') patch.client_id = input.clientId;
    if (typeof input.defaultContactId !== 'undefined') patch.default_contact_id = input.defaultContactId || null;
    if (typeof input.autoSyncAssets !== 'undefined') patch.auto_sync_assets = input.autoSyncAssets;
    if (typeof input.contactAssignmentMode !== 'undefined') {
      if (!isRmmContactAssignmentMode(input.contactAssignmentMode)) {
        return { success: false, error: 'Invalid people mode' };
      }
      patch.contact_assignment_mode = input.contactAssignmentMode;
    }
    if (!Object.keys(patch).length && typeof input.billingProfileId === 'undefined') {
      return { success: true };
    }

    // FR-G4: a client change moves the organization's assets in the same
    // transaction as the mapping update, so the two can never disagree.
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const existing = await tenantScopedTable(trx, 'rmm_organization_mappings', tenant)
        .where({ mapping_id: input.mappingId })
        .forUpdate().first(['client_id', 'integration_id', 'external_organization_id']);
      if (!existing) throw new RmmOrganizationMappingNotFoundError();
      const requestedClientId = input.clientId;
      const requestedContactId = input.defaultContactId;
      const authorizedAssetIds = await authorizeRmmMappingUpdate(trx, tenant, user, {
        mapping: existing,
        provider: PROVIDER,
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

      await tenantScopedTable(trx, 'rmm_organization_mappings', tenant)
        .where({ mapping_id: input.mappingId })
        .update({ ...patch, updated_at: trx.fn.now() });

      const nextClientId = typeof patch.client_id === 'undefined' ? undefined : patch.client_id;
      if (nextClientId && existing && String(existing.client_id ?? '') !== String(nextClientId)) {
        await moveRmmOrganizationAssets(trx, tenant, {
          authorizedAssetIds,
          integrationId: String(existing.integration_id),
          provider: PROVIDER,
          externalOrganizationId: String(existing.external_organization_id),
          newClientId: String(nextClientId),
          actorUserId: (user as { user_id?: string }).user_id ?? null,
        });
      }
    });

    return { success: true };
  } catch (err) {
    if (err instanceof RmmOrganizationMappingNotFoundError) return { success: false, error: err.message };
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

function tacticalWebhookInfo(rotate: boolean) {
  return withAuth(async (
    user,
    { tenant }
  ): Promise<{
    success: boolean;
    error?: string;
    /** Why there is no webhook. The settings panel words each case itself. */
    code?: 'forbidden' | 'not_configured' | 'unavailable';
    webhook?: {
      url: string;
      headerName: string;
      secret: string;
      payloadTemplate: string;
    };
  }> => {
    const forbidden = { success: false, error: 'Forbidden', code: 'forbidden' } as const;
    if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'system_settings', 'update')) {
      return forbidden;
    }

    try {
      const { knex } = await createTenantKnex();
      const outcome = await withTransaction(knex, async (trx) => {
        // Serialize generation and explicit rotation for this integration.
        const integration = await tenantDb(trx, tenant).table('rmm_integrations')
          .where({ provider: PROVIDER }).forUpdate().first('integration_id');
        const auth = createRmmMappingAuthorization(trx, tenant, user);
        const { subject } = await auth.context();
        // Authorization comes before the missing-row answer: a scoped caller is refused either way.
        // With no row, the placeholder id matches no record-selecting rule, so narrowed callers fail.
        const integrationId = integration?.integration_id ?? NO_INTEGRATION_ID;
        if (subject.clientId || !await auth.permitsIntegration('update', integrationId, null)) {
          return { code: 'forbidden' as const };
        }
        if (!integration) return { code: 'not_configured' as const };

        const provider = await getSecretProviderInstance();
        if (!rotate) {
          const current = await provider.getTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET);
          if (current) return { secret: current };
        }
        const replacement = createTacticalWebhookSecret();
        await provider.setTenantSecret(tenant, TACTICAL_WEBHOOK_SECRET, replacement);
        return { secret: replacement };
      });
      if (outcome.code === 'forbidden') return forbidden;
      if (outcome.code === 'not_configured') {
        return { success: false, error: 'Tactical RMM is not configured.', code: outcome.code };
      }
      const { secret } = outcome;

      const baseUrl = getWebhookBaseUrl();
      const cleanBaseUrl = baseUrl.replace(/\/$/, '');
      const url = `${cleanBaseUrl}/api/webhooks/tacticalrmm?tenant=${encodeURIComponent(tenant)}`;

      const payloadTemplate = JSON.stringify({
        agent_id: '<TACTICAL_AGENT_ID>',
        alert_id: '<ALERT_ID_OPTIONAL>',
        event: 'trigger|resolve',
        severity: 'critical|major|moderate|minor|none',
        message: '<ALERT_MESSAGE>',
        alert_time: '<ISO_TIMESTAMP>',
        client_id: '<TACTICAL_CLIENT_ID_OPTIONAL>',
        site_id: '<TACTICAL_SITE_ID_OPTIONAL>',
      }, null, 2);

      return {
        success: true,
        webhook: {
          url,
          headerName: TACTICAL_WEBHOOK_HEADER_NAME,
          secret,
          payloadTemplate,
        },
      };
    } catch {
      return { success: false, error: 'Webhook secret storage is unavailable.', code: 'unavailable' };
    }
  });
}

export const getTacticalRmmWebhookInfo = tacticalWebhookInfo(false);
export const rotateTacticalRmmWebhookSecret = tacticalWebhookInfo(true);

function mapTacticalSeverity(input: any): 'critical' | 'major' | 'moderate' | 'minor' | 'none' {
  const raw = String(input || '').toLowerCase();
  if (!raw) return 'none';
  if (raw.includes('crit')) return 'critical';
  if (raw.includes('major') || raw.includes('high')) return 'major';
  if (raw.includes('moder')) return 'moderate';
  if (raw.includes('minor') || raw.includes('low')) return 'minor';
  return 'none';
}

export const backfillTacticalRmmAlerts = withAuth(async (
  user,
  { tenant }
): Promise<{
  success: boolean;
  error?: string;
  items_processed?: number;
  items_created?: number;
  items_updated?: number;
  items_failed?: number;
  errors?: string[];
}> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const errors: string[] = [];
  const actorUserId = (user as any)?.user_id as string | undefined;
  // Used for emitting failure events in the catch block.
  let integrationId: string | undefined;

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where({ provider: PROVIDER })
      .first(['integration_id', 'instance_url', 'settings']);

    if (!integration?.integration_id) {
      return { success: false, error: 'Tactical RMM is not configured yet. Save settings first.' };
    }

    const integrationIdForEvents = String(integration.integration_id);
    integrationId = integrationIdForEvents;

    await publishRmmSyncEvent({
      eventType: 'RMM_SYNC_STARTED',
      tenantId: tenant,
      actorUserId,
      integrationId: integrationIdForEvents,
      syncType: 'alerts',
    });

    // A manual backfill is one reconciliation cycle: active alerts in
    // Tactical flow through the shared pipeline (rules, dedup, windows,
    // ticketing) and stale poller-ingested alerts get synthesized resets.
    const [{ runRmmAlertReconciliation }, { buildRmmAlertPipelineDeps }] = await Promise.all([
      import('@alga-psa/shared/rmm/alerts'),
      import('../../lib/rmm/alerts/pipelineDeps'),
    ]);
    await import('../../lib/rmm/tacticalrmm/alertFetcher'); // registers the fetcher

    const result = await runRmmAlertReconciliation(
      { knex, deps: buildRmmAlertPipelineDeps() },
      { tenantId: tenant, integrationId: integrationIdForEvents, provider: PROVIDER }
    );
    errors.push(...result.warnings);

    await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where({ provider: PROVIDER })
      .update({ last_sync_at: knex.fn.now(), sync_error: errors.length ? errors.slice(0, 5).join('; ') : null, updated_at: new Date().toISOString() });

    await publishRmmSyncEvent({
      eventType: 'RMM_SYNC_COMPLETED',
      tenantId: tenant,
      actorUserId,
      integrationId: integrationIdForEvents,
      syncType: 'alerts',
      itemsProcessed: result.remoteActive,
      itemsCreated: result.ingested,
      itemsUpdated: result.resetsSynthesized,
      itemsFailed: errors.length,
    });

    return {
      success: true,
      items_processed: result.remoteActive,
      items_created: result.ingested,
      items_updated: result.resetsSynthesized,
      items_failed: errors.length,
      errors: errors.length ? errors : undefined,
    };
  } catch (err) {
    if (integrationId) {
      await publishRmmSyncEvent({
        eventType: 'RMM_SYNC_FAILED',
        tenantId: tenant,
        actorUserId,
        integrationId,
        syncType: 'alerts',
        errorMessage: axiosErrorToMessage(err),
      });
    }
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

function normalizeSoftwareName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\w\s.+-]/g, '');
}

async function findOrCreateSoftwareCatalogEntry(
  knex: any,
  tenant: string,
  input: { name: string; publisher?: string | null }
): Promise<string> {
  const normalizedName = normalizeSoftwareName(input.name);
  const publisher = input.publisher ? String(input.publisher).trim() : null;

  const existing = await tenantScopedTable(knex, 'software_catalog', tenant)
    .where({ normalized_name: normalizedName, publisher })
    .first(['software_id']);
  if (existing?.software_id) return existing.software_id;

  const [row] = await tenantScopedTable(knex, 'software_catalog', tenant)
    .insert({
      tenant,
      name: input.name.trim(),
      normalized_name: normalizedName,
      publisher,
      category: 'application',
      software_type: 'application',
      is_managed: false,
      is_security_relevant: false,
    })
    .returning(['software_id']);

  return row.software_id;
}

async function syncAssetSoftwareToNormalizedTables(
  knex: any,
  tenant: string,
  assetId: string,
  softwareList: Array<{ name: string; version?: string | null; publisher?: string | null; installPath?: string | null }>,
  syncTimestamp: Date
): Promise<{ installed: number; uninstalled: number; catalogCreated: number }> {
  const stats = { installed: 0, uninstalled: 0, catalogCreated: 0 };

  const currentSoftware = await tenantScopedTable(knex, 'asset_software', tenant)
    .where({ asset_id: assetId, is_current: true })
    .select('software_id');
  const currentSoftwareIds = new Set<string>(
    currentSoftware.map((s: { software_id: unknown }) => String(s.software_id))
  );

  const seenSoftwareIds = new Set<string>();

  for (const sw of softwareList) {
    if (!sw?.name) continue;

    const softwareId = await findOrCreateSoftwareCatalogEntry(knex, tenant, {
      name: sw.name,
      publisher: sw.publisher || null,
    });

    seenSoftwareIds.add(softwareId);

    const existing = await tenantScopedTable(knex, 'asset_software', tenant)
      .where({ asset_id: assetId, software_id: softwareId })
      .first();

    if (existing) {
      const updateData: Record<string, any> = {
        last_seen_at: syncTimestamp,
        version: sw.version || existing.version,
        install_path: sw.installPath || existing.install_path,
      };

      if (!existing.is_current) {
        updateData.is_current = true;
        updateData.uninstalled_at = null;
        stats.installed += 1;
      }

      await tenantScopedTable(knex, 'asset_software', tenant)
        .where({ asset_id: assetId, software_id: softwareId })
        .update(updateData);
    } else {
      await tenantScopedTable(knex, 'asset_software', tenant).insert({
        tenant,
        asset_id: assetId,
        software_id: softwareId,
        version: sw.version || null,
        install_path: sw.installPath || null,
        first_seen_at: syncTimestamp,
        last_seen_at: syncTimestamp,
        is_current: true,
      });
      stats.installed += 1;
      stats.catalogCreated += 1;
    }
  }

  for (const softwareId of currentSoftwareIds) {
    if (!seenSoftwareIds.has(softwareId)) {
      await tenantScopedTable(knex, 'asset_software', tenant)
        .where({ asset_id: assetId, software_id: softwareId, is_current: true })
        .update({ is_current: false, uninstalled_at: syncTimestamp });
      stats.uninstalled += 1;
    }
  }

  return stats;
}

export const ingestTacticalRmmSoftwareInventory = withAuth(async (
  user,
  { tenant }
): Promise<{
  success: boolean;
  error?: string;
  items_processed?: number;
  items_created?: number;
  items_updated?: number;
  items_failed?: number;
  errors?: string[];
}> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const errors: string[] = [];

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where({ provider: PROVIDER })
      .first(['integration_id', 'instance_url', 'settings']);

    if (!integration?.integration_id) {
      return { success: false, error: 'Tactical RMM is not configured yet. Save settings first.' };
    }

    const authMode = (integration.settings?.auth_mode as TacticalRmmAuthMode) || 'api_key';
    const client = await buildConfiguredTacticalClient({
      tenant,
      instanceUrl: integration.instance_url,
      authMode,
    });

    // GET /software/ returns one row per agent: { id, agent: <numeric pk>, software: [...] }.
    // The pk is not the agent_id our mappings key on, so the agent list bridges the two.
    const res = await client.request<any>({ method: 'GET', path: '/software/' });

    const rows: any[] = Array.isArray(res)
      ? res
      : Array.isArray((res as any)?.results)
        ? (res as any).results
        : [];

    const mappings = await tenantScopedTable(knex, 'tenant_external_entity_mappings', tenant)
      .where({ integration_type: PROVIDER, alga_entity_type: 'asset' })
      .select(['external_entity_id', 'alga_entity_id']);

    const assetIdByAgentId = new Map<string, string>();
    for (const m of mappings) {
      assetIdByAgentId.set(String((m as any).external_entity_id), String((m as any).alga_entity_id));
    }

    const agentIdByPk = new Map<string, string>();
    if (rows.some((r) => r && typeof r === 'object' && !('agent_id' in r) && 'agent' in r)) {
      const agents = await client.listAllBeta<any>({ path: '/beta/v1/agent/' });
      for (const a of agents) {
        const pk = a?.id ?? a?.pk;
        const agentId = a?.agent_id;
        if (pk !== undefined && pk !== null && agentId) agentIdByPk.set(String(pk), String(agentId));
      }
    }

    const softwareByAgent = new Map<string, Array<{ name: string; version?: string | null; publisher?: string | null; installPath?: string | null }>>();
    for (const r of rows) {
      const agentId = r?.agent_id
        ? String(r.agent_id)
        : agentIdByPk.get(String(r?.agent ?? r?.device_id ?? r?.device ?? '')) ?? '';
      if (!agentId) continue;

      const items: any[] = Array.isArray(r?.software) ? r.software : [r];
      const list = softwareByAgent.get(agentId) || [];
      for (const item of items) {
        const name = String(item?.name ?? item?.software_name ?? item?.product_name ?? '').trim();
        if (!name) continue;
        list.push({
          name,
          version: item?.version ? String(item.version) : null,
          publisher: item?.publisher ? String(item.publisher) : null,
          installPath: item?.install_path ? String(item.install_path) : (item?.location ? String(item.location) : null),
        });
      }
      if (list.length) softwareByAgent.set(agentId, list);
    }

    const syncTs = new Date();
    let processed = 0;
    let updatedAssets = 0;
    let installed = 0;

    for (const [agentId, softwareList] of softwareByAgent.entries()) {
      processed += softwareList.length;
      const assetId = assetIdByAgentId.get(agentId);
      if (!assetId) continue;
      try {
        const stats = await syncAssetSoftwareToNormalizedTables(knex, tenant, assetId, softwareList, syncTs);
        installed += stats.installed;
        updatedAssets += 1;
      } catch {
        errors.push(`Failed to ingest software for agent ${agentId}.`);
      }
    }

    await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where({ provider: PROVIDER })
      .update({ last_sync_at: knex.fn.now(), sync_error: errors.length ? errors.slice(0, 5).join('; ') : null, updated_at: new Date().toISOString() });

    return {
      success: true,
      items_processed: processed,
      items_created: installed,
      items_updated: updatedAssets,
      items_failed: errors.length,
      errors: errors.length ? errors : undefined,
    };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});

export const syncTacticalRmmSingleAgent = withAuth(async (
  user,
  { tenant },
  input: { agentId: string }
): Promise<{ success: boolean; error?: string; updated?: boolean; assetId?: string | null }> => {
  const permitted = await hasPermission(user as any, 'system_settings', 'update');
  if (!permitted) return { success: false, error: 'Forbidden' };

  const agentId = String(input.agentId || '').trim();
  if (!agentId) return { success: false, error: 'agentId is required' };

  try {
    const { knex } = await createTenantKnex();
    const integration = await tenantScopedTable(knex, 'rmm_integrations', tenant)
      .where({ provider: PROVIDER })
      .first(['integration_id', 'instance_url', 'settings']);

    if (!integration?.integration_id) {
      return { success: false, error: 'Tactical RMM is not configured yet. Save settings first.' };
    }

    const authMode = (integration.settings?.auth_mode as TacticalRmmAuthMode) || 'api_key';
    const client = await buildConfiguredTacticalClient({
      tenant,
      instanceUrl: integration.instance_url,
      authMode,
    });

    const agent = await client.request<any>({ method: 'GET', path: `/beta/v1/agent/${encodeURIComponent(agentId)}/` });

    const mapping = await tenantScopedTable(knex, 'tenant_external_entity_mappings', tenant)
      .where({
        integration_type: PROVIDER,
        alga_entity_type: 'asset',
        external_entity_id: agentId,
      })
      .first(['id', 'alga_entity_id', 'external_realm_id']);

    if (!mapping?.alga_entity_id) {
      return { success: true, updated: false, assetId: null };
    }

    const assetIdText = String(mapping.alga_entity_id);
    const externalOrgId = String(
      (agent as any).client_id ??
      (agent as any).client ??
      (mapping.external_realm_id ?? '')
    );

    const lastSeen = (agent as any).last_seen || (agent as any).lastSeen || null;
    const offlineTime = (agent as any).offline_time ?? (agent as any).offlineTime ?? null;
    const overdueTime = (agent as any).overdue_time ?? (agent as any).overdueTime ?? null;
    const status = computeTacticalAgentStatus({
      lastSeen,
      offlineTimeMinutes: offlineTime,
      overdueTimeMinutes: overdueTime,
    });

    const deviceName = String((agent as any).hostname || (agent as any).name || (agent as any).computer_name || agentId);
    const osFields = extractOsFields(agent);
    const agentVersion = (agent as any).agent_version ?? (agent as any).version ?? null;
    const vitals = extractVitals(agent);

    const siteId = String((agent as any).site_id ?? (agent as any).site ?? '');
    const siteName = (agent as any).site_name ? String((agent as any).site_name) : undefined;

    const assetRow = await tenantScopedTable(knex, 'assets', tenant)
      .whereRaw('assets.asset_id::text = ?', [assetIdText])
      .first(['asset_type']);

    await tenantScopedTable(knex, 'assets', tenant)
      .whereRaw('assets.asset_id::text = ?', [assetIdText])
      .update({
        name: deviceName,
        rmm_provider: PROVIDER,
        rmm_device_id: agentId,
        rmm_organization_id: externalOrgId || null,
        agent_status: status,
        last_seen_at: lastSeen ? new Date(lastSeen) : null,
        last_rmm_sync_at: knex.fn.now(),
      });

    if (assetRow?.asset_type === 'server') {
      await tenantScopedTable(knex, 'server_assets', tenant)
        .insert({
          tenant,
          asset_id: knex.raw('?::uuid', [assetIdText]),
          os_type: osFields.os_type,
          os_version: osFields.os_version,
          agent_version: agentVersion ? String(agentVersion) : null,
          current_user: vitals.current_user,
          uptime_seconds: vitals.uptime_seconds,
          lan_ip: vitals.lan_ip,
          wan_ip: vitals.wan_ip,
        })
        .onConflict(['tenant', 'asset_id'])
        .merge({
          os_type: osFields.os_type,
          os_version: osFields.os_version,
          agent_version: agentVersion ? String(agentVersion) : null,
          current_user: vitals.current_user,
          uptime_seconds: vitals.uptime_seconds,
          lan_ip: vitals.lan_ip,
          wan_ip: vitals.wan_ip,
        });
    } else {
      await tenantScopedTable(knex, 'workstation_assets', tenant)
        .insert({
          tenant,
          asset_id: knex.raw('?::uuid', [assetIdText]),
          os_type: osFields.os_type,
          os_version: osFields.os_version,
          agent_version: agentVersion ? String(agentVersion) : null,
          current_user: vitals.current_user,
          uptime_seconds: vitals.uptime_seconds,
          lan_ip: vitals.lan_ip,
          wan_ip: vitals.wan_ip,
        })
        .onConflict(['tenant', 'asset_id'])
        .merge({
          os_type: osFields.os_type,
          os_version: osFields.os_version,
          agent_version: agentVersion ? String(agentVersion) : null,
          current_user: vitals.current_user,
          uptime_seconds: vitals.uptime_seconds,
          lan_ip: vitals.lan_ip,
          wan_ip: vitals.wan_ip,
        });
    }

    await tenantScopedTable(knex, 'tenant_external_entity_mappings', tenant)
      .where({ id: mapping.id })
      .update({
        external_realm_id: externalOrgId || mapping.external_realm_id,
        sync_status: 'synced',
        last_synced_at: knex.fn.now(),
        metadata: {
          site_id: siteId || undefined,
          site_name: siteName || undefined,
          raw: agent,
        },
      });

    return { success: true, updated: true, assetId: assetIdText };
  } catch (err) {
    return { success: false, error: axiosErrorToMessage(err) };
  }
});
