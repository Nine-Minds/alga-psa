'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { TIER_FEATURES, type IUserWithRoles } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createAssetReadContext, isAssetClientActionAllowed, isAssetClientReadAllowed } from '@alga-psa/authorization/assetReadAuthorization';
import { XCITIUM_TOKEN_SECRET, XcitiumError, xcitiumErrorMessage, validateXcitiumToken } from '../../integrations/xcitium/contracts';
import { normalizeXcitiumUrl } from '../../integrations/xcitium/xcitiumApiClient';
import { buildXcitiumClient, discoverXcitiumCompanies, syncXcitiumCompany, listXcitiumCompanyDevices, syncXcitiumDeviceBatch } from '../../integrations/xcitium/service';
import { xcitiumDeviceSelectionSchema, xcitiumDeviceSelectionsSchema, type XcitiumDeviceSelection } from '../../integrations/xcitium/deviceIdentity';

function action<A extends unknown[], R>(permission: 'read' | 'update', handler: (user: IUserWithRoles, tenant: string, ...args: A) => Promise<R>) {
  return withAuth(async (user, { tenant }, ...args: A): Promise<{ success: true; data: R } | { success: false; error: string }> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS);
    if (!await hasPermission(user, 'system_settings', permission)) return { success: false, error: 'Forbidden' };
    try { return { success: true, data: await handler(user, tenant, ...args) }; }
    catch (error) { return { success: false, error: xcitiumErrorMessage(error) }; }
  });
}

export const getXcitiumSettings = action('read', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const row = await db.table('rmm_integrations').where({ provider: 'xcitium' }).first('integration_id', 'instance_url', 'is_active');
  const secrets = await getSecretProviderInstance();
  const hasToken = Boolean(await secrets.getTenantSecret(tenant, XCITIUM_TOKEN_SECRET));
  const mappings: Array<{
    mapping_id: string; external_organization_name: string; external_organization_id: string;
    client_id: string | null; contact_assignment_mode: string; last_synced_at: string | null;
  }> = row ? await db.table('rmm_organization_mappings').where({ integration_id: row.integration_id })
    .select('mapping_id', 'external_organization_name', 'external_organization_id', 'client_id', 'contact_assignment_mode', 'last_synced_at')
    .orderBy('external_organization_name') : [];
  return { integrationId: (row?.integration_id as string | undefined) ?? null, isActive: Boolean(row?.is_active),
    instanceUrl: row?.instance_url ?? '', hasToken, mappings };
});

export const saveXcitiumConfiguration = action('update', async (_user, tenant, input: { instanceUrl: string; token?: string }) => {
  const parsed = z.object({ instanceUrl: z.string().min(1).max(255), token: z.string().trim().max(4096).optional() }).safeParse(input);
  if (!parsed.success) throw new XcitiumError('Invalid Xcitium configuration.');
  const instanceUrl = normalizeXcitiumUrl(parsed.data.instanceUrl);
  const { knex } = await createTenantKnex();
  const secrets = await getSecretProviderInstance();
  let previousToken: string | null | undefined;
  let secretChanged = false;
  try {
    await knex.transaction(async trx => {
      // Serialize credential changes even when no integration row exists yet.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:xcitium:configuration`]);
      previousToken = await secrets.getTenantSecret(tenant, XCITIUM_TOKEN_SECRET);
      const token = validateXcitiumToken(parsed.data.token || previousToken);
      const db = tenantDb(trx, tenant);
      const existing = await db.table('rmm_integrations').where({ provider: 'xcitium' }).first();
      if (existing && existing.instance_url !== instanceUrl) {
        const mapping = await db.table('rmm_organization_mappings').where({ integration_id: existing.integration_id }).first('mapping_id');
        if (mapping) throw new XcitiumError('The host cannot change after companies have been discovered. Use a separate integration environment.');
        if (!parsed.data.token) throw new XcitiumError('Enter a new token when changing the Xcitium host.');
      }
      if (parsed.data.token) {
        await secrets.setTenantSecret(tenant, XCITIUM_TOKEN_SECRET, token);
        secretChanged = true;
      }
      // Saving credentials never connects or schedules anything.
      await db.table('rmm_integrations').insert({
        tenant, provider: 'xcitium', instance_url: instanceUrl, is_active: false,
        settings: JSON.stringify({ deviceSync: { enabled: false }, alertPolling: { enabled: false } }),
      }).onConflict(['tenant', 'provider']).merge({ instance_url: instanceUrl, is_active: false, updated_at: new Date().toISOString() });
    });
  } catch (error) {
    if (secretChanged) await secrets.setTenantSecret(tenant, XCITIUM_TOKEN_SECRET, previousToken ?? null);
    throw error;
  }
  return { saved: true };
});

export const testXcitiumConnection = action('update', async (_user, tenant) => {
  const { knex, integration, client } = await buildXcitiumClient(tenant);
  const companies = await client.listCompanies();
  const activated = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ integration_id: integration.integration_id, instance_url: integration.instance_url, updated_at: integration.configuration_version })
    .update({ is_active: true, connected_at: knex.fn.now(), updated_at: knex.fn.now() });
  if (!activated) throw new XcitiumError('The Xcitium configuration changed during the connection test. Please test again.');
  return { companies: companies.length };
});

export const syncXcitiumCompanies = action('update', async (_user, tenant) => ({ companies: await discoverXcitiumCompanies(tenant) }));

