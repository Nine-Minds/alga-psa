'use server';

import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  loadReadableAssetById,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  AssetCheckoutError,
  approveCheckout,
  checkOut,
  isAssetCheckoutError,
  rejectCheckout,
  type ApproveCheckoutResult,
  type CheckOutResult,
  type RejectCheckoutResult,
  type CheckoutHolderRef,
} from '@alga-psa/shared/models/assetCheckoutModel';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { availableQuantity } from '../lib/levels';

export type StockPoolProductRole = 'accessory' | 'consumable' | 'component';

const STOCK_POOL_ROLES: readonly StockPoolProductRole[] = [
  'accessory',
  'consumable',
  'component',
];

export interface ClientStockPoolItem {
  service_id: string;
  service_name: string;
  sku: string | null;
  asset_role: StockPoolProductRole;
  location_id: string;
  location_name: string;
  quantity_on_hand: number;
  reserved_quantity: number;
  held_quantity: number;
  available: number;
  checked_out: number;
}

export interface ClientStockPoolsResult {
  clientId: string;
  clientName: string;
  canManageStock: boolean;
  locationCount: number;
  items: ClientStockPoolItem[];
}

export interface ClientStockPoolPendingRequest {
  checkout_id: string;
  service_id: string;
  location_id: string;
  quantity: number;
  /** Display name of the requester / holder; never an id. */
  requester_name: string;
  requested_at: string | null;
}

export interface CheckOutClientStockProductInput {
  clientId: string;
  serviceId: string;
  stockLocationId: string;
  quantity: number;
  holder: CheckoutHolderRef;
  expectedCheckinAt?: string | null;
  note?: string | null;
}

export type ClientStockPoolActionError = ActionMessageError | ActionPermissionError;

function isStockPoolRole(value: unknown): value is StockPoolProductRole {
  return typeof value === 'string' && (STOCK_POOL_ROLES as readonly string[]).includes(value);
}

function clientStockPoolActionErrorFrom(error: unknown): ClientStockPoolActionError | null {
  if (isAssetCheckoutError(error)) {
    switch (error.code) {
      case 'insufficient_stock':
        return actionError(
          'Not enough available stock at this location.',
          'features/inventory:errors.stockPools.insufficientStock',
        );
      case 'unsupported_product_role':
        return actionError(
          'This product is not configured as an accessory, consumable, or component.',
          'features/inventory:errors.stockPools.unsupportedProductRole',
        );
      case 'serialized_product_not_supported':
        return actionError(
          'Serialized products cannot be checked out from spare-stock pools.',
          'features/inventory:errors.stockPools.serializedProductNotSupported',
        );
      case 'product_not_tracked':
        return actionError(
          'Inventory is not enabled for this product.',
          'features/inventory:errors.shared.inventoryNotEnabledForProduct',
        );
      case 'product_not_found':
        return actionError(
          'Product not found. Refresh and try again.',
          'features/inventory:errors.stockPools.productNotFound',
        );
      case 'invalid_holder_kind':
        return actionError(
          'Selected holder type is not allowed for this item.',
          'features/inventory:errors.stockPools.invalidHolderKind',
        );
      case 'invalid_stock_location':
        return actionError(
          'Stock location is not active for this client.',
          'features/inventory:errors.stockPools.invalidStockLocation',
        );
      case 'holder_client_mismatch':
        return actionError(
          'Selected holder does not belong to this client.',
          'features/inventory:errors.stockPools.holderClientMismatch',
        );
      case 'holder_not_found':
        return actionError(
          'Selected holder was not found. Please choose another holder.',
          'features/inventory:errors.stockPools.holderNotFound',
        );
      case 'invalid_quantity':
        return actionError(
          'Quantity must be a positive whole number.',
          'features/inventory:errors.stockPools.invalidQuantity',
        );
      case 'shared_mailbox_contact':
        return actionError(
          'Shared mailbox contacts cannot hold equipment.',
          'features/inventory:errors.stockPools.sharedMailboxContact',
        );
      case 'inactive_user':
        return actionError(
          'Selected user is inactive and cannot hold equipment.',
          'features/inventory:errors.stockPools.inactiveUser',
        );
      case 'non_msp_user':
        return actionError(
          'Selected user is not an MSP staff user.',
          'features/inventory:errors.stockPools.nonMspUser',
        );
      case 'inactive_location':
        return actionError(
          'Selected location is inactive.',
          'features/inventory:errors.stockPools.inactiveLocation',
        );
      case 'checkout_not_found':
        return actionError(
          'Checkout request not found. Please refresh and try again.',
          'features/inventory:errors.stockPools.checkoutNotFound',
        );
      case 'checkout_not_requested':
        return actionError(
          'This request is no longer awaiting approval. Please refresh and try again.',
          'features/inventory:errors.stockPools.checkoutNotRequested',
        );
      case 'self_approval_forbidden':
        return actionError(
          'You cannot approve a request that you made.',
          'features/inventory:errors.stockPools.selfApprovalForbidden',
        );
      default:
        return actionError(error.message);
    }
  }

  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }
    if (error.message === 'Client not found') {
      return actionError(
        'Client not found. It may have been deleted. Please refresh and try again.',
        'features/inventory:errors.stockPools.clientNotFound',
      );
    }
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '22P02' || dbError?.code === '23503') {
    return actionError(
      'One of the selected inventory records is no longer valid. Please refresh and try again.',
      'features/inventory:errors.shared.inventoryRecordInvalid',
    );
  }

  return null;
}

