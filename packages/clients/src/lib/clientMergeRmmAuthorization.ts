import type { Knex } from 'knex';
import { createAssetReadContext, type AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import { tenantDb } from '@alga-psa/db';
import { hasPermissionAsync } from './authHelpers';

export const CLIENT_MERGE_RMM_DENIED = 'Permission denied: Cannot merge RMM records';

/**
 * Whether the caller may absorb this client's RMM organization mappings and managed devices.
 *
 * A merge moves them in bulk, so it cannot apply per-device scope to part of an RMM organization: the
 * caller needs settings and asset permissions, and no client narrowing on any record type it moves.
 * A client without RMM records needs nothing beyond the ordinary merge permissions. Every entry point
 * that previews or executes a merge must ask this first; the merge engine itself does not authorize.
 */
export async function canMergeClientRmmRecords(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  sourceClientId: string
): Promise<boolean> {
  const db = tenantDb(trx, tenant);
  const mappings = await db.table('rmm_organization_mappings')
    .where({ client_id: sourceClientId }).select('integration_id');
  const device = await db.table('assets').where({ client_id: sourceClientId })
    .whereNotNull('rmm_provider').first('asset_id');
  if (!mappings.length && !device) return true;

  for (const [resource, action] of [['system_settings', 'update'], ['asset', 'read'], ['asset', 'update']]) {
    if (!await hasPermissionAsync({ ...user, tenant }, resource, action, trx)) return false;
  }

  const { subject, authorizationKernel, requestCache } = await createAssetReadContext(trx, tenant, user);
  const resources = [
    { type: 'client', action: 'read' },
    { type: 'client', action: 'update' },
    { type: 'client', action: 'delete' },
    { type: 'asset', action: 'read' },
    { type: 'asset', action: 'update' },
    { type: 'rmm_integration', action: 'update' },
    ...mappings.map(({ integration_id }) => ({ type: 'rmm_integration', action: 'update', id: integration_id })),
  ];
  for (const resource of resources) {
    const decision = await authorizationKernel.authorizeResource({
      subject, resource, record: { clientId: null }, requestCache, knex: trx,
    });
    if (!decision.allowed) return false;
  }
  return true;
}
