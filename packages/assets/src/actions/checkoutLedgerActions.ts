'use server';

import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { isClientUserType } from '@alga-psa/types';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  loadCheckoutLedgerExport,
  loadCheckoutLedgerPage,
  type CheckoutKindPermissions,
  type CheckoutLedgerExport,
  type CheckoutLedgerPage,
  type CheckoutLedgerQuery,
} from '../lib/checkoutLedger';
import type { AssetActionError } from './assetActionErrors';

/**
 * Checkout ledger read actions for Assets → Checkouts (F068 / F069, S38). Like S35's REST endpoint these are not
 * gated by `asset-checkout`; only the screen and its navigation entry are.
 *
 * Authorization matches `GET /api/v1/checkouts`: at least one of `asset:read`, `license:read`, `inventory:read`,
 * only the kinds the caller may read are listed, and each row is then authorized per item (see `checkoutLedger.ts`).
 * Client-portal principals are rejected; their equipment page is S39/S40.
 */

async function kindPermissions(user: Parameters<typeof hasPermission>[0], trx: Knex.Transaction): Promise<CheckoutKindPermissions> {
  const [asset, license, product] = await Promise.all([
    hasPermission(user, 'asset', 'read', trx),
    hasPermission(user, 'license', 'read', trx),
    hasPermission(user, 'inventory', 'read', trx),
  ]);
  return { asset, license, product };
}

async function readLedger<T>(
  user: Parameters<typeof hasPermission>[0],
  load: (trx: Knex.Transaction, perms: CheckoutKindPermissions) => Promise<T>,
): Promise<T | AssetActionError> {
  if (isClientUserType((user as { user_type?: string }).user_type)) {
    return permissionError('Permission denied: Cannot read checkouts', 'msp/assets:errors.permissions.readCheckouts');
  }
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction): Promise<T | AssetActionError> => {
    const perms = await kindPermissions(user, trx);
    if (!perms.asset && !perms.license && !perms.product) {
      return permissionError('Permission denied: Cannot read checkouts', 'msp/assets:errors.permissions.readCheckouts');
    }
    return load(trx, perms);
  });
}

/** One page of the ledger: filtered, sorted and paged server-side, with display names resolved. */
export const listCheckoutLedger = withAuth(async (
  user,
  { tenant },
  query: CheckoutLedgerQuery,
): Promise<CheckoutLedgerPage | AssetActionError> =>
  readLedger(user, (trx, perms) => loadCheckoutLedgerPage(trx, tenant, user as AssetAuthUser, perms, query)));

/**
 * Every visible row matching the filters (the screen's filtered set, not one page), names only, capped at
 * `CHECKOUT_LEDGER_EXPORT_ROW_CAP` (5,000) rows, newest first. `truncated` tells the caller the cap cut the set.
 */
export const exportCheckoutLedger = withAuth(async (
  user,
  { tenant },
  query: CheckoutLedgerQuery,
): Promise<CheckoutLedgerExport | AssetActionError> =>
  readLedger(user, (trx, perms) => loadCheckoutLedgerExport(trx, tenant, user as AssetAuthUser, perms, query)));
