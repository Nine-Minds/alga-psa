'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { TIER_FEATURES, type IUserWithRoles } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createAssetReadContext, isAssetClientActionAllowed } from '@alga-psa/authorization/assetReadAuthorization';
import {
  ACTION1_ALERT_SIGNAL_IDS, ACTION1_CLIENT_ID_SECRET, ACTION1_CLIENT_SECRET_SECRET, Action1Error, action1ErrorMessage,
  action1RegionForOrigin, action1RegionOrigin, action1RegionSchema, parseAction1Settings, validateAction1ClientId,
  validateAction1ClientSecret, type Action1AlertSignalId,
} from '../../integrations/action1/contracts';
import { buildAction1Client, discoverAction1Organizations, runAction1DeviceSync, ACTION1_PROVIDER } from '../../integrations/action1/service';

/** Authenticated, tier-gated and permission-gated, with provider failures
 * mapped to messages written for the operator. */
function action<A extends unknown[], R>(permission: 'read' | 'update', handler: (user: IUserWithRoles, tenant: string, ...args: A) => Promise<R>) {
  return withAuth(async (user, { tenant }, ...args: A): Promise<{ success: true; data: R } | { success: false; error: string }> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS);
    if (!await hasPermission(user, 'system_settings', permission)) return { success: false, error: 'Forbidden' };
    try { return { success: true, data: await handler(user, tenant, ...args) }; }
    catch (error) { return { success: false, error: action1ErrorMessage(error) }; }
  });
}

export const getAction1Settings = action('read', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const row = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('integration_id', 'instance_url', 'is_active', 'settings');
  const secrets = await getSecretProviderInstance();
  const [clientId, clientSecret] = await Promise.all([
    secrets.getTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET),
    secrets.getTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET),
  ]);
  const mappings: Array<{
    mapping_id: string; external_organization_name: string; external_organization_id: string;
    client_id: string | null; contact_assignment_mode: string; last_synced_at: string | null;
  }> = row ? await db.table('rmm_organization_mappings').where({ integration_id: row.integration_id })
    .select('mapping_id', 'external_organization_name', 'external_organization_id', 'client_id', 'contact_assignment_mode', 'last_synced_at')
    .orderBy('external_organization_name') : [];
  // Only presence; never the credential values.
  return {
    isActive: Boolean(row?.is_active), region: action1RegionForOrigin(row?.instance_url),
    integrationId: (row?.integration_id as string | undefined) ?? null,
    hasClientId: Boolean(clientId), hasClientSecret: Boolean(clientSecret), mappings,
    alerts: parseAction1Settings(row?.settings).alerts,
  };
});

/**
 * The four condition signals are opt-in per integration, each with its own
 * grace period. They are stored under `settings.action1.alerts` and merged in
 * place so the device-sync and alert-polling schedule blocks are untouched.
 */
export const updateAction1AlertSettings = action('update', async (_user, tenant, input: {
  signals: Partial<Record<Action1AlertSignalId, { enabled: boolean; graceMinutes: number }>>;
}) => {
  const parsed = z.object({
    signals: z.record(
      z.enum(ACTION1_ALERT_SIGNAL_IDS as [Action1AlertSignalId, ...Action1AlertSignalId[]]),
      z.object({ enabled: z.boolean(), graceMinutes: z.number().int().min(0).max(7 * 24 * 60) }),
    ),
  }).safeParse(input);
  if (!parsed.success) throw new Action1Error('Invalid Action1 alert settings.');
  const { knex } = await createTenantKnex();
  await knex.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:action1:configuration`]);
    const db = tenantDb(trx, tenant);
    const row = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).forUpdate().first('integration_id', 'settings');
    if (!row) throw new Action1Error('Action1 is not configured.');
    const settings = (typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings ?? {}) as Record<string, unknown>;
    const own = (settings.action1 ?? {}) as Record<string, unknown>;
    const alerts = { ...((own.alerts ?? {}) as Record<string, unknown>), ...parsed.data.signals };
    const next = { ...settings, action1: { ...own, alerts } };
    await db.table('rmm_integrations').where({ integration_id: row.integration_id })
      .update({ settings: JSON.stringify(next), updated_at: trx.fn.now() });
  });
  return { saved: true };
});

export const saveAction1Configuration = action('update', async (_user, tenant, input: { region: string; clientId?: string; clientSecret?: string }) => {
  const parsed = z.object({
    region: action1RegionSchema,
    clientId: z.string().trim().max(1024).optional(),
    clientSecret: z.string().trim().max(1024).optional(),
  }).safeParse(input);
  if (!parsed.success) throw new Action1Error('Select an Action1 region and enter the client ID and secret.');
  const instanceUrl = action1RegionOrigin(parsed.data.region);
  const { knex } = await createTenantKnex();
  const secrets = await getSecretProviderInstance();
  const previous: Record<string, string | null | undefined> = {};
  const changed: string[] = [];
  try {
    await knex.transaction(async trx => {
      // Serialize credential changes even before an integration row exists.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:action1:configuration`]);
      previous[ACTION1_CLIENT_ID_SECRET] = await secrets.getTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET);
      previous[ACTION1_CLIENT_SECRET_SECRET] = await secrets.getTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET);
      const clientId = validateAction1ClientId(parsed.data.clientId || previous[ACTION1_CLIENT_ID_SECRET]);
      const clientSecret = validateAction1ClientSecret(parsed.data.clientSecret || previous[ACTION1_CLIENT_SECRET_SECRET]);
      const db = tenantDb(trx, tenant);
      const existing = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first();
      if (existing && existing.instance_url !== instanceUrl) {
        const mapping = await db.table('rmm_organization_mappings').where({ integration_id: existing.integration_id }).first('mapping_id');
        if (mapping) throw new Action1Error('The region cannot change after organizations have been discovered. Use a separate integration environment.');
        if (!parsed.data.clientId || !parsed.data.clientSecret) throw new Action1Error('Enter a new client ID and secret when changing the Action1 region.');
      }
      if (parsed.data.clientId) {
        await secrets.setTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET, clientId);
        changed.push(ACTION1_CLIENT_ID_SECRET);
      }
      if (parsed.data.clientSecret) {
        await secrets.setTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET, clientSecret);
        changed.push(ACTION1_CLIENT_SECRET_SECRET);
      }
      // Saving credentials sends no request and schedules nothing; a passing
      // connection test is what activates the integration.
      await db.table('rmm_integrations').insert({
        tenant, provider: ACTION1_PROVIDER, instance_url: instanceUrl, is_active: false,
        settings: JSON.stringify({ deviceSync: { enabled: false }, alertPolling: { enabled: false } }),
      }).onConflict(['tenant', 'provider']).merge({ instance_url: instanceUrl, is_active: false, updated_at: new Date().toISOString() });
    });
  } catch (error) {
    for (const name of changed) await secrets.setTenantSecret(tenant, name, previous[name] ?? null);
    throw error;
  }
  return { saved: true };
});