async function withClientStockPoolErrors<T>(
  work: () => Promise<T>,
): Promise<T | ClientStockPoolActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = clientStockPoolActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

/**
 * Loads a client's active spare-stock pools across all active client-owned stock locations,
 * including items whose on-hand dropped to 0 while units remain checked out.
 */
export const getClientStockPools = withAuth(
  async (
    user,
    { tenant },
    clientId: string,
  ): Promise<ClientStockPoolsResult | ClientStockPoolActionError> => {
    return withClientStockPoolErrors(async () => {
      if (!(await hasPermission(user, 'inventory', 'read'))) {
        return permissionError(
          'Permission denied: inventory read required',
          'features/inventory:errors.permissions.inventoryRead',
        );
      }

      const normalizedClientId = typeof clientId === 'string' ? clientId.trim() : '';
      if (!normalizedClientId) {
        throw new Error('Client not found');
      }

      const canManageStock = await hasPermission(user, 'inventory', 'update');
      const { knex } = await createTenantKnex();

      return withTransaction(knex, async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, tenant);

        const clientScope = await createClientScopeContext(trx, tenant, user as never);
        if (!(await clientScope.permits('client', normalizedClientId))) {
          throw new Error('Client not found');
        }

        const client = await db
          .table('clients')
          .where({ client_id: normalizedClientId })
          .first<{ client_id: string; client_name: string | null }>('client_id', 'client_name');
        if (!client) {
          throw new Error('Client not found');
        }

        const clientName = typeof client.client_name === 'string' ? client.client_name.trim() : '';

        const locations = await db
          .table('stock_locations')
          .where({ client_id: normalizedClientId, is_active: true })
          .orderBy('name', 'asc')
          .select<Array<{ location_id: string; name: string }>>('location_id', 'name');

        if (locations.length === 0) {
          return {
            clientId: normalizedClientId,
            clientName,
            canManageStock,
            locationCount: 0,
            items: [],
          };
        }

        const locationIds = locations.map((loc) => loc.location_id);
        const locationNameById = new Map<string, string>(
          locations.map((loc) => [loc.location_id, loc.name]),
        );

        const levelQuery = db
          .table('stock_levels as sl')
          .whereIn('sl.location_id', locationIds);
        db.tenantJoin(levelQuery, 'product_inventory_settings as pis', 'sl.service_id', 'pis.service_id');
        db.tenantJoin(levelQuery, 'service_catalog as sc', 'sl.service_id', 'sc.service_id');

        const levelRows = (await levelQuery
          .where({ 'pis.track_stock': true, 'pis.is_serialized': false })
          .whereIn('pis.asset_role', [...STOCK_POOL_ROLES])
          .select(
            'sl.service_id',
            'sl.location_id',
            'sl.quantity_on_hand',
            'sl.reserved_quantity',
            'sl.held_quantity',
            'pis.asset_role',
            'sc.service_name',
            'sc.sku',
          )) as Array<{
          service_id: string;
          location_id: string;
          quantity_on_hand: number | string;
          reserved_quantity: number | string;
          held_quantity: number | string;
          asset_role: string;
          service_name: string | null;
          sku: string | null;
        }>;

        const openCheckoutRows = (await db
          .table('checkouts')
          .where({
            item_kind: 'product',
            state: 'open',
            client_id: normalizedClientId,
          })
          .whereNull('checked_in_at')
          .whereIn('origin_stock_location_id', locationIds)
          .groupBy('item_id', 'origin_stock_location_id')
          .select(
            'item_id',
            'origin_stock_location_id',
            trx.raw('SUM(quantity)::int as checked_out'),
          )) as Array<{
          item_id: string;
          origin_stock_location_id: string;
          checked_out: number | string;
        }>;

        const checkedOutByKey = new Map<string, number>();
        for (const row of openCheckoutRows) {
          if (!row.origin_stock_location_id) continue;
          const key = `${row.origin_stock_location_id}:${row.item_id}`;
          checkedOutByKey.set(key, Number(row.checked_out ?? 0));
        }

        const itemsByKey = new Map<string, ClientStockPoolItem>();
        for (const row of levelRows) {
          if (!isStockPoolRole(row.asset_role)) continue;
          const locationName = locationNameById.get(row.location_id);
          if (!locationName) continue;

          const key = `${row.location_id}:${row.service_id}`;
          const onHand = Number(row.quantity_on_hand ?? 0);
          const reserved = Number(row.reserved_quantity ?? 0);
          const held = Number(row.held_quantity ?? 0);
          const available = Math.max(
            0,
            availableQuantity({
              quantity_on_hand: onHand,
              reserved_quantity: reserved,
              held_quantity: held,
            }),
          );
          const checkedOut =
            row.asset_role === 'consumable' ? 0 : (checkedOutByKey.get(key) ?? 0);

          itemsByKey.set(key, {
            service_id: row.service_id,
            service_name: row.service_name?.trim() || '',
            sku: row.sku ?? null,
            asset_role: row.asset_role,
            location_id: row.location_id,
            location_name: locationName,
            quantity_on_hand: onHand,
            reserved_quantity: reserved,
            held_quantity: held,
            available,
            checked_out: checkedOut,
          });
        }

        // Include any products with open checkouts whose stock_levels row might not exist.
        const missingServiceIds = Array.from(
          new Set(
            openCheckoutRows
              .filter(
                (row) =>
                  row.origin_stock_location_id &&
                  !itemsByKey.has(`${row.origin_stock_location_id}:${row.item_id}`),
              )
              .map((row) => row.item_id),
          ),
        );

        if (missingServiceIds.length > 0) {
          const metaQuery = db
            .table('product_inventory_settings as pis')
            .whereIn('pis.service_id', missingServiceIds)
            .where({ 'pis.track_stock': true, 'pis.is_serialized': false })
            .whereIn('pis.asset_role', [...STOCK_POOL_ROLES]);
          db.tenantJoin(metaQuery, 'service_catalog as sc', 'pis.service_id', 'sc.service_id');

          const metaRows = (await metaQuery.select(
            'pis.service_id',
            'pis.asset_role',
            'sc.service_name',
            'sc.sku',
          )) as Array<{
            service_id: string;
            asset_role: string;
            service_name: string | null;
            sku: string | null;
          }>;
          const metaByServiceId = new Map(metaRows.map((m) => [m.service_id, m]));

          for (const row of openCheckoutRows) {
            if (!row.origin_stock_location_id) continue;
            const key = `${row.origin_stock_location_id}:${row.item_id}`;
            if (itemsByKey.has(key)) continue;
            const meta = metaByServiceId.get(row.item_id);
            const locationName = locationNameById.get(row.origin_stock_location_id);
            if (!meta || !locationName || !isStockPoolRole(meta.asset_role)) continue;

            itemsByKey.set(key, {
              service_id: meta.service_id,
              service_name: meta.service_name?.trim() || '',
              sku: meta.sku ?? null,
              asset_role: meta.asset_role,
              location_id: row.origin_stock_location_id,
              location_name: locationName,
              quantity_on_hand: 0,
              reserved_quantity: 0,
              held_quantity: 0,
              available: 0,
              checked_out: meta.asset_role === 'consumable' ? 0 : Number(row.checked_out ?? 0),
            });
          }
        }

        const items = Array.from(itemsByKey.values()).sort((a, b) => {
          const nameCmp = a.service_name.localeCompare(b.service_name);
          if (nameCmp !== 0) return nameCmp;
          return a.location_name.localeCompare(b.location_name);
        });

        return {
          clientId: normalizedClientId,
          clientName,
          canManageStock,
          locationCount: locations.length,
          items,
        };
      });
    });
  },
);

