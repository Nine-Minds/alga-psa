import type { Knex } from 'knex';
import { getApiKeyUserOverride, hasPermission } from '@alga-psa/auth';
import { createAssetReadContext, isAssetActionAllowed, type AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import { findRmmOrganizationAssetIds } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
export class RmmOrganizationMappingNotFoundError extends Error {
  constructor() {
    super('Mapping not found');
  }
}

export function createRmmMappingAuthorization(trx: Knex, tenant: string, user: AssetAuthUser) {
  const db = tenantDb(trx, tenant);
  const apiKeyId = (getApiKeyUserOverride() as AssetAuthUser | undefined)?.apiKeyId ?? user.apiKeyId;
  let contextPromise: ReturnType<typeof createAssetReadContext> | undefined;
  const context = () => contextPromise ??= createAssetReadContext(trx, tenant, { ...user, apiKeyId });

  async function permits(type: string, action: 'read' | 'update', id: string, clientId: string | null) {
    const { authorizationKernel, subject, requestCache } = await context();
    return (await authorizationKernel.authorizeResource({
      subject,
      resource: { type, action, id },
      record: { id, clientId },
      requestCache,
      knex: trx,
    })).allowed;
  }

  async function permitsIntegration(action: 'read' | 'update', integrationId: string, clientId: string | null) {
    return await permits('rmm_integration', action, integrationId, clientId) &&
      await permits('client', 'read', clientId ?? integrationId, clientId);
  }

  async function permitsContact(id: string, clientId: string) {
    if (!await hasPermission(user as any, 'contact', 'read', trx)) return false;
    const contact = await db.table('contacts')
      .where({ contact_name_id: id, client_id: clientId })
      .whereNot({ contact_kind: 'shared_mailbox' }).first('contact_name_id');
    return Boolean(contact) && await permits('contact', 'read', id, clientId);
  }

  async function visibleAssets(ids: readonly string[]) {
    if (!ids.length || !await hasPermission(user as any, 'asset', 'read', trx)) return [];
    const assets = await db.table('assets').whereIn('asset_id', ids).select('asset_id', 'client_id');
    const authorization = await context();
    const visible: string[] = [];
    for (const asset of assets) {
      if (await isAssetActionAllowed(trx, tenant, authorization, asset, 'read')) visible.push(String(asset.asset_id));
    }
    return visible;
  }

  return { permits, permitsIntegration, permitsContact, visibleAssets, context };
}

export async function authorizeRmmMappingUpdate(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  input: {
    mapping: { integration_id: string; client_id: string | null; external_organization_id: string };
    provider: string;
    nextClientId?: string | null;
    contactId?: string | null;
    billingProfileId?: string | null;
  }
): Promise<string[]> {
  const { mapping, provider, contactId, billingProfileId } = input;
  const nextClientId = input.nextClientId === undefined ? mapping.client_id : input.nextClientId;
  const db = tenantDb(trx, tenant);
  const integration = await db.table('rmm_integrations')
    .where({ integration_id: mapping.integration_id, provider }).first('integration_id');
  if (!integration) throw new RmmOrganizationMappingNotFoundError();
  const auth = createRmmMappingAuthorization(trx, tenant, user);

  for (const clientId of new Set([mapping.client_id, nextClientId])) {
    if (!await auth.permitsIntegration('update', mapping.integration_id, clientId)) {
      throw new RmmOrganizationMappingNotFoundError();
    }
  }

  if (contactId && (!nextClientId || !await auth.permitsContact(contactId, nextClientId))) {
    throw new RmmOrganizationMappingNotFoundError();
  }
  if (billingProfileId) {
    const profile = nextClientId && await db.table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId, client_id: nextClientId, is_active: true }).first('billing_profile_id');
    if (!profile) throw new RmmOrganizationMappingNotFoundError();
  }

  if (nextClientId && nextClientId !== mapping.client_id &&
      !await db.table('clients').where({ client_id: nextClientId }).first('client_id')) {
    throw new RmmOrganizationMappingNotFoundError();
  }
  if (nextClientId === mapping.client_id) return [];
  const assetIds = await findRmmOrganizationAssetIds(trx, tenant, {
    provider, externalOrganizationId: mapping.external_organization_id,
  });
  if (!assetIds.length) return [];
  if (!await hasPermission(user as any, 'asset', 'read', trx) || !await hasPermission(user as any, 'asset', 'update', trx)) {
    throw new RmmOrganizationMappingNotFoundError();
  }
  const assets = await db.table('assets').whereIn('asset_id', assetIds).orderBy('asset_id').forUpdate()
    .select('asset_id', 'client_id');
  if (assets.length !== assetIds.length) throw new RmmOrganizationMappingNotFoundError();
  const context = await auth.context();
  for (const asset of assets) {
    if (!await auth.permitsIntegration('update', mapping.integration_id, asset.client_id) ||
        !await isAssetActionAllowed(trx, tenant, context, asset, 'read') ||
        !await isAssetActionAllowed(trx, tenant, context, asset, 'update')) {
      throw new RmmOrganizationMappingNotFoundError();
    }
  }
  return assetIds;
}
