import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  createAssetReadContext,
  isAssetMutationAllowed,
  isAssetReadAllowed,
  type AssetAuthUser,
  type AssetAuthorizationInput,
  type AssetReadAuthorizationContext,
} from '@alga-psa/authorization/assetReadAuthorization';

/**
 * Enforces record-level read visibility followed by record-level `update`
 * authorization for asset assignment, checkout, and check-in mutations (F072).
 *
 * - Missing or unreadable assets throw `Asset not found` (concealing existence).
 * - Readable assets outside the caller's record-level `update` scope throw
 *   `Permission denied: Cannot update assets` (mapped to `permissionError`).
 *
 * Coarse `asset:update` RBAC must be checked by the server action before
 * opening the transaction.
 */
export async function assertAssetUpdateAllowed(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  assetId: string,
  existingContext?: AssetReadAuthorizationContext
): Promise<{ asset: AssetAuthorizationInput; context: AssetReadAuthorizationContext }> {
  const context = existingContext ?? await createAssetReadContext(trx, tenant, user);
  const asset = await tenantDb(trx, tenant)
    .table('assets')
    .where({ asset_id: assetId })
    .first<AssetAuthorizationInput>('asset_id', 'client_id');

  if (!asset || !await isAssetReadAllowed(trx, tenant, context, asset)) {
    throw new Error('Asset not found');
  }

  if (!await isAssetMutationAllowed(trx, tenant, context, asset, 'update')) {
    throw new Error('Permission denied: Cannot update assets');
  }

  return { asset, context };
}
