'use server';

import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  createAssetReadContext,
  isAssetMutationAllowed,
  isAssetReadAllowed,
  loadReadableAssetById,
  type AssetAuthUser,
  type AssetAuthorizationInput,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type {
  AssetCheckoutRecord,
  AssetCheckoutsResult,
  AssetCheckoutViewer,
  Checkout,
  CheckoutAcceptanceState,
  CheckoutHolderKind,
  CheckoutItemKind,
  CheckoutSource,
  CheckoutState,
} from '@alga-psa/types';
import {
  AssetCheckoutError,
  approveCheckout,
  checkIn,
  checkOut,
  isCheckoutOverdue,
  markCheckoutAccepted,
  resendCheckoutAcceptance,
  resolveCheckoutTimezone,
  updateCheckoutExpectedCheckin,
  rejectCheckout,
  requestCheckin,
  type ApproveCheckoutOptions,
  type ApproveCheckoutResult,
  type CheckInOptions,
  type CheckInResult,
  type CheckOutOptions,
  type CheckOutResult,
  type CheckoutAcceptanceDecisionResult,
  type CheckoutHolderRef,
  type RejectCheckoutOptions,
  type RejectCheckoutResult,
  type RequestCheckinResult,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { isStrictCustodyEnabled } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { getCheckoutAcceptanceEmailSender, getCheckoutAcceptanceReceiptEnqueuer } from '@alga-psa/shared/utils/checkoutAcceptanceEmailSeam';
import { assertAssetUpdateAllowed } from '../lib/assetCheckoutAuthorization';
import { isClientInAssetReadScope } from '../lib/assetClientReadAuthorization';
import { assetActionErrorFrom, type AssetActionError } from './assetActionErrors';

export type CheckOutAssetOptions = Omit<
  CheckOutOptions,
  'actorUserId' | 'requestedByUserId'
>;
export type CheckInAssetOptions = Omit<
  CheckInOptions,
  'actorUserId'
>;
export type ApproveAssetCheckoutOptions = Omit<
  ApproveCheckoutOptions,
  'actorUserId'
>;
export type RejectAssetCheckoutOptions = Omit<RejectCheckoutOptions, 'actorUserId'>;

function toIsoRequired(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : value;
  }
  return '';
}

function toIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : trimmed;
  }
  return null;
}

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatUserDisplayName(row: {
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
}): string | null {
  const fullName = [row.first_name, row.last_name]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ');
  if (fullName) return fullName;
  return trimOrNull(row.username);
}

/**
 * Returns an asset's checkout ledger (newest first) and its current open checkout,
 * with holder and actor display names resolved server-side (never exposing raw UUIDs).
 * Requires coarse `asset:read` and record-level read authorization on `assetId`;
 * missing or unreadable assets fail closed as `AssetActionError`.
 */