/**
 * Checks out an accessory, issues a consumable, or installs a component from a client's
 * spare-stock pool through the shared checkout engine (`checkOut`).
 */
export const checkOutClientStockProduct = withAuth(
  async (
    user,
    { tenant },
    input: CheckOutClientStockProductInput,
  ): Promise<CheckOutResult | ClientStockPoolActionError> => {
    return withClientStockPoolErrors(async () => {
      if (!(await hasPermission(user, 'inventory', 'update'))) {
        return permissionError(
          'Permission denied: inventory update required',
          'features/inventory:errors.permissions.inventoryUpdate',
        );
      }

      if (input.holder?.kind === 'asset' && !(await hasPermission(user, 'asset', 'read'))) {
        return permissionError(
          'Permission denied: asset read required',
          'features/inventory:errors.permissions.assetRead',
        );
      }

      const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
      const serviceId = typeof input.serviceId === 'string' ? input.serviceId.trim() : '';
      const stockLocationId =
        typeof input.stockLocationId === 'string' ? input.stockLocationId.trim() : '';

      if (!clientId) {
        throw new Error('Client not found');
      }
      if (!stockLocationId) {
        throw new AssetCheckoutError('invalid_stock_location', 'Stock location ID is required');
      }

      const { knex } = await createTenantKnex();

      return withTransaction(knex, async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, tenant);

        const clientScope = await createClientScopeContext(trx, tenant, user as never);
        if (!(await clientScope.permits('client', clientId))) {
          throw new Error('Client not found');
        }

        // Fail closed against cross-client tampering: location must belong to clientId and be active.
        const location = await db
          .table('stock_locations')
          .where({
            location_id: stockLocationId,
            client_id: clientId,
            is_active: true,
          })
          .first<{ location_id: string }>('location_id');
        if (!location) {
          throw new AssetCheckoutError(
            'invalid_stock_location',
            `Stock location "${stockLocationId}" does not belong to client "${clientId}" or is inactive`,
          );
        }

        if (input.holder?.kind === 'asset') {
          const holderAssetId = typeof input.holder.id === 'string' ? input.holder.id.trim() : '';
          const readableAsset = holderAssetId
            ? await loadReadableAssetById(trx, tenant, user as AssetAuthUser, holderAssetId)
            : null;
          if (!readableAsset) {
            throw new AssetCheckoutError(
              'holder_not_found',
              `Asset holder "${holderAssetId}" not found`,
            );
          }
        }

        return checkOut(
          trx,
          tenant,
          { kind: 'product', id: serviceId },
          input.holder,
          {
            actorUserId: user.user_id,
            quantity: input.quantity,
            stockLocationId,
            expectedCheckinAt: input.expectedCheckinAt ?? null,
            note: input.note ?? null,
            source: 'manual',
          },
        );
      });
    });
  },
);

