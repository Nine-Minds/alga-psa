'use server';

import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  createAssetReadContext,
  filterReadableAssets,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  isClientUserType,
  type EquipmentHolderKind,
  type HolderEquipmentResult,
  type IUserWithRoles,
} from '@alga-psa/types';
import { AssetCheckoutError } from '@alga-psa/shared/models/assetCheckoutModel';
import {
  isEquipmentHolderKind,
  loadHolderEquipment,
} from '@alga-psa/shared/models/holderEquipmentModel';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { assetActionErrorFrom, type AssetActionError } from './assetActionErrors';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Returns open equipment currently held by a contact, MSP user, or client location
 * directly from the `checkouts` ledger (F060 / F061):
 * - Held assets (direct + transitive asset-holder chains, filtered through record-level read authorization),
 * - License seats (direct + held by any authorized held asset),
 * - Accessories (open direct product checkouts),
 * - Components (open component product checkouts installed into any authorized held asset).
 *
 * Security invariants:
 * - Rejects client-portal principals (portal My Equipment is S39).
 * - Requires `asset:read` (does not require `license:read`, which lands in S15).
 * - Enforces holder-level read access (`contact:read` + contact scope, `client:read` + client scope
 *   for locations, and `user:read` when querying another MSP user; a signed-in MSP user may read
 *   their own user holder on `/msp/profile` without `user:read`).
 * - Filters every candidate asset via `createAssetReadContext` + `filterReadableAssets` (which
 *   evaluates `isAssetReadAllowed`) BEFORE traversing child assets, asset-held license seats,
 *   or installed components.
 */
export const getHolderEquipment = withAuth(async (
  user,
  { tenant },
  holderKind: EquipmentHolderKind,
  holderId: string,
): Promise<HolderEquipmentResult | AssetActionError> => {
  if (isClientUserType(user.user_type)) {
    return permissionError('Permission denied: Cannot read assets', 'msp/assets:errors.permissions.readAssets');
  }

  if (!await hasPermission(user, 'asset', 'read')) {
    return permissionError('Permission denied: Cannot read assets', 'msp/assets:errors.permissions.readAssets');
  }

  if (!isEquipmentHolderKind(holderKind)) {
    return assetActionErrorFrom(
      new AssetCheckoutError('invalid_holder_kind', `Unsupported equipment holder kind "${String(holderKind)}"`),
    )!;
  }

  const normalizedHolderId = typeof holderId === 'string' ? holderId.trim() : '';
  if (!normalizedHolderId || !UUID_REGEX.test(normalizedHolderId)) {
    return assetActionErrorFrom(
      new AssetCheckoutError('holder_not_found', 'Holder not found'),
    )!;
  }

  if (holderKind === 'user' && normalizedHolderId !== user.user_id) {
    if (!await hasPermission(user, 'user', 'read')) {
      return permissionError('Permission denied: Cannot read users', 'msp/assets:errors.permissions.readUsers');
    }
  } else if (holderKind === 'contact') {
    if (!await hasPermission(user, 'contact', 'read')) {
      return permissionError('Permission denied: Cannot read contacts', 'msp/assets:errors.permissions.readContacts');
    }
  } else if (holderKind === 'location') {
    if (!await hasPermission(user, 'client', 'read')) {
      return permissionError('Permission denied: Cannot read clients', 'msp/assets:errors.permissions.readClients');
    }
  }

  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      if (holderKind === 'contact') {
        const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
        const permitted = await clientScope.permits('contact', normalizedHolderId);
        if (!permitted) {
          throw new AssetCheckoutError('holder_not_found', `Contact holder "${normalizedHolderId}" not found`);
        }
      } else if (holderKind === 'location') {
        const locationRow = await db
          .table('client_locations')
          .where({ location_id: normalizedHolderId })
          .first<{ location_id: string; client_id: string }>('location_id', 'client_id');
        if (!locationRow) {
          throw new AssetCheckoutError('holder_not_found', `Location holder "${normalizedHolderId}" not found`);
        }
        const clientScope = await createClientScopeContext(trx, tenant, user as IUserWithRoles);
        const permitted = await clientScope.permits('client', locationRow.client_id);
        if (!permitted) {
          throw new AssetCheckoutError('holder_not_found', `Location holder "${normalizedHolderId}" not found`);
        }
      }

      const assetReadContext = await createAssetReadContext(trx, tenant, user as AssetAuthUser);

      return loadHolderEquipment(trx, tenant, holderKind, normalizedHolderId, {
        filterReadableAssets: (candidates) =>
          filterReadableAssets(trx, tenant, assetReadContext, candidates),
      });
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
