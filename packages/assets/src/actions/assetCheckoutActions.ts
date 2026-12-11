'use server';

import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  createAssetReadContext,
  isAssetMutationAllowed,
  isAssetReadAllowed,
  type AssetAuthUser,
  type AssetAuthorizationInput,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  AssetCheckoutError,
  checkIn,
  checkOut,
  type CheckInOptions,
  type CheckInResult,
  type CheckOutOptions,
  type CheckOutResult,
  type CheckoutHolderRef,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { assertAssetUpdateAllowed } from '../lib/assetCheckoutAuthorization';
import { assetActionErrorFrom, type AssetActionError } from './assetActionErrors';

export type CheckOutAssetOptions = Omit<CheckOutOptions, 'actorUserId'>;
export type CheckInAssetOptions = Omit<CheckInOptions, 'actorUserId'>;

/**
 * Dark checkout server action (F072): requires coarse `asset:update` plus
 * record-level `read` and `update` authorization on the target asset.
 * When `holder.kind === 'asset'`, also verifies the caller can read the holder
 * asset so unreadable asset IDs cannot be probed.
 */
export const checkOutAsset = withAuth(async (
  user,
  { tenant },
  assetId: string,
  holder: CheckoutHolderRef,
  options?: CheckOutAssetOptions
): Promise<CheckOutResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset', 'update')) {
    return permissionError('Permission denied: Cannot update assets', 'msp/assets:errors.permissions.updateAssets');
  }

  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { context } = await assertAssetUpdateAllowed(trx, tenant, user as AssetAuthUser, assetId);

      if (holder?.kind === 'asset') {
        const holderAssetId = typeof holder.id === 'string' ? holder.id.trim() : '';
        const holderAsset = holderAssetId
          ? await tenantDb(trx, tenant)
              .table('assets')
              .where({ asset_id: holderAssetId })
              .first<AssetAuthorizationInput>('asset_id', 'client_id')
          : undefined;
        if (!holderAsset || !await isAssetReadAllowed(trx, tenant, context, holderAsset)) {
          throw new AssetCheckoutError('holder_not_found', `Asset holder "${holderAssetId}" not found`);
        }
      }

      return checkOut(
        trx,
        tenant,
        { kind: 'asset', id: assetId },
        holder,
        {
          ...options,
          actorUserId: user.user_id,
        }
      );
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Dark check-in server action (F072): requires coarse `asset:update` plus
 * record-level `read` and `update` authorization on the checked-out asset.
 * Missing checkouts and checkouts for unreadable assets fail closed with the
 * same not-found error so existence is never leaked.
 */
export const checkInAsset = withAuth(async (
  user,
  { tenant },
  checkoutId: string,
  options?: CheckInAssetOptions
): Promise<CheckInResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset', 'update')) {
    return permissionError('Permission denied: Cannot update assets', 'msp/assets:errors.permissions.updateAssets');
  }

  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const normalizedId = typeof checkoutId === 'string' ? checkoutId.trim() : '';
      if (!normalizedId) {
        throw new AssetCheckoutError('checkout_not_found', 'Checkout ID is required');
      }

      const row = await tenantDb(trx, tenant)
        .table('checkouts')
        .where({ checkout_id: normalizedId })
        .first<{ checkout_id: string; item_kind: string; item_id: string }>(
          'checkout_id',
          'item_kind',
          'item_id'
        );

      if (!row || row.item_kind !== 'asset') {
        throw new AssetCheckoutError('checkout_not_found', `Checkout "${normalizedId}" not found`);
      }

      const context = await createAssetReadContext(trx, tenant, user as AssetAuthUser);
      const asset = await tenantDb(trx, tenant)
        .table('assets')
        .where({ asset_id: row.item_id })
        .first<AssetAuthorizationInput>('asset_id', 'client_id');

      if (!asset || !await isAssetReadAllowed(trx, tenant, context, asset)) {
        throw new AssetCheckoutError('checkout_not_found', `Checkout "${normalizedId}" not found`);
      }

      if (!await isAssetMutationAllowed(trx, tenant, context, asset, 'update')) {
        throw new Error('Permission denied: Cannot update assets');
      }

      return checkIn(trx, tenant, row.checkout_id, {
        ...options,
        actorUserId: user.user_id,
      });
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