/**
 * Pending (`requested`) product checkouts against a client's stock pools, for the approval
 * list. Requires `inventory:read` plus `asset_checkout:approve`; without the latter the list
 * is empty (the section shows nothing to act on).
 */
export const getClientStockPoolPendingRequests = withAuth(
  async (
    user,
    { tenant },
    clientId: string,
  ): Promise<ClientStockPoolPendingRequest[] | ClientStockPoolActionError> => {
    return withClientStockPoolErrors(async () => {
      if (!(await hasPermission(user, 'inventory', 'read'))) {
        return permissionError(
          'Permission denied: inventory read required',
          'features/inventory:errors.permissions.inventoryRead',
        );
      }
      if (!(await hasPermission(user, 'asset_checkout', 'approve'))) {
        return [];
      }
      const normalizedClientId = typeof clientId === 'string' ? clientId.trim() : '';
      if (!normalizedClientId) {
        throw new Error('Client not found');
      }
      const { knex } = await createTenantKnex();
      return withTransaction(knex, async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, tenant);
        const clientScope = await createClientScopeContext(trx, tenant, user as never);
        if (!(await clientScope.permits('client', normalizedClientId))) {
          throw new Error('Client not found');
        }
        const locations = await db
          .table('stock_locations')
          .where({ client_id: normalizedClientId, is_active: true })
          .select<Array<{ location_id: string }>>('location_id');
        if (locations.length === 0) return [];

        const rows = (await db
          .table('checkouts')
          .where({ item_kind: 'product', state: 'requested' })
          .whereNull('checked_in_at')
          .whereIn(
            'origin_stock_location_id',
            locations.map((loc) => loc.location_id),
          )
          .orderBy('checked_out_at', 'asc')
          .select(
            'checkout_id',
            'item_id',
            'origin_stock_location_id',
            'quantity',
            'checked_out_at',
            'requested_by',
            'holder_kind',
            'holder_id',
          )) as Array<{
          checkout_id: string;
          item_id: string;
          origin_stock_location_id: string;
          quantity: number | string;
          checked_out_at: Date | string | null;
          requested_by: string | null;
          holder_kind: string | null;
          holder_id: string | null;
        }>;
        if (rows.length === 0) return [];

        const userIds = [...new Set(rows.map((row) => row.requested_by).filter(Boolean))] as string[];
        const users = userIds.length
          ? await db
              .table('users')
              .whereIn('user_id', userIds)
              .select<Array<{ user_id: string; first_name: string | null; last_name: string | null; email: string | null }>>(
                'user_id',
                'first_name',
                'last_name',
                'email',
              )
          : [];
        const contactIds = [
          ...new Set(rows.filter((r) => r.holder_kind === 'contact' && r.holder_id).map((r) => r.holder_id)),
        ] as string[];
        const contacts = contactIds.length
          ? await db
              .table('contacts')
              .whereIn('contact_name_id', contactIds)
              .select<Array<{ contact_name_id: string; full_name: string | null }>>('contact_name_id', 'full_name')
          : [];
        const userName = new Map(
          users.map((u) => [
            u.user_id,
            [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || '',
          ]),
        );
        const contactName = new Map(contacts.map((c) => [c.contact_name_id, c.full_name ?? '']));

        return rows.map((row) => {
          const holderName =
            row.holder_kind === 'contact' && row.holder_id ? contactName.get(row.holder_id) : '';
          const requestedAt = row.checked_out_at;
          return {
            checkout_id: row.checkout_id,
            service_id: row.item_id,
            location_id: row.origin_stock_location_id,
            quantity: Number(row.quantity ?? 1),
            requester_name:
              holderName || (row.requested_by ? userName.get(row.requested_by) : '') || '',
            requested_at:
              requestedAt instanceof Date ? requestedAt.toISOString() : requestedAt ?? null,
          };
        });
      });
    });
  },
);