export const testAction1Connection = action('update', async (_user, tenant) => {
  const { knex, integration, client } = await buildAction1Client(tenant);
  const organizations = await client.listOrganizations({ limit: 1, priority: 'interactive' });
  const activated = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ integration_id: integration.integration_id, instance_url: integration.instance_url, updated_at: integration.configuration_version })
    .update({ is_active: true, connected_at: knex.fn.now(), updated_at: knex.fn.now() });
  if (!activated) throw new Action1Error('The Action1 configuration changed during the connection test. Please test again.');
  return { reachable: true, organizations: organizations.length };
});

export const syncAction1Organizations = action('update', async (_user, tenant) => ({ organizations: await discoverAction1Organizations(tenant) }));

export const updateAction1Mapping = action('update', async (user, tenant, input: {
  mappingId: string; clientId: string | null; assignByUser: boolean; expectedClientId?: string | null;
}) => {
  const parsed = z.object({
    mappingId: z.string().uuid(), clientId: z.string().uuid().nullable(),
    expectedClientId: z.string().uuid().nullable().optional(), assignByUser: z.boolean(),
  }).safeParse(input);
  if (!parsed.success) throw new Action1Error('Invalid organization mapping.');
  const { mappingId, clientId, assignByUser } = parsed.data;
  const { knex } = await createTenantKnex();
  await knex.transaction(async trx => {
    const db = tenantDb(trx, tenant);
    const integration = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('integration_id');
    if (!integration) throw new Action1Error('Action1 is not configured.');
    const mapping = await db.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: mappingId }).forUpdate().first();
    if (!mapping) throw new Action1Error('Organization mapping not found.');
    if (parsed.data.expectedClientId !== undefined && mapping.client_id !== parsed.data.expectedClientId) {
      throw new Action1Error('The organization mapping changed. Reload settings before changing its client.');
    }
    if (clientId) {
      if (!await db.table('clients').where({ client_id: clientId }).first('client_id')) throw new Action1Error('Client not found.');
      const clientScope = await createClientScopeContext(trx, tenant, user);
      if (!await clientScope.permits('client', clientId)) throw new Action1Error('Permission denied: Cannot map this client.');
    }
    const clientChanged = clientId !== mapping.client_id;
    if (clientChanged && !await hasPermission(user, 'asset', 'update')) throw new Action1Error('Permission denied: Cannot move assets.');
    await db.table('rmm_organization_mappings').where({ mapping_id: mappingId }).update({
      client_id: clientId, contact_assignment_mode: assignByUser ? 'auto' : 'off',
      ...(clientChanged ? { default_contact_id: null, billing_profile_id: null } : {}), updated_at: trx.fn.now(),
    });
    if (clientChanged && clientId) await moveRmmOrganizationAssets(trx, tenant, {
      integrationId: integration.integration_id, provider: ACTION1_PROVIDER,
      externalOrganizationId: mapping.external_organization_id, newClientId: clientId, actorUserId: user.user_id,
    });
  });
  return { saved: true };
});

export const syncAction1Devices = action('update', async (user, tenant) => {
  if (!await hasPermission(user, 'asset', 'create') || !await hasPermission(user, 'asset', 'update')) {
    throw new Action1Error('Permission denied: Cannot sync assets.');
  }
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const integration = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('integration_id');
  if (!integration) throw new Action1Error('Action1 is not configured.');
  const mappings: Array<{ client_id: string | null }> = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id }).whereNotNull('client_id').select('client_id');
  const context = await createAssetReadContext(knex, tenant, user);
  for (const mapping of mappings) {
    if (mapping.client_id && !await isAssetClientActionAllowed(knex, tenant, context, mapping.client_id, 'update')) {
      throw new Action1Error('Permission denied: Cannot sync assets for every mapped organization.');
    }
  }
  const result = await runAction1DeviceSync(tenant);
  return {
    created: result.created, updated: result.updated, skipped: result.skipped, failed: result.failed,
    softwareSynced: result.softwareSynced, softwareFailed: result.softwareFailed,
  };
});

export const disconnectAction1 = action('update', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: ACTION1_PROVIDER })
    .update({ is_active: false, connected_at: null, updated_at: knex.fn.now() });
  const secrets = await getSecretProviderInstance();
  await secrets.setTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET, null);
  await secrets.setTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET, null);
  return { disconnected: true };
});