export const updateXcitiumMapping = action('update', async (user, tenant, input: {
  mappingId: string; clientId: string | null; assignByOwner: boolean; expectedClientId?: string | null;
}) => {
  const parsed = z.object({ mappingId: z.string().uuid(), clientId: z.string().uuid().nullable(), expectedClientId: z.string().uuid().nullable().optional(), assignByOwner: z.boolean() }).safeParse(input);
  if (!parsed.success) throw new XcitiumError('Invalid company mapping.');
  const { mappingId, clientId, assignByOwner } = parsed.data;
  const { knex } = await createTenantKnex();
  await withTransaction(knex, async trx => {
    const db = tenantDb(trx, tenant);
    const integration = await db.table('rmm_integrations').where({ provider: 'xcitium' }).first('integration_id');
    if (!integration) throw new XcitiumError('Xcitium is not configured.');
    const mapping = await db.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: mappingId }).forUpdate().first();
    if (!mapping) throw new XcitiumError('Company mapping not found.');
    if (parsed.data.expectedClientId !== undefined && mapping.client_id !== parsed.data.expectedClientId) {
      throw new XcitiumError('The company mapping changed. Reload settings before changing its client.');
    }
    if (clientId) {
      if (!await db.table('clients').where({ client_id: clientId }).first('client_id')) throw new XcitiumError('Client not found.');
      const clientScope = await createClientScopeContext(trx, tenant, user);
      if (!await clientScope.permits('client', clientId)) throw new XcitiumError('Permission denied: Cannot map this client.');
    }
    const clientChanged = clientId !== mapping.client_id;
    if (clientChanged && !await hasPermission(user, 'asset', 'update')) throw new XcitiumError('Permission denied: Cannot move assets.');
    await db.table('rmm_organization_mappings').where({ mapping_id: mappingId }).update({
      client_id: clientId, contact_assignment_mode: assignByOwner ? 'auto' : 'off',
      ...(clientChanged ? { default_contact_id: null, billing_profile_id: null } : {}), updated_at: trx.fn.now(),
    });
    if (clientChanged && clientId) await moveRmmOrganizationAssets(trx, tenant, {
      integrationId: integration.integration_id, provider: 'xcitium',
      externalOrganizationId: mapping.external_organization_id, newClientId: clientId, actorUserId: user.user_id,
    });
  });
  return { saved: true };
});

export const syncXcitiumDevices = action('update', async (user, tenant, mappingId: string, selection: XcitiumDeviceSelection) => {
  if (!z.string().uuid().safeParse(mappingId).success) throw new XcitiumError('Invalid company mapping.');
  const selected = xcitiumDeviceSelectionSchema.safeParse(selection);
  if (!selected.success) throw new XcitiumError('Enter the test device ID and UUID before importing.');
  if (!await hasPermission(user, 'asset', 'create') || !await hasPermission(user, 'asset', 'update')) throw new XcitiumError('Permission denied: Cannot sync assets.');
  const { knex } = await createTenantKnex();
  const mapping = await tenantDb(knex, tenant).table('rmm_organization_mappings').where({ mapping_id: mappingId }).first('client_id');
  if (mapping?.client_id) {
    const context = await createAssetReadContext(knex, tenant, user);
    if (!await isAssetClientActionAllowed(knex, tenant, context, mapping.client_id, 'update')) {
      throw new XcitiumError('Permission denied: Cannot sync assets.');
    }
  }
  return syncXcitiumCompany(tenant, mappingId, user.user_id, selected.data);
});

export const disconnectXcitium = action('update', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: 'xcitium' })
    .update({ is_active: false, connected_at: null, updated_at: knex.fn.now() });
  const secrets = await getSecretProviderInstance();
  await secrets.setTenantSecret(tenant, XCITIUM_TOKEN_SECRET, null);
  return { disconnected: true };
});

export const listXcitiumDevices = action('read', async (user, tenant, mappingId: string) => {
  if (!z.string().uuid().safeParse(mappingId).success) throw new XcitiumError('Invalid company mapping.');
  if (!await hasPermission(user, 'asset', 'read')) throw new XcitiumError('Permission denied: Cannot read assets.');
  const result = await listXcitiumCompanyDevices(tenant, mappingId);
  if (result.clientId) {
    const { knex } = await createTenantKnex();
    const context = await createAssetReadContext(knex, tenant, user);
    if (!await isAssetClientReadAllowed(knex, context, result.clientId)) throw new XcitiumError('Permission denied: Cannot read assets.');
  }
  return result;
});

export const importXcitiumDevices = action('update', async (user, tenant, input: {
  mappingId: string; clientId: string; devices: XcitiumDeviceSelection[];
}) => {
  const parsed = z.object({ mappingId: z.string().uuid(), clientId: z.string().uuid(), devices: xcitiumDeviceSelectionsSchema }).strict().safeParse(input);
  if (!parsed.success) throw new XcitiumError('Select between 1 and 200 devices from a mapped company.');
  if (!await hasPermission(user, 'asset', 'create') || !await hasPermission(user, 'asset', 'update')) {
    throw new XcitiumError('Permission denied: Cannot sync assets.');
  }
  const { knex } = await createTenantKnex();
  const context = await createAssetReadContext(knex, tenant, user);
  if (!await isAssetClientActionAllowed(knex, tenant, context, parsed.data.clientId, 'update')) {
    throw new XcitiumError('Permission denied: Cannot sync assets.');
  }
  return syncXcitiumDeviceBatch(tenant, parsed.data.mappingId, user.user_id, parsed.data.devices, { expectedClientId: parsed.data.clientId });
});