async function loadProductCheckoutId(
  trx: Knex.Transaction,
  tenant: string,
  user: unknown,
  checkoutId: string,
): Promise<string> {
  const normalizedId = typeof checkoutId === 'string' ? checkoutId.trim() : '';
  if (!normalizedId) {
    throw new AssetCheckoutError('checkout_not_found', 'Checkout ID is required');
  }
  const row = await tenantDb(trx, tenant)
    .table('checkouts')
    .where({ checkout_id: normalizedId })
    .first<{ checkout_id: string; item_kind: string; client_id: string }>(
      'checkout_id',
      'item_kind',
      'client_id',
    );
  // Wrong kind, missing, or a client outside the caller's read scope all fail closed alike.
  const clientScope = await createClientScopeContext(trx, tenant, user as never);
  if (
    !row ||
    row.item_kind !== 'product' ||
    !(await clientScope.permits('client', row.client_id))
  ) {
    throw new AssetCheckoutError('checkout_not_found', `Checkout "${normalizedId}" not found`);
  }
  return row.checkout_id;
}

/**
 * Approves a requested product checkout through the shared engine (`approveCheckout`), which
 * locks the origin pool, re-checks stock, takes the units out and refuses self-approval (A10).
 * Requires `asset_checkout:approve` and `inventory:update`.
 */