export const getAssetCheckouts = withAuth(async (
  user,
  { tenant },
  assetId: string
): Promise<AssetCheckoutsResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset', 'read')) {
    return permissionError('Permission denied: Cannot read assets', 'msp/assets:errors.permissions.readAssets');
  }

  const normalizedAssetId = typeof assetId === 'string' ? assetId.trim() : '';
  if (!normalizedAssetId) {
    return assetActionErrorFrom(new AssetCheckoutError('asset_not_found', 'Asset not found'))!;
  }

  const { knex } = await createTenantKnex();

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const readableAsset = await loadReadableAssetById(
        trx,
        tenant,
        user as AssetAuthUser,
        normalizedAssetId
      );
      if (!readableAsset) {
        throw new AssetCheckoutError('asset_not_found', 'Asset not found');
      }

      const db = tenantDb(trx, tenant);
      const viewer: AssetCheckoutViewer = {
        user_id: user.user_id,
        can_approve: await hasPermission(user, 'asset_checkout', 'approve', trx),
        strict_custody: await isStrictCustodyEnabled(trx, tenant),
      };
      const rows = await db
        .table('checkouts')
        .where({ item_kind: 'asset', item_id: normalizedAssetId })
        .orderBy('checked_out_at', 'desc')
        .orderBy('checkout_id', 'desc')
        .select<Array<Record<string, unknown>>>(
          'checkout_id',
          'item_kind',
          'item_id',
          'quantity',
          'holder_kind',
          'holder_id',
          'client_id',
          'checked_out_at',
          'checked_out_by',
          'expected_checkin_at',
          'checked_in_at',
          'checked_in_by',
          'checkout_note',
          'checkin_note',
          'source',
          'state',
          'requested_by',
          'approved_by',
          'approved_at',
          'rejection_note',
          'checkin_requested_by',
          'checkin_requested_at',
          'acceptance_state',
          'acceptance_request_id'
        );

      if (rows.length === 0) {
        return { open_checkout: null, checkouts: [], viewer };
      }

      const contactIds = new Set<string>();
      const userIds = new Set<string>();
      const locationIds = new Set<string>();
      const assetHolderIds = new Set<string>();
      const clientIds = new Set<string>();

      for (const row of rows) {
        const holderKind = row.holder_kind as CheckoutHolderKind;
        const holderId = typeof row.holder_id === 'string' ? row.holder_id : '';
        if (holderId) {
          if (holderKind === 'contact') contactIds.add(holderId);
          else if (holderKind === 'user') userIds.add(holderId);
          else if (holderKind === 'location') locationIds.add(holderId);
          else if (holderKind === 'asset') assetHolderIds.add(holderId);
          else if (holderKind === 'client') clientIds.add(holderId);
        }
        if (typeof row.checked_out_by === 'string' && row.checked_out_by) {
          userIds.add(row.checked_out_by);
        }
        if (typeof row.checked_in_by === 'string' && row.checked_in_by) {
          userIds.add(row.checked_in_by);
        }
        if (typeof row.requested_by === 'string' && row.requested_by) {
          userIds.add(row.requested_by);
        }
        if (typeof row.approved_by === 'string' && row.approved_by) {
          userIds.add(row.approved_by);
        }
        if (typeof row.checkin_requested_by === 'string' && row.checkin_requested_by) {
          userIds.add(row.checkin_requested_by);
        }
      }

      type ContactLookupRow = { contact_name_id: string; full_name?: string | null; client_id?: string | null };
      type UserLookupRow = { user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null };
      type LocationLookupRow = { location_id: string; location_name?: string | null; client_id?: string | null };
      type AssetHolderLookupRow = { asset_id: string; name?: string | null; asset_tag?: string | null; client_id?: string | null };
      type ClientLookupRow = { client_id: string; client_name?: string | null };

      const [contacts, users, locations, holderAssets, clients] = await Promise.all([
        contactIds.size > 0
          ? (db
              .table('contacts')
              .whereIn('contact_name_id', Array.from(contactIds))
              .select('contact_name_id', 'full_name', 'client_id') as Promise<ContactLookupRow[]>)
          : Promise.resolve<ContactLookupRow[]>([]),
        userIds.size > 0
          ? (db
              .table('users')
              .whereIn('user_id', Array.from(userIds))
              .select('user_id', 'first_name', 'last_name', 'username') as Promise<UserLookupRow[]>)
          : Promise.resolve<UserLookupRow[]>([]),
        locationIds.size > 0
          ? (db
              .table('client_locations')
              .whereIn('location_id', Array.from(locationIds))
              .select('location_id', 'location_name', 'client_id') as Promise<LocationLookupRow[]>)
          : Promise.resolve<LocationLookupRow[]>([]),
        assetHolderIds.size > 0
          ? (db
              .table('assets')
              .whereIn('asset_id', Array.from(assetHolderIds))
              .select('asset_id', 'name', 'asset_tag', 'client_id') as Promise<AssetHolderLookupRow[]>)
          : Promise.resolve<AssetHolderLookupRow[]>([]),
        clientIds.size > 0
          ? (db
              .table('clients')
              .whereIn('client_id', Array.from(clientIds))
              .select('client_id', 'client_name') as Promise<ClientLookupRow[]>)
          : Promise.resolve<ClientLookupRow[]>([]),
      ]);

      const contactMap = new Map<string, { name: string | null; clientId: string | null }>(
        contacts.map((c): [string, { name: string | null; clientId: string | null }] => [
          c.contact_name_id,
          { name: trimOrNull(c.full_name), clientId: c.client_id ?? null },
        ])
      );
      const userMap = new Map<string, string | null>(
        users.map((u): [string, string | null] => [u.user_id, formatUserDisplayName(u)])
      );
      const locationMap = new Map<string, { name: string | null; clientId: string | null }>(
        locations.map((l): [string, { name: string | null; clientId: string | null }] => [
          l.location_id,
          { name: trimOrNull(l.location_name), clientId: l.client_id ?? null },
        ])
      );

      const assetMap = new Map<string, { name: string | null; clientId: string | null }>();
      if (holderAssets.length > 0) {
        const readContext = await createAssetReadContext(trx, tenant, user as AssetAuthUser);
        for (const holderAsset of holderAssets) {
          const allowed = await isAssetReadAllowed(trx, tenant, readContext, {
            asset_id: holderAsset.asset_id,
            client_id: holderAsset.client_id ?? null,
          });
          if (allowed) {
            assetMap.set(holderAsset.asset_id, {
              name: trimOrNull(holderAsset.name) ?? trimOrNull(holderAsset.asset_tag),
              clientId: holderAsset.client_id ?? null,
            });
          }
        }
      }

      const clientMap = new Map<string, { name: string | null; clientId: string }>(
        clients.map((c): [string, { name: string | null; clientId: string }] => [
          c.client_id,
          { name: trimOrNull(c.client_name), clientId: c.client_id },
        ])
      );

      const nowMs = Date.now();
      const timezone = await resolveCheckoutTimezone(trx, tenant);
      const checkouts: AssetCheckoutRecord[] = rows.map((row) => {
        const holderKind = row.holder_kind as CheckoutHolderKind;
        const holderId = String(row.holder_id ?? '');
        const checkedOutBy = trimOrNull(row.checked_out_by);
        const checkedInBy = trimOrNull(row.checked_in_by);
        const requestedBy = trimOrNull(row.requested_by);
        const approvedBy = trimOrNull(row.approved_by);
        const approvedAt = toIsoOrNull(row.approved_at);
        const checkinRequestedBy = trimOrNull(row.checkin_requested_by);
        const expectedCheckinAt = toIsoOrNull(row.expected_checkin_at);
        const checkedInAt = toIsoOrNull(row.checked_in_at);
        const state = row.state as CheckoutState;

        let holderName: string | null = null;
        let holderClientId: string | null = null;

        switch (holderKind) {
          case 'contact': {
            const match = contactMap.get(holderId);
            holderName = match?.name ?? null;
            holderClientId = match?.clientId ?? null;
            break;
          }
          case 'user': {
            holderName = userMap.get(holderId) ?? null;
            holderClientId = null;
            break;
          }
          case 'location': {
            const match = locationMap.get(holderId);
            holderName = match?.name ?? null;
            holderClientId = match?.clientId ?? null;
            break;
          }
          case 'asset': {
            const match = assetMap.get(holderId);
            holderName = match?.name ?? null;
            holderClientId = match?.clientId ?? null;
            break;
          }
          case 'client': {
            const match = clientMap.get(holderId);
            holderName = match?.name ?? null;
            holderClientId = match?.clientId ?? null;
            break;
          }
        }

        const isOverdue = isCheckoutOverdue(
          { state, checked_in_at: checkedInAt, expected_checkin_at: expectedCheckinAt },
          nowMs,
          timezone,
        );

        return {
          checkout_id: String(row.checkout_id),
          item_kind: row.item_kind as CheckoutItemKind,
          item_id: String(row.item_id),
          quantity: Number(row.quantity ?? 1),
          holder_kind: holderKind,
          holder_id: holderId,
          holder_name: holderName,
          holder_client_id: holderClientId,
          client_id: String(row.client_id),
          checked_out_at: toIsoRequired(row.checked_out_at),
          checked_out_by: checkedOutBy,
          checked_out_by_name: checkedOutBy ? (userMap.get(checkedOutBy) ?? null) : null,
          expected_checkin_at: expectedCheckinAt,
          checked_in_at: checkedInAt,
          checked_in_by: checkedInBy,
          checked_in_by_name: checkedInBy ? (userMap.get(checkedInBy) ?? null) : null,
          checkout_note: typeof row.checkout_note === 'string' ? row.checkout_note : null,
          checkin_note: typeof row.checkin_note === 'string' ? row.checkin_note : null,
          source: row.source as CheckoutSource,
          state,
          requested_by: requestedBy,
          requested_by_name: requestedBy ? (userMap.get(requestedBy) ?? null) : null,
          approved_by: approvedBy,
          approved_by_name: approvedBy ? (userMap.get(approvedBy) ?? null) : null,
          approved_at: approvedAt,
          rejection_note: typeof row.rejection_note === 'string' ? row.rejection_note : null,
          checkin_requested_by: checkinRequestedBy,
          checkin_requested_by_name: checkinRequestedBy ? (userMap.get(checkinRequestedBy) ?? null) : null,
          checkin_requested_at: toIsoOrNull(row.checkin_requested_at),
          acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
          acceptance_request_id: trimOrNull(row.acceptance_request_id),
          is_overdue: isOverdue,
        };
      });

      const openCheckout =
        checkouts.find((entry) => entry.state === 'open' && entry.checked_in_at === null) ?? null;

      return {
        open_checkout: openCheckout,
        checkouts,
        viewer,
      };
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Dark checkout server action (F072): requires coarse `asset:update` plus
 * record-level `read` and `update` authorization on the target asset.
 * Also verifies the caller's read scope covers the holder asset (`holder.kind === 'asset'`)
 * or target client (`holder.kind` in `'client' | 'contact' | 'location'`) so
 * unreadable assets, clients, contacts, or locations cannot be probed.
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
      const { asset, context } = await assertAssetUpdateAllowed(trx, tenant, user as AssetAuthUser, assetId);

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
      } else if (holder?.kind === 'client') {
        const holderClientId = typeof holder.id === 'string' ? holder.id.trim() : '';
        const holderClient = holderClientId
          ? await tenantDb(trx, tenant)
              .table('clients')
              .where({ client_id: holderClientId })
              .first<{ client_id: string }>('client_id')
          : undefined;
        const readable = Boolean(
          holderClient && (
            holderClient.client_id === asset.client_id
            || await isClientInAssetReadScope(trx, context, holderClient.client_id)
          )
        );
        if (!readable) {
          throw new AssetCheckoutError('holder_not_found', `Client holder "${holderClientId}" not found`);
        }
      } else if (holder?.kind === 'contact') {
        const holderContactId = typeof holder.id === 'string' ? holder.id.trim() : '';
        const holderContact = holderContactId
          ? await tenantDb(trx, tenant)
              .table('contacts')
              .where({ contact_name_id: holderContactId })
              .first<{ contact_name_id: string; client_id?: string | null }>('contact_name_id', 'client_id')
          : undefined;
        const readable = Boolean(
          holderContact?.client_id && (
            holderContact.client_id === asset.client_id
            || await isClientInAssetReadScope(trx, context, holderContact.client_id)
          )
        );
        if (!readable) {
          throw new AssetCheckoutError('holder_not_found', `Contact holder "${holderContactId}" not found`);
        }
      } else if (holder?.kind === 'location') {
        const holderLocationId = typeof holder.id === 'string' ? holder.id.trim() : '';
        const holderLocation = holderLocationId
          ? await tenantDb(trx, tenant)
              .table('client_locations')
              .where({ location_id: holderLocationId })
              .first<{ location_id: string; client_id?: string | null }>('location_id', 'client_id')
          : undefined;
        const readable = Boolean(
          holderLocation?.client_id && (
            holderLocation.client_id === asset.client_id
            || await isClientInAssetReadScope(trx, context, holderLocation.client_id)
          )
        );
        if (!readable) {
          throw new AssetCheckoutError('holder_not_found', `Location holder "${holderLocationId}" not found`);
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
          requestedByUserId: user.user_id,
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

/**
 * Dark approval server action (F089, F090, F091): requires coarse `asset_checkout:approve`
 * plus record-level `read` and `update` authorization on the checkout's asset.
 * Missing checkouts and checkouts for unreadable assets fail closed with `checkout_not_found`.
 */
export const approveAssetCheckout = withAuth(async (
  user,
  { tenant },
  checkoutId: string,
  options?: ApproveAssetCheckoutOptions
): Promise<ApproveCheckoutResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset_checkout', 'approve')) {
    return permissionError('Permission denied: Cannot approve asset checkouts');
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

      return approveCheckout(trx, tenant, row.checkout_id, {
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

/**
 * Dark rejection server action (F089, F091): requires coarse `asset_checkout:approve`
 * plus record-level `read` and `update` authorization on the checkout's asset.
 * Missing checkouts and checkouts for unreadable assets fail closed with `checkout_not_found`.
 */
export const rejectAssetCheckout = withAuth(async (
  user,
  { tenant },
  checkoutId: string,
  options?: RejectAssetCheckoutOptions
): Promise<RejectCheckoutResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset_checkout', 'approve')) {
    return permissionError('Permission denied: Cannot approve asset checkouts');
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

      return rejectCheckout(trx, tenant, row.checkout_id, {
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

/**
 * Dark check-in request server action (FR-A A11 strict custody): the user holding an open
 * asset checkout asks another user with `asset_checkout:approve` to check it in. Requires
 * coarse `asset:read` plus record-level `read` authorization on the checkout's asset; the
 * engine refuses anyone but the user holder. Repeating the request is a no-op
 * (`alreadyRequested: true`). Missing checkouts and checkouts for unreadable assets fail
 * closed with `checkout_not_found`.
 */
export const requestAssetCheckin = withAuth(async (
  user,
  { tenant },
  checkoutId: string
): Promise<RequestCheckinResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset', 'read')) {
    return permissionError('Permission denied: Cannot read assets', 'msp/assets:errors.permissions.readAssets');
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

      return requestCheckin(trx, tenant, row.checkout_id, { actorUserId: user.user_id });
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Edits the expected check-in date of an OPEN asset checkout (F028), from the holder row.
 *
 * Same authorization as check-out / check-in: coarse `asset:update`, then record-level `read` and `update`
 * on the checked-out asset; a missing checkout or an unreadable asset fails closed with the same not-found
 * error. A closed checkout is rejected (`checkout_not_open`). `expectedCheckinAt` is a calendar date
 * (`YYYY-MM-DD`) or an ISO timestamp, stored like the check-out dialog's date. Moving the date re-arms the
 * `asset.checkin_due` trigger: its dedupe keys include the expected date.
 */
export const updateAssetCheckoutExpectedCheckin = withAuth(async (
  user,
  { tenant },
  checkoutId: string,
  expectedCheckinAt: string
): Promise<Checkout | AssetActionError> => {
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

      const normalizedDate = typeof expectedCheckinAt === 'string' ? expectedCheckinAt.trim() : '';
      if (!normalizedDate || !Number.isFinite(new Date(normalizedDate).getTime())) {
        throw new AssetCheckoutError('invalid_timestamp', 'A valid expected check-in date is required');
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

      // Throws "Asset not found" (unreadable) / "Permission denied" (outside update scope).
      await assertAssetUpdateAllowed(trx, tenant, user as AssetAuthUser, row.item_id);

      return updateCheckoutExpectedCheckin(trx, tenant, row.checkout_id, normalizedDate, {
        actorUserId: user.user_id,
      });
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export interface BulkAssetCheckoutResult {
  asset_id: string;
  success: boolean;
  /** Check in only: the asset had no open checkout, so there was nothing to do (not a failure). */
  skipped?: boolean;
  error?: string;
}

export interface BulkAssetCheckoutResponse {
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  results: BulkAssetCheckoutResult[];
}

const BULK_ASSET_CHECKOUT_LIMIT = 100;

function normalizeBulkCheckoutAssetIds(assetIds: string[]): string[] {
  const ids = Array.from(new Set((assetIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)));
  if (ids.length === 0) throw new Error('Select at least one asset');
  if (ids.length > BULK_ASSET_CHECKOUT_LIMIT) {
    throw new Error(`Bulk actions are limited to ${BULK_ASSET_CHECKOUT_LIMIT} assets at a time`);
  }
  return ids;
}

function buildBulkCheckoutResponse(results: BulkAssetCheckoutResult[]): BulkAssetCheckoutResponse {
  const skipped = results.filter((result) => result.skipped).length;
  const succeeded = results.filter((result) => result.success && !result.skipped).length;
  return {
    total: results.length,
    succeeded,
    failed: results.length - succeeded - skipped,
    skipped,
    results,
  };
}

function bulkFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Action failed';
}

/**
 * S36 / F023: bulk Check out. Runs `checkOutAsset` once per asset (its own transaction, so one refused asset never
 * rolls back the others), which keeps the single-asset rules: coarse `asset:update`, record-level read/update on each
 * asset and on the holder, and every engine rule (A3 already-out, A4 holder/client match, A11 separation of duties).
 * Failures come back per asset for the partial-failure toast. Bulk never sends holder receipts.
 */
export const bulkCheckOutAssets = withAuth(async (
  user,
  _ctx,
  assetIds: string[],
  holder: CheckoutHolderRef,
  options?: Omit<CheckOutAssetOptions, 'notifyHolder'>
): Promise<BulkAssetCheckoutResponse | AssetActionError> => {
  if (!await hasPermission(user, 'asset', 'update')) {
    return permissionError('Permission denied: Cannot update assets', 'msp/assets:errors.permissions.updateAssets');
  }

  let ids: string[];
  try {
    ids = normalizeBulkCheckoutAssetIds(assetIds);
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const results: BulkAssetCheckoutResult[] = [];
  for (const assetId of ids) {
    try {
      const result = await checkOutAsset(assetId, holder, { ...options, source: options?.source ?? 'manual' });
      if (isAssetActionErrorResult(result)) {
        results.push({ asset_id: assetId, success: false, error: actionErrorText(result) });
      } else {
        results.push({ asset_id: assetId, success: true });
      }
    } catch (error) {
      results.push({ asset_id: assetId, success: false, error: bulkFailureMessage(error) });
    }
  }
  return buildBulkCheckoutResponse(results);
});

/**
 * S36 / F023: bulk Check in. Looks up each selected asset's open checkout server-side (so a selection that spans
 * pages needs no client-side checkout ids), then runs `checkInAsset` per asset. Assets with no open checkout are
 * reported as skipped. Permissions and the strict-custody / separation-of-duties rules are `checkInAsset`'s.
 */
export const bulkCheckInAssets = withAuth(async (
  user,
  { tenant },
  assetIds: string[],
  options?: CheckInAssetOptions
): Promise<BulkAssetCheckoutResponse | AssetActionError> => {
  if (!await hasPermission(user, 'asset', 'update')) {
    return permissionError('Permission denied: Cannot update assets', 'msp/assets:errors.permissions.updateAssets');
  }

  let ids: string[];
  try {
    ids = normalizeBulkCheckoutAssetIds(assetIds);
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();
  const openRows = await tenantDb(knex, tenant)
    .table('checkouts')
    .where({ item_kind: 'asset', state: 'open' })
    .whereNull('checked_in_at')
    .whereIn('item_id', ids)
    .select<Array<{ checkout_id: string; item_id: string }>>('checkout_id', 'item_id');
  const checkoutByAsset = new Map(openRows.map((row) => [row.item_id, row.checkout_id]));

  const results: BulkAssetCheckoutResult[] = [];
  for (const assetId of ids) {
    const checkoutId = checkoutByAsset.get(assetId);
    if (!checkoutId) {
      results.push({ asset_id: assetId, success: true, skipped: true });
      continue;
    }
    try {
      const result = await checkInAsset(checkoutId, options);
      if (isAssetActionErrorResult(result)) {
        results.push({ asset_id: assetId, success: false, error: actionErrorText(result) });
      } else {
        results.push({ asset_id: assetId, success: true });
      }
    } catch (error) {
      results.push({ asset_id: assetId, success: false, error: bulkFailureMessage(error) });
    }
  }
  return buildBulkCheckoutResponse(results);
});

function isAssetActionErrorResult(value: unknown): value is AssetActionError {
  return assetActionErrorFrom(value) !== null;
}

function actionErrorText(error: AssetActionError): string {
  const candidate = error as { permissionError?: unknown; actionError?: unknown };
  return typeof candidate.permissionError === 'string'
    ? candidate.permissionError
    : String(candidate.actionError ?? 'Action failed');
}


/**
 * Loads the checkout and enforces the approve/reject gate for the acceptance actions: coarse
 * `asset_checkout:approve` (checked by the caller) plus record-level `read` and `update` on the
 * checkout's asset. Missing or unreadable checkouts fail closed with `checkout_not_found`.
 * Acceptance is asset-checkout only in this slice.
 */
async function assertAcceptanceActionAllowed(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  checkoutId: string,
): Promise<string> {
  const normalizedId = typeof checkoutId === 'string' ? checkoutId.trim() : '';
  if (!normalizedId) {
    throw new AssetCheckoutError('checkout_not_found', 'Checkout ID is required');
  }
  const row = await tenantDb(trx, tenant)
    .table('checkouts')
    .where({ checkout_id: normalizedId })
    .first<{ checkout_id: string; item_kind: string; item_id: string }>('checkout_id', 'item_kind', 'item_id');
  if (!row || row.item_kind !== 'asset') {
    throw new AssetCheckoutError('checkout_not_found', `Checkout "${normalizedId}" not found`);
  }
  const context = await createAssetReadContext(trx, tenant, user);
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
  return row.checkout_id;
}

/** What the browser gets back from Resend: never the raw link token (S33 emails it server-side). */
export type ResendAssetCheckoutAcceptanceResult = {
  checkout: Checkout;
  requestId: string;
  linkExpiresAt: string;
  /** True when the new link was emailed to the holder. */
  emailed: boolean;
};

/**
 * Resend the acceptance request for an asset checkout (F035 / F040): revokes the live link (`superseded`),
 * issues a fresh one and emails it to the holder. Same gate as approve/reject. The server-registered sender
 * mints the link and emails it in one step, so the action never sees the raw token and returns none. Where no
 * sender is registered (no server runtime) the link is issued without mail (`emailed: false`).
 */
export const resendAssetCheckoutAcceptance = withAuth(async (
  user,
  { tenant },
  checkoutId: string,
): Promise<ResendAssetCheckoutAcceptanceResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset_checkout', 'approve')) {
    return permissionError('Permission denied: Cannot approve asset checkouts');
  }

  const { knex } = await createTenantKnex();

  try {
    const id = await withTransaction(knex, (trx: Knex.Transaction) =>
      assertAcceptanceActionAllowed(trx, tenant, user as AssetAuthUser, checkoutId));
    const sender = getCheckoutAcceptanceEmailSender();
    if (!sender) {
      const { checkout, requestId, linkExpiresAt } = await resendCheckoutAcceptance(knex, tenant, id, {
        actorUserId: user.user_id,
      });
      return { checkout, requestId, linkExpiresAt, emailed: false };
    }
    const outcome = await sender(tenant, id, user.user_id);
    // `in` narrows the union under every tsconfig (EE builds without strictNullChecks cannot narrow on `sent`).
    if (!('reason' in outcome)) {
      return { checkout: outcome.checkout, requestId: outcome.requestId, linkExpiresAt: outcome.linkExpiresAt, emailed: true };
    }
    const { reason } = outcome;
    if (['checkout_not_found', 'checkout_not_open', 'acceptance_not_required', 'acceptance_already_decided'].includes(reason)) {
      const refused = assetActionErrorFrom(new AssetCheckoutError(reason as any, 'The acceptance request could not be resent'));
      if (refused) return refused;
    }
    return actionError(`The acceptance email was not sent (${reason.replace(/_/g, ' ')})`);
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Mark an asset checkout accepted on the holder's behalf (F035): method `msp_marked`, required note, the acting
 * user as signer. Same gate as approve/reject; the holder themselves is refused by the model.
 */
export const markAssetCheckoutAccepted = withAuth(async (
  user,
  { tenant },
  checkoutId: string,
  note: string,
): Promise<CheckoutAcceptanceDecisionResult | AssetActionError> => {
  if (!await hasPermission(user, 'asset_checkout', 'approve')) {
    return permissionError('Permission denied: Cannot approve asset checkouts');
  }

  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const id = await assertAcceptanceActionAllowed(trx, tenant, user as AssetAuthUser, checkoutId);
      return markCheckoutAccepted(trx, tenant, id, { actorUserId: user.user_id, note });
    });
    // PRD D6: a receipt is stored on accept. Queued after commit through the server-registered enqueuer;
    // a queueing failure never undoes the acceptance.
    if (result.created && result.decision?.decision === 'accepted') {
      try {
        await getCheckoutAcceptanceReceiptEnqueuer()?.(tenant, result.decision.decision_id);
      } catch (error) {
        console.error('Failed to queue the acceptance receipt:', error instanceof Error ? error.message : 'unknown');
      }
    }
    return result;
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