export const approveClientStockProductCheckout = withAuth(
  async (
    user,
    { tenant },
    checkoutId: string,
    options?: { note?: string | null },
  ): Promise<ApproveCheckoutResult | ClientStockPoolActionError> => {
    return withClientStockPoolErrors(async () => {
      if (!(await hasPermission(user, 'asset_checkout', 'approve'))) {
        return permissionError('Permission denied: Cannot approve asset checkouts');
      }
      if (!(await hasPermission(user, 'inventory', 'update'))) {
        return permissionError(
          'Permission denied: inventory update required',
          'features/inventory:errors.permissions.inventoryUpdate',
        );
      }
      const { knex } = await createTenantKnex();
      return withTransaction(knex, async (trx: Knex.Transaction) => {
        const id = await loadProductCheckoutId(trx, tenant, user, checkoutId);
        return approveCheckout(trx, tenant, id, {
          note: options?.note ?? null,
          actorUserId: user.user_id,
        });
      });
    });
  },
);

/**
 * Rejects a requested product checkout through the shared engine (`rejectCheckout`); stock is
 * untouched. Same permission pair as approval.
 */
export const rejectClientStockProductCheckout = withAuth(
  async (
    user,
    { tenant },
    checkoutId: string,
    options?: { note?: string | null },
  ): Promise<RejectCheckoutResult | ClientStockPoolActionError> => {
    return withClientStockPoolErrors(async () => {
      if (!(await hasPermission(user, 'asset_checkout', 'approve'))) {
        return permissionError('Permission denied: Cannot approve asset checkouts');
      }
      if (!(await hasPermission(user, 'inventory', 'update'))) {
        return permissionError(
          'Permission denied: inventory update required',
          'features/inventory:errors.permissions.inventoryUpdate',
        );
      }
      const { knex } = await createTenantKnex();
      return withTransaction(knex, async (trx: Knex.Transaction) => {
        const id = await loadProductCheckoutId(trx, tenant, user, checkoutId);
        return rejectCheckout(trx, tenant, id, {
          note: options?.note ?? null,
          actorUserId: user.user_id,
        });
      });
    });
  },
);
