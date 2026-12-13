import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  isLicensedUserType,
  type Checkout,
  type CheckoutAcceptanceState,
  type CheckoutHolderKind,
  type CheckoutItemKind,
  type CheckoutSource,
  type CheckoutState,
  type IStockMovement,
  type IStockUnit,
  type ProductAssetRole,
} from '@alga-psa/types';
import { lockStockLevel, recordStockMovement } from '../lib/inventory/stockMovements';
import {
  computeDefaultExpectedCheckinAt,
  getAssetCheckoutSettings,
} from './assetCheckoutSettingsModel';
import {
  buildAssetAssignedPayload,
  buildAssetCheckedInPayload,
  buildAssetCheckedOutPayload,
  buildAssetUnassignedPayload,
} from '../workflow/streams/domainEventBuilders/assetEventBuilders';

/**
 * Single transactional checkout engine for assets, software licenses, and stocked products
 * (accessories, consumables, and components; plan 2026-11-09-asset-checkout-parity,
 * FR-A A2–A6 / A9, FR-F F2–F3, FR-G G3–G5 / G7).
 *
 * Every asset, license, and product checkout/check-in flows through `checkOut` and `checkIn` so
 * the `checkouts` ledger (and, for assets, `assets` denormalised holder/location/status columns
 * and `asset_history`; for products, `stock_levels` and `stock_movements`) stay consistent inside
 * one transaction.
 *
 * Dependency boundary: `packages/assets` depends on `@alga-psa/shared`, so this module
 * must not import from `@alga-psa/assets`. Builtin status slugs are mirrored locally
 * for the unseeded-tenant fallback (see `packages/assets/src/lib/assetStatusSchema.ts`).
 */

export const CHECKOUT_ITEM_KINDS: readonly CheckoutItemKind[] = ['asset', 'license', 'product'];

export const CHECKOUT_HOLDER_KINDS: readonly CheckoutHolderKind[] = [
  'contact',
  'user',
  'location',
  'asset',
  'client',
];

export const LICENSE_CHECKOUT_HOLDER_KINDS: readonly CheckoutHolderKind[] = [
  'contact',
  'user',
  'asset',
];

export const ACCESSORY_CONSUMABLE_HOLDER_KINDS: readonly CheckoutHolderKind[] = [
  'contact',
  'user',
  'location',
  'client',
];

export const COMPONENT_HOLDER_KINDS: readonly CheckoutHolderKind[] = ['asset'];

type CheckoutProductRole = 'accessory' | 'consumable' | 'component';
type ReturnableProductRole = 'accessory' | 'component';

const CHECKOUT_PRODUCT_ROLES: readonly CheckoutProductRole[] = [
  'accessory',
  'consumable',
  'component',
];

const RETURNABLE_PRODUCT_ROLES: readonly ReturnableProductRole[] = [
  'accessory',
  'component',
];

export const CHECKOUT_SOURCES: readonly CheckoutSource[] = [
  'manual',
  'api',
  'rmm',
  'bundle',
  'import',
  'merge',
  'system',
  'request',
  'receiving',
  'delivery',
  'staging',
];

/**
 * Mirrors `BUILTIN_ASSET_STATUS_SLUGS` in `packages/assets/src/lib/assetStatusSchema.ts`
 * so tenants whose `asset_statuses` table has not been seeded still validate builtin slugs.
 */
const BUILTIN_ASSET_STATUS_SLUGS: readonly string[] = [
  'active',
  'in_stock',
  'maintenance',
  'inactive',
  'retired',
  'held_by_msp',
];

/**
 * The default deployable status slug used when a tenant's `asset_statuses` table has
 * zero rows. Note: the PRD calls this kind "available", while the database constraint
 * (`asset_statuses_kind_check`) enforces `deployable | pending | undeployable | archived`.
 */
const DEFAULT_UNSEEDED_CHECKIN_STATUS = 'active';
const OPEN_ASSET_CHECKOUT_INDEX = 'idx_checkouts_one_open_asset';

export type AssetCheckoutErrorCode =
  | 'unsupported_item_kind'
  | 'invalid_holder_kind'
  | 'asset_not_found'
  | 'product_not_found'
  | 'product_not_tracked'
  | 'unsupported_product_role'
  | 'serialized_product_not_supported'
  | 'invalid_quantity'
  | 'invalid_stock_location'
  | 'insufficient_stock'
  | 'license_not_found'
  | 'no_seats_available'
  | 'license_not_reassignable'
  | 'missing_default_company'
  | 'holder_not_found'
  | 'holder_client_mismatch'
  | 'shared_mailbox_contact'
  | 'inactive_user'
  | 'non_msp_user'
  | 'inactive_location'
  | 'self_holder'
  | 'asset_holder_cycle'
  | 'already_checked_out'
  | 'checkout_not_found'
  | 'checkout_not_open'
  | 'invalid_status'
  | 'invalid_location'
  | 'invalid_source'
  | 'invalid_timestamp';

export class AssetCheckoutError extends Error {
  readonly code: AssetCheckoutErrorCode;

  constructor(code: AssetCheckoutErrorCode, message: string) {
    super(message);
    this.name = 'AssetCheckoutError';
    this.code = code;
  }
}

export function isAssetCheckoutError(error: unknown): error is AssetCheckoutError {
  return error instanceof AssetCheckoutError
    || (
      error instanceof Error
      && error.name === 'AssetCheckoutError'
      && typeof (error as { code?: unknown }).code === 'string'
    );
}

export interface CheckoutItemRef {
  kind: CheckoutItemKind;
  id: string;
}

export interface CheckoutHolderRef {
  kind: CheckoutHolderKind;
  id: string;
}

export interface CheckOutOptions {
  actorUserId?: string | null;
  source?: CheckoutSource;
  note?: string | null;
  expectedCheckinAt?: string | Date | null;
  checkedOutAt?: string | Date;
  transfer?: boolean;
  transferNote?: string | null;
  /** The RMM provider behind an `rmm` checkout, recorded on `asset_history`. */
  provider?: string | null;
  /** Units to check out (defaults to 1; assets must be 1; products must be a positive integer >= 1). */
  quantity?: number;
  /** Source `stock_locations.location_id` (required for non-serialized `item.kind === 'product'`). */
  stockLocationId?: string | null;
  /** Serialized loaner `stock_units.unit_id` to link and mirror (`status='on_loan'`, `loan_due_at`) inside this transaction. */
  stockUnitId?: string | null;
  /** Explicit borrowing client ID for loaner checkouts; verified against the resolved holder's client. */
  borrowerClientId?: string | null;
  /**
   * The dialog asked for a holder receipt email. Carried on the ASSET_CHECKED_OUT payload for
   * asset checkouts only; missing means false, so API/RMM/import/bulk callers never send mail.
   */
  notifyHolder?: boolean;
}

export interface CheckOutResult {
  checkout: Checkout;
  previousCheckout: Checkout | null;
  /** Stock movement written for serialized loaner checkouts (`loan_out`), when `stockUnitId` is passed. */
  stockMovement?: IStockMovement | null;
}

export type CheckoutRef = string | { checkout_id: string } | { checkoutId: string };

export interface CheckInOptions {
  actorUserId?: string | null;
  note?: string | null;
  status?: string;
  locationId?: string | null;
  checkedInAt?: string | Date;
  /** Units to return on a product checkout (defaults to full `checkout.quantity`; `< checkout.quantity` splits the row). */
  quantity?: number;
  /** Destination `stock_locations.location_id` for a product or serialized loaner check-in (defaults to `checkout.origin_stock_location_id` for accessories). */
  stockLocationId?: string | null;
  /** Serialized loaner `stock_units.unit_id` to return (`status='in_stock'`, clear client/due date) inside this transaction. */
  stockUnitId?: string | null;
  /**
   * The dialog asked for a holder receipt email. Carried on the ASSET_CHECKED_IN payload for
   * asset check-ins only; missing means false.
   */
  notifyHolder?: boolean;
}

export interface CheckInResult {
  checkout: Checkout;
  status: string | null;
  previousStatus: string | null;
  locationId: string | null;
  previousLocationId: string | null;
  /** Updated still-open checkout row when a product check-in splits an open row; `null` on full check-in. */
  remainingCheckout?: Checkout | null;
  /** Stock movement written for serialized loaner check-ins (`loan_in`), when `stockUnitId` is passed. */
  stockMovement?: IStockMovement | null;
}

export interface UpdateCheckoutExpectedCheckinOptions {
  actorUserId?: string | null;
  stockUnitId?: string | null;
}

export interface RecordHistoricalCheckoutOptions {
  actorUserId?: string | null;
  source?: CheckoutSource;
  checkedOutAt: string | Date;
  checkedInAt: string | Date;
  expectedCheckinAt?: string | Date | null;
  checkoutNote?: string | null;
  checkinNote?: string | null;
  /** Must be 1 for asset checkouts. */
  quantity?: number;
}

export interface RecordHistoricalCheckoutResult {
  checkout: Checkout;
}

export interface ValidateHolderOptions {
  /**
   * When true, relaxes live-only holder checks for already-closed historical stays:
   * allows inactive licensed MSP users and inactive client locations, and skips live
   * ancestor-chain cycle detection against the asset's current holder chain.
   * Ownership/client scoping, tenant existence, shared-mailbox, licensed MSP user type,
   * and self-holder checks remain enforced.
   */
  historical?: boolean;
}

export type CheckoutItemOwnership = 'client' | 'msp';

export interface CheckoutItemHolderContext {
  ownership: CheckoutItemOwnership;
  clientId: string;
  itemKind: CheckoutItemKind;
  itemId: string;
}

type AssetLockRow = {
  asset_id: string;
  client_id: string;
  ownership: CheckoutItemOwnership;
  status: string;
  location_id: string | null;
  holder_kind: CheckoutHolderKind | null;
  holder_id: string | null;
  contact_name_id: string | null;
};

const ASSET_LOCK_COLUMNS = [
  'asset_id',
  'client_id',
  'ownership',
  'status',
  'location_id',
  'holder_kind',
  'holder_id',
  'contact_name_id',
] as const;

type LicenseLockRow = {
  license_id: string;
  client_id: string | null;
  seats: number;
  reassignable: boolean;
};

const LICENSE_LOCK_COLUMNS = [
  'license_id',
  'client_id',
  'seats',
  'reassignable',
] as const;

export interface ResolvedHolder {
  kind: CheckoutHolderKind;
  id: string;
  displayName: string | null;
  clientId?: string | null;
}

function table(conn: Knex | Knex.Transaction, tenant: string, name: string): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table(name) as Knex.QueryBuilder<any, any>;
}

function checkoutEventCtx(tenant: string, occurredAt: string, actorUserId: string | null) {
  return {
    tenantId: tenant,
    occurredAt,
    actor: actorUserId
      ? { actorType: 'USER' as const, actorUserId }
      : { actorType: 'SYSTEM' as const },
  };
}

function toIsoRequired(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : value;
  }
  return new Date().toISOString();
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

function normalizeTimestamp(value: string | Date, fieldName: string): string {
  const date = value instanceof Date ? value : new Date(String(value).trim());
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`Invalid timestamp for ${fieldName}`);
  }
  return date.toISOString();
}

function normalizeHistoricalTimestamp(value: string | Date | null | undefined, fieldName: string): string {
  if (value == null || (typeof value === 'string' && value.trim().length === 0)) {
    throw new AssetCheckoutError('invalid_timestamp', `${fieldName} is required and must be a valid timestamp`);
  }
  const date = value instanceof Date ? value : new Date(String(value).trim());
  if (!Number.isFinite(date.getTime())) {
    throw new AssetCheckoutError('invalid_timestamp', `Invalid timestamp for ${fieldName}`);
  }
  return date.toISOString();
}

function mapCheckoutRow(row: any): Checkout {
  return {
    tenant: row.tenant,
    checkout_id: row.checkout_id,
    item_kind: row.item_kind as CheckoutItemKind,
    item_id: row.item_id,
    quantity: Number(row.quantity ?? 1),
    holder_kind: row.holder_kind as CheckoutHolderKind,
    holder_id: row.holder_id,
    client_id: row.client_id,
    checked_out_at: toIsoRequired(row.checked_out_at),
    checked_out_by: row.checked_out_by ?? null,
    expected_checkin_at: toIsoOrNull(row.expected_checkin_at),
    checked_in_at: toIsoOrNull(row.checked_in_at),
    checked_in_by: row.checked_in_by ?? null,
    checkout_note: row.checkout_note ?? null,
    checkin_note: row.checkin_note ?? null,
    source: row.source as CheckoutSource,
    state: row.state as CheckoutState,
    requested_by: row.requested_by ?? null,
    approved_by: row.approved_by ?? null,
    approved_at: toIsoOrNull(row.approved_at),
    rejection_note: row.rejection_note ?? null,
    acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
    acceptance_request_id: row.acceptance_request_id ?? null,
    origin_stock_location_id: row.origin_stock_location_id ?? null,
  };
}

function isOpenAssetCheckoutConflict(error: unknown): boolean {
  const dbError = error as { code?: string; constraint?: string; message?: string } | null;
  if (dbError?.code !== '23505') return false;
  const target = `${dbError.constraint ?? ''} ${dbError.message ?? ''}`;
  return target.includes(OPEN_ASSET_CHECKOUT_INDEX);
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
  const username = typeof row.username === 'string' ? row.username.trim() : '';
  return username || null;
}

function resolveCheckoutId(checkout: CheckoutRef): string {
  if (typeof checkout === 'string') return checkout.trim();
  if (checkout && typeof checkout === 'object') {
    if ('checkout_id' in checkout && typeof checkout.checkout_id === 'string') {
      return checkout.checkout_id.trim();
    }
    if ('checkoutId' in checkout && typeof checkout.checkoutId === 'string') {
      return checkout.checkoutId.trim();
    }
  }
  return '';
}

/**
 * Validates that `holder` satisfies FR-A A4 ownership, active-state, user-type,
 * shared-mailbox, and asset-cycle invariants in `tenant`, and resolves its display
 * metadata. Structured around `CheckoutItemHolderContext` so asset, license, and
 * product checkouts share one invariant set.
 */
export async function validateAndResolveHolder(
  trx: Knex | Knex.Transaction,
  tenant: string,
  item: CheckoutItemHolderContext,
  holder: CheckoutHolderRef,
  options?: ValidateHolderOptions,
): Promise<ResolvedHolder> {
  const isMspOwned = item.ownership === 'msp';
  const isHistorical = options?.historical === true;

  switch (holder.kind) {
    case 'contact': {
      const row = await table(trx, tenant, 'contacts')
        .where({ contact_name_id: holder.id })
        .first<{
          contact_name_id: string;
          full_name?: string | null;
          client_id?: string | null;
          contact_kind?: string | null;
        }>('contact_name_id', 'full_name', 'client_id', 'contact_kind');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Contact holder "${holder.id}" not found`);
      }
      if (row.contact_kind === 'shared_mailbox') {
        throw new AssetCheckoutError(
          'shared_mailbox_contact',
          `Contact holder "${holder.id}" is a shared mailbox and cannot hold an item`,
        );
      }
      if (!isMspOwned && row.client_id !== item.clientId) {
        throw new AssetCheckoutError(
          'holder_client_mismatch',
          `Contact holder "${holder.id}" does not belong to the item's client`,
        );
      }
      return {
        kind: 'contact',
        id: row.contact_name_id,
        displayName: typeof row.full_name === 'string' && row.full_name.trim() ? row.full_name.trim() : null,
        clientId: row.client_id ?? null,
      };
    }
    case 'user': {
      const row = await table(trx, tenant, 'users')
        .where({ user_id: holder.id })
        .first<{
          user_id: string;
          first_name?: string | null;
          last_name?: string | null;
          username?: string | null;
          user_type?: string | null;
          is_inactive?: boolean | null;
        }>('user_id', 'first_name', 'last_name', 'username', 'user_type', 'is_inactive');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `User holder "${holder.id}" not found`);
      }
      if (!isHistorical && row.is_inactive !== false) {
        throw new AssetCheckoutError(
          'inactive_user',
          `User holder "${holder.id}" is inactive and cannot hold an item`,
        );
      }
      if (!isLicensedUserType(row.user_type)) {
        throw new AssetCheckoutError(
          'non_msp_user',
          `User holder "${holder.id}" is not an MSP staff user`,
        );
      }
      return {
        kind: 'user',
        id: row.user_id,
        displayName: formatUserDisplayName(row),
      };
    }
    case 'location': {
      const row = await table(trx, tenant, 'client_locations')
        .where({ location_id: holder.id })
        .first<{
          location_id: string;
          location_name?: string | null;
          client_id: string;
          is_active?: boolean | null;
        }>('location_id', 'location_name', 'client_id', 'is_active');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Location holder "${holder.id}" not found`);
      }
      if (!isHistorical && row.is_active !== true) {
        throw new AssetCheckoutError(
          'inactive_location',
          `Location holder "${holder.id}" is not active`,
        );
      }
      if (!isMspOwned && row.client_id !== item.clientId) {
        throw new AssetCheckoutError(
          'holder_client_mismatch',
          `Location holder "${holder.id}" does not belong to the item's client`,
        );
      }
      return {
        kind: 'location',
        id: row.location_id,
        displayName: typeof row.location_name === 'string' && row.location_name.trim() ? row.location_name.trim() : null,
        clientId: row.client_id,
      };
    }
    case 'asset': {
      if (item.itemKind === 'asset' && holder.id === item.itemId) {
        throw new AssetCheckoutError(
          'self_holder',
          `Asset "${item.itemId}" cannot be checked out to itself`,
        );
      }
      const row = await table(trx, tenant, 'assets')
        .where({ asset_id: holder.id })
        .first<{
          asset_id: string;
          client_id: string;
          name?: string | null;
          asset_tag?: string | null;
          holder_kind?: CheckoutHolderKind | null;
          holder_id?: string | null;
        }>('asset_id', 'client_id', 'name', 'asset_tag', 'holder_kind', 'holder_id');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Asset holder "${holder.id}" not found`);
      }
      if (row.client_id !== item.clientId) {
        throw new AssetCheckoutError(
          'holder_client_mismatch',
          `Asset holder "${holder.id}" does not belong to the item's client`,
        );
      }
      if (!isHistorical && item.itemKind === 'asset') {
        const visited = new Set<string>([row.asset_id]);
        let nextAssetId: string | null =
          row.holder_kind === 'asset' && row.holder_id ? row.holder_id : null;

        while (nextAssetId) {
          if (nextAssetId === item.itemId) {
            throw new AssetCheckoutError(
              'asset_holder_cycle',
              `Checking out asset "${item.itemId}" to asset "${holder.id}" would form an asset-holder cycle`,
            );
          }
          if (visited.has(nextAssetId)) {
            break;
          }
          visited.add(nextAssetId);

          const ancestor = await table(trx, tenant, 'assets')
            .where({ asset_id: nextAssetId })
            .first<{ holder_kind: CheckoutHolderKind | null; holder_id: string | null }>(
              'holder_kind',
              'holder_id',
            );
          nextAssetId =
            ancestor?.holder_kind === 'asset' && ancestor.holder_id ? ancestor.holder_id : null;
        }
      }
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null;
      const tag = typeof row.asset_tag === 'string' && row.asset_tag.trim() ? row.asset_tag.trim() : null;
      return {
        kind: 'asset',
        id: row.asset_id,
        displayName: name ?? tag,
        clientId: row.client_id,
      };
    }
    case 'client': {
      const row = await table(trx, tenant, 'clients')
        .where({ client_id: holder.id })
        .first<{ client_id: string; client_name?: string | null }>('client_id', 'client_name');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Client holder "${holder.id}" not found`);
      }
      if (!isMspOwned && row.client_id !== item.clientId) {
        throw new AssetCheckoutError(
          'holder_client_mismatch',
          `Client holder "${holder.id}" does not match the item's client`,
        );
      }
      return {
        kind: 'client',
        id: row.client_id,
        displayName: typeof row.client_name === 'string' && row.client_name.trim() ? row.client_name.trim() : null,
        clientId: row.client_id,
      };
    }
    default: {
      throw new AssetCheckoutError(
        'invalid_holder_kind',
        `Invalid holder kind "${String((holder as { kind?: unknown }).kind ?? '')}"`,
      );
    }
  }
}

/**
 * Walks upward from `startAssetId` along `holder_kind === 'asset'` links (guarded by a
 * `visited` set) to collect all asset IDs currently in the holder chain for locking.
 */
async function collectAncestorAssetIds(
  trx: Knex | Knex.Transaction,
  tenant: string,
  startAssetId: string,
): Promise<string[]> {
  const visited = new Set<string>();
  const ids: string[] = [];
  let currentId: string | null = startAssetId;

  while (currentId) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    ids.push(currentId);

    const row: { holder_kind: CheckoutHolderKind | null; holder_id: string | null } | undefined = await table(trx, tenant, 'assets')
      .where({ asset_id: currentId })
      .first<{ holder_kind: CheckoutHolderKind | null; holder_id: string | null }>(
        'holder_kind',
        'holder_id',
      );
    currentId = row?.holder_kind === 'asset' && row.holder_id ? row.holder_id : null;
  }

  return ids;
}

/**
 * Acquires `FOR UPDATE` row locks on the asset(s) involved in `checkOut`.
 * When `holder.kind === 'asset'`, locks the target asset, the holder asset, and any
 * ancestor assets along the holder chain in deterministic `asset_id ASC` order to
 * prevent A<->B deadlocks and concurrent cycle races.
 */
async function lockAssetForCheckOut(
  trx: Knex | Knex.Transaction,
  tenant: string,
  itemId: string,
  holder: CheckoutHolderRef,
): Promise<AssetLockRow | undefined> {
  if (holder.kind === 'asset' && holder.id !== itemId) {
    const ancestorIds = await collectAncestorAssetIds(trx, tenant, holder.id);
    const lockIds = Array.from(new Set([itemId, holder.id, ...ancestorIds])).sort();
    const lockedRows = await table(trx, tenant, 'assets')
      .whereIn('asset_id', lockIds)
      .orderBy('asset_id', 'asc')
      .forUpdate()
      .select<AssetLockRow[]>(...ASSET_LOCK_COLUMNS);

    return lockedRows.find((row) => row.asset_id === itemId);
  }

  return table(trx, tenant, 'assets')
    .where({ asset_id: itemId })
    .forUpdate()
    .first<AssetLockRow>(...ASSET_LOCK_COLUMNS);
}

/**
 * Resolves an asset's effective contact by walking upward through `holder_kind === 'asset'`
 * links until reaching a non-asset holder (FR-A A5). Returns the contact ID when the chain
 * terminates at a `contact` holder, or `null` otherwise (including on missing rows or loops).
 */
export async function resolveEffectiveContact(
  conn: Knex | Knex.Transaction,
  tenant: string,
  assetId: string,
): Promise<string | null> {
  const startId = typeof assetId === 'string' ? assetId.trim() : '';
  if (!startId) return null;

  const visited = new Set<string>();
  let currentAssetId: string | null = startId;

  while (currentAssetId) {
    if (visited.has(currentAssetId)) {
      return null;
    }
    visited.add(currentAssetId);

    const row: { holder_kind: CheckoutHolderKind | null; holder_id: string | null } | undefined = await table(conn, tenant, 'assets')
      .where({ asset_id: currentAssetId })
      .first<{ holder_kind: CheckoutHolderKind | null; holder_id: string | null }>(
        'holder_kind',
        'holder_id',
      );

    if (!row || !row.holder_kind || !row.holder_id) {
      return null;
    }

    if (row.holder_kind === 'contact') {
      return row.holder_id;
    }

    if (row.holder_kind === 'asset') {
      currentAssetId = row.holder_id;
      continue;
    }

    return null;
  }

  return null;
}

async function resolveEffectiveContactForHolder(
  trx: Knex | Knex.Transaction,
  tenant: string,
  holder: Pick<ResolvedHolder, 'kind' | 'id'>,
): Promise<string | null> {
  if (holder.kind === 'contact') {
    return holder.id;
  }
  if (holder.kind === 'asset') {
    return resolveEffectiveContact(trx, tenant, holder.id);
  }
  return null;
}

/**
 * Finds every descendant asset transitively held by `rootAssetId` via open asset checkouts
 * (`idx_checkouts_holder`), guarded by a `visited` set against pre-existing loops.
 */
async function findDescendantAssetIds(
  trx: Knex | Knex.Transaction,
  tenant: string,
  rootAssetId: string,
): Promise<string[]> {
  const visited = new Set<string>([rootAssetId]);
  const descendants: string[] = [];
  let frontier: string[] = [rootAssetId];

  while (frontier.length > 0) {
    const childRows = await table(trx, tenant, 'checkouts')
      .where({
        item_kind: 'asset',
        holder_kind: 'asset',
        state: 'open',
      })
      .whereNull('checked_in_at')
      .whereIn('holder_id', frontier)
      .select<{ item_id: string }[]>('item_id');

    const nextFrontier: string[] = [];
    for (const row of childRows) {
      const childId = row.item_id;
      if (typeof childId === 'string' && childId && !visited.has(childId)) {
        visited.add(childId);
        descendants.push(childId);
        nextFrontier.push(childId);
      }
    }
    frontier = nextFrontier;
  }

  return descendants;
}

/**
 * Propagates `effectiveContactId` onto `assets.contact_name_id` for every descendant asset
 * transitively held by `rootAssetId`, without modifying their open checkouts or direct holders.
 */
async function propagateEffectiveContactToDescendants(
  trx: Knex | Knex.Transaction,
  tenant: string,
  rootAssetId: string,
  effectiveContactId: string | null,
  now: string,
): Promise<void> {
  const descendantIds = await findDescendantAssetIds(trx, tenant, rootAssetId);
  if (descendantIds.length === 0) {
    return;
  }

  const sortedDescendantIds = [...descendantIds].sort();
  await table(trx, tenant, 'assets')
    .whereIn('asset_id', sortedDescendantIds)
    .update({
      contact_name_id: effectiveContactId,
      updated_at: now,
    });
}

/**
 * Best-effort display name lookup for `asset_history` when closing an existing checkout.
 * Returns `null` if the holder record was deleted after checkout so check-in is never blocked.
 */
async function resolveHolderDisplayName(
  trx: Knex | Knex.Transaction,
  tenant: string,
  holderKind: CheckoutHolderKind,
  holderId: string,
): Promise<string | null> {
  switch (holderKind) {
    case 'contact': {
      const row = await table(trx, tenant, 'contacts')
        .where({ contact_name_id: holderId })
        .first<{ full_name?: string | null }>('full_name');
      return typeof row?.full_name === 'string' && row.full_name.trim() ? row.full_name.trim() : null;
    }
    case 'user': {
      const row = await table(trx, tenant, 'users')
        .where({ user_id: holderId })
        .first<{ first_name?: string | null; last_name?: string | null; username?: string | null }>(
          'first_name',
          'last_name',
          'username',
        );
      return row ? formatUserDisplayName(row) : null;
    }
    case 'location': {
      const row = await table(trx, tenant, 'client_locations')
        .where({ location_id: holderId })
        .first<{ location_name?: string | null }>('location_name');
      return typeof row?.location_name === 'string' && row.location_name.trim() ? row.location_name.trim() : null;
    }
    case 'asset': {
      const row = await table(trx, tenant, 'assets')
        .where({ asset_id: holderId })
        .first<{ name?: string | null; asset_tag?: string | null }>('name', 'asset_tag');
      if (!row) return null;
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null;
      const tag = typeof row.asset_tag === 'string' && row.asset_tag.trim() ? row.asset_tag.trim() : null;
      return name ?? tag;
    }
    case 'client': {
      const row = await table(trx, tenant, 'clients')
        .where({ client_id: holderId })
        .first<{ client_name?: string | null }>('client_name');
      return typeof row?.client_name === 'string' && row.client_name.trim() ? row.client_name.trim() : null;
    }
    default:
      return null;
  }
}

/**
 * Resolves the asset status to apply on check-in (F012 / PRD A9).
 *
 * - Explicit `requestedStatus`: must match an active `asset_statuses` row for the tenant,
 *   the asset's current status, or a builtin slug when the tenant has zero `asset_statuses` rows.
 * - Omitted: first active `'deployable'` row ordered by `display_order ASC, label ASC`.
 *   Falls back to `'active'` when the tenant has zero `asset_statuses` rows, or leaves
 *   `asset.status` unchanged when rows exist but none are active `'deployable'`.
 */
async function resolveCheckInStatus(
  trx: Knex | Knex.Transaction,
  tenant: string,
  currentStatus: string,
  requestedStatus: string | undefined,
): Promise<string> {
  if (requestedStatus !== undefined) {
    const candidate = typeof requestedStatus === 'string' ? requestedStatus.trim() : '';
    if (!candidate) {
      throw new AssetCheckoutError('invalid_status', 'Check-in status must be a non-empty string');
    }

    const row = await table(trx, tenant, 'asset_statuses')
      .where({ slug: candidate })
      .first<{ slug: string; is_active: boolean }>('slug', 'is_active');

    if (row) {
      if (row.is_active || candidate === currentStatus) {
        return candidate;
      }
      throw new AssetCheckoutError('invalid_status', `Status "${candidate}" is not active`);
    }

    if (candidate === currentStatus) {
      return candidate;
    }

    const anyStatusRow = await table(trx, tenant, 'asset_statuses').first<{ status_id: string }>('status_id');
    if (!anyStatusRow && BUILTIN_ASSET_STATUS_SLUGS.includes(candidate)) {
      return candidate;
    }

    throw new AssetCheckoutError('invalid_status', `Status "${candidate}" is not valid for this tenant`);
  }

  const defaultDeployable = await table(trx, tenant, 'asset_statuses')
    .where({ is_active: true, kind: 'deployable' })
    .orderBy('display_order', 'asc')
    .orderBy('label', 'asc')
    .first<{ slug: string }>('slug');

  if (defaultDeployable?.slug) {
    return defaultDeployable.slug;
  }

  const anyStatusRow = await table(trx, tenant, 'asset_statuses').first<{ status_id: string }>('status_id');
  if (!anyStatusRow) {
    return DEFAULT_UNSEEDED_CHECKIN_STATUS;
  }

  return currentStatus;
}

function parsePositiveIntegerQuantity(value: unknown, fieldLabel: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new AssetCheckoutError('invalid_quantity', `${fieldLabel} must be a positive integer`);
  }
  return value;
}

type ProductInventorySettingsRow = {
  service_id: string;
  track_stock: boolean;
  is_serialized: boolean;
  asset_role?: ProductAssetRole | null;
};

type StockLocationRow = {
  location_id: string;
  name?: string | null;
  location_type?: string | null;
  client_id?: string | null;
  is_active?: boolean | null;
};

type StockUnitLockRow = {
  unit_id: string;
  service_id: string;
  status: string;
  location_id: string | null;
  client_id: string | null;
  asset_id: string | null;
  loan_due_at: string | Date | null;
};

const STOCK_UNIT_LOCK_COLUMNS = [
  'unit_id',
  'service_id',
  'status',
  'location_id',
  'client_id',
  'asset_id',
  'loan_due_at',
] as const;

/**
 * Computes the deterministic UUID that `20261206120000_create_checkouts_ledger.cjs`
 * assigned when backfilling a pre-existing on-loan `stock_units` row:
 * `md5('stock_units:' || unit_id::text)::uuid`.
 */
export function backfilledLoanerCheckoutId(unitId: string): string {
  const hex = createHash('md5').update(`stock_units:${unitId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function resolveLoanerMirrorClientId(
  resolvedHolder: ResolvedHolder,
  borrowerClientId: string | null,
): string | null {
  if (borrowerClientId) {
    if (resolvedHolder.clientId !== borrowerClientId) {
      throw new AssetCheckoutError(
        'holder_client_mismatch',
        `Holder "${resolvedHolder.id}" does not belong to borrowing client "${borrowerClientId}"`,
      );
    }
    return borrowerClientId;
  }
  return resolvedHolder.clientId ?? null;
}

async function requireActiveStockLocation(
  trx: Knex | Knex.Transaction,
  tenant: string,
  stockLocationId: string | null | undefined,
  label = 'Return stock location',
): Promise<StockLocationRow> {
  const trimmed = typeof stockLocationId === 'string' ? stockLocationId.trim() : '';
  if (!trimmed) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `${label} ID must be a non-empty string`,
    );
  }

  const location = await table(trx, tenant, 'stock_locations')
    .where({ location_id: trimmed })
    .first<StockLocationRow>('location_id', 'name', 'location_type', 'client_id', 'is_active');

  if (!location) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `${label} "${trimmed}" not found`,
    );
  }

  if (location.is_active !== true) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `${label} "${trimmed}" is not active`,
    );
  }

  return location;
}

async function requireProductInventorySettings<R extends CheckoutProductRole>(
  trx: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string,
  allowedRoles: readonly R[],
): Promise<{ settings: ProductInventorySettingsRow; assetRole: R }> {
  const settings = await table(trx, tenant, 'product_inventory_settings')
    .where({ service_id: serviceId })
    .first<ProductInventorySettingsRow>('service_id', 'track_stock', 'is_serialized', 'asset_role');

  if (!settings || settings.track_stock !== true) {
    throw new AssetCheckoutError(
      'product_not_tracked',
      `Product "${serviceId}" is not stock-tracked and cannot be checked out from inventory`,
    );
  }

  const assetRole = (settings.asset_role ?? 'none') as ProductAssetRole;
  if (!allowedRoles.includes(assetRole as R)) {
    const allowedList = allowedRoles.map((role) => `"${role}"`).join(', ');
    throw new AssetCheckoutError(
      'unsupported_product_role',
      `Product "${serviceId}" has asset role "${assetRole}"; allowed roles are ${allowedList}`,
    );
  }

  if (settings.is_serialized === true) {
    throw new AssetCheckoutError(
      'serialized_product_not_supported',
      `Product "${serviceId}" is serialized and cannot use non-serialized ${assetRole} checkout`,
    );
  }

  return { settings, assetRole: assetRole as R };
}

async function resolveDefaultCompanyClientId(
  trx: Knex | Knex.Transaction,
  tenant: string,
): Promise<string> {
  const row = await table(trx, tenant, 'tenant_companies')
    .where({ is_default: true })
    .whereNull('deleted_at')
    .first<{ client_id: string }>('client_id');

  if (!row?.client_id) {
    throw new AssetCheckoutError(
      'missing_default_company',
      'Tenant has no active default company record to own MSP stock checkouts',
    );
  }

  return row.client_id;
}

async function resolveExpectedCheckinAt(
  trx: Knex.Transaction,
  tenant: string,
  now: string,
  requested: string | Date | null | undefined,
  normalizedExplicit: string | undefined,
): Promise<string | null> {
  if (requested === null) {
    return null;
  }
  if (normalizedExplicit !== undefined) {
    return normalizedExplicit;
  }
  const settings = await getAssetCheckoutSettings(trx, tenant);
  return computeDefaultExpectedCheckinAt(now, settings.default_checkout_period_days);
}

async function checkOutProduct(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  holder: CheckoutHolderRef,
  params: {
    quantity: number;
    stockLocationId: string;
    source: CheckoutSource;
    now: string;
    requestedExpectedCheckinAt: string | Date | null | undefined;
    normalizedExpectedCheckinAt: string | undefined;
    actorUserId: string | null;
    note: string | null;
  },
): Promise<CheckOutResult> {
  const service = await table(trx, tenant, 'service_catalog')
    .where({ service_id: serviceId })
    .first<{ service_id: string; service_name?: string | null }>('service_id', 'service_name');

  if (!service) {
    throw new AssetCheckoutError('product_not_found', `Product "${serviceId}" not found`);
  }

  const { assetRole } = await requireProductInventorySettings(
    trx,
    tenant,
    serviceId,
    CHECKOUT_PRODUCT_ROLES,
  );

  if (assetRole === 'component') {
    if (!COMPONENT_HOLDER_KINDS.includes(holder.kind)) {
      throw new AssetCheckoutError(
        'invalid_holder_kind',
        `Component product checkouts can only be held by an asset; received holder kind "${holder.kind}"`,
      );
    }
  } else if (!ACCESSORY_CONSUMABLE_HOLDER_KINDS.includes(holder.kind)) {
    const roleLabel = assetRole === 'consumable' ? 'Consumable' : 'Accessory';
    throw new AssetCheckoutError(
      'invalid_holder_kind',
      `${roleLabel} product checkouts cannot be held by an asset; allowed holders are contact, user, location, or client`,
    );
  }

  const stockLocation = await table(trx, tenant, 'stock_locations')
    .where({ location_id: params.stockLocationId })
    .first<StockLocationRow>('location_id', 'name', 'location_type', 'client_id', 'is_active');

  if (!stockLocation) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `Stock location "${params.stockLocationId}" not found`,
    );
  }

  if (stockLocation.is_active !== true) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `Stock location "${params.stockLocationId}" is not active`,
    );
  }

  const ownership: CheckoutItemOwnership = stockLocation.client_id != null ? 'client' : 'msp';
  const itemClientId =
    stockLocation.client_id != null
      ? stockLocation.client_id
      : await resolveDefaultCompanyClientId(trx, tenant);

  const resolvedHolder = await validateAndResolveHolder(
    trx,
    tenant,
    {
      ownership,
      clientId: itemClientId,
      itemKind: 'product',
      itemId: serviceId,
    },
    holder,
  );

  // F058 / T026: acquire stock_levels FOR UPDATE before inserting the checkout and movement
  // so concurrent checkouts serialize on the balance row and never drive on-hand negative.
  const level = await lockStockLevel(trx, tenant, serviceId, stockLocation.location_id);
  const onHand = Number(level.quantity_on_hand ?? 0);
  const reserved = Number(level.reserved_quantity ?? 0);
  const held = Number(level.held_quantity ?? 0);
  const free = onHand - reserved - held;
  const label = service.service_name?.trim() || serviceId;

  if (params.quantity > onHand) {
    throw new AssetCheckoutError(
      'insufficient_stock',
      `Insufficient stock for "${label}": ${onHand} on hand, ${params.quantity} requested`,
    );
  }
  if (params.quantity > onHand - held) {
    throw new AssetCheckoutError(
      'insufficient_stock',
      `Insufficient free stock for "${label}": ${Math.max(0, free)} free (${held} on hard hold), ${params.quantity} requested`,
    );
  }
  if (params.quantity > free) {
    throw new AssetCheckoutError(
      'insufficient_stock',
      `Insufficient free stock for "${label}": ${Math.max(0, free)} free (${reserved} reserved), ${params.quantity} requested`,
    );
  }

  const isConsumable = assetRole === 'consumable';
  const expectedCheckinAt = isConsumable
    ? null
    : await resolveExpectedCheckinAt(
        trx,
        tenant,
        params.now,
        params.requestedExpectedCheckinAt,
        params.normalizedExpectedCheckinAt,
      );

  const [insertedRow] = await table(trx, tenant, 'checkouts')
    .insert({
      tenant,
      item_kind: 'product',
      item_id: serviceId,
      quantity: params.quantity,
      holder_kind: resolvedHolder.kind,
      holder_id: resolvedHolder.id,
      client_id: itemClientId,
      origin_stock_location_id: stockLocation.location_id,
      checked_out_at: params.now,
      checked_out_by: params.actorUserId,
      expected_checkin_at: expectedCheckinAt,
      ...(isConsumable
        ? {
            checked_in_at: params.now,
            checked_in_by: params.actorUserId,
            checkin_note: null,
          }
        : {}),
      checkout_note: params.note,
      source: params.source,
      state: isConsumable ? 'closed' : 'open',
      acceptance_state: 'not_required',
    })
    .returning('*');

  const checkout = mapCheckoutRow(insertedRow);

  await recordStockMovement(trx, tenant, {
    movement_type: 'issue_out',
    service_id: serviceId,
    quantity: params.quantity,
    from_location_id: stockLocation.location_id,
    source_doc_type: 'checkout',
    source_doc_id: checkout.checkout_id,
    performed_by: params.actorUserId,
    reason: params.note,
  });

  const checkoutCtx = checkoutEventCtx(tenant, checkout.checked_out_at, params.actorUserId);
  const checkedOutPayload = buildAssetCheckedOutPayload({
    checkoutId: checkout.checkout_id,
    itemKind: checkout.item_kind,
    itemId: checkout.item_id,
    clientId: checkout.client_id,
    quantity: checkout.quantity,
    holderKind: checkout.holder_kind,
    holderId: checkout.holder_id,
    holderName: resolvedHolder.displayName,
    expectedCheckinAt: checkout.expected_checkin_at,
    source: checkout.source,
    acceptanceState: checkout.acceptance_state,
    checkedOutAt: checkout.checked_out_at,
    checkedOutByUserId: checkout.checked_out_by,
    note: checkout.checkout_note,
  });

  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'ASSET_CHECKED_OUT',
        payload: checkedOutPayload,
        ctx: checkoutCtx,
        idempotencyKey: `asset_checked_out:${checkout.checkout_id}`,
      }),
    `ASSET_CHECKED_OUT checkout=${checkout.checkout_id} product=${serviceId}`,
  );

  return { checkout, previousCheckout: null };
}

async function checkInProduct(
  trx: Knex.Transaction,
  tenant: string,
  checkoutId: string,
  initialRow: any,
  params: {
    requestedQuantity: number | undefined;
    requestedStockLocationId: string | null | undefined;
    now: string;
    actorUserId: string | null;
    note: string | null;
  },
): Promise<CheckInResult> {
  if (initialRow.state !== 'open' || initialRow.checked_in_at != null) {
    throw new AssetCheckoutError('checkout_not_open', `Checkout "${checkoutId}" is not open`);
  }

  await requireProductInventorySettings(trx, tenant, initialRow.item_id, RETURNABLE_PRODUCT_ROLES);

  let returnLocationId: string;
  if (params.requestedStockLocationId !== undefined && params.requestedStockLocationId !== null) {
    const trimmed =
      typeof params.requestedStockLocationId === 'string'
        ? params.requestedStockLocationId.trim()
        : '';
    if (!trimmed) {
      throw new AssetCheckoutError(
        'invalid_stock_location',
        'Return stock location ID must be a non-empty string',
      );
    }
    returnLocationId = trimmed;
  } else if (
    typeof initialRow.origin_stock_location_id === 'string' &&
    initialRow.origin_stock_location_id.trim()
  ) {
    returnLocationId = initialRow.origin_stock_location_id.trim();
  } else {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      'Return stock location ID is required when the checkout has no origin stock location',
    );
  }

  const targetLocation = await table(trx, tenant, 'stock_locations')
    .where({ location_id: returnLocationId })
    .first<StockLocationRow>('location_id', 'name', 'location_type', 'client_id', 'is_active');

  if (!targetLocation) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `Return stock location "${returnLocationId}" not found`,
    );
  }

  if (targetLocation.is_active !== true) {
    throw new AssetCheckoutError(
      'invalid_stock_location',
      `Return stock location "${returnLocationId}" is not active`,
    );
  }

  const originLocationId: string | null = initialRow.origin_stock_location_id ?? null;
  if (originLocationId && originLocationId !== targetLocation.location_id) {
    const originLocation = await table(trx, tenant, 'stock_locations')
      .where({ location_id: originLocationId })
      .first<Pick<StockLocationRow, 'location_id' | 'client_id'>>('location_id', 'client_id');

    if (originLocation && (originLocation.client_id ?? null) !== (targetLocation.client_id ?? null)) {
      throw new AssetCheckoutError(
        'invalid_stock_location',
        `Return stock location "${returnLocationId}" does not match the ownership of origin stock location "${originLocationId}"`,
      );
    }
  }

  // Lock stock_levels BEFORE checkouts so lock acquisition order matches `checkOut`
  // (stock_levels -> checkouts) and prevents deadlocks or concurrent double-returns.
  await lockStockLevel(trx, tenant, initialRow.item_id, targetLocation.location_id);

  const checkoutRow = await table(trx, tenant, 'checkouts')
    .where({ checkout_id: checkoutId })
    .forUpdate()
    .first();

  if (!checkoutRow) {
    throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
  }

  if (checkoutRow.state !== 'open' || checkoutRow.checked_in_at != null) {
    throw new AssetCheckoutError('checkout_not_open', `Checkout "${checkoutId}" is not open`);
  }

  const openQuantity = Number(checkoutRow.quantity ?? 1);
  const returnQuantity =
    params.requestedQuantity === undefined ? openQuantity : params.requestedQuantity;

  if (returnQuantity > openQuantity) {
    throw new AssetCheckoutError(
      'invalid_quantity',
      `Cannot check in ${returnQuantity} unit(s); only ${openQuantity} remain open on checkout "${checkoutId}"`,
    );
  }

  if (returnQuantity === openQuantity) {
    const [closedRow] = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .update({
        checked_in_at: params.now,
        checked_in_by: params.actorUserId,
        checkin_note: params.note,
        state: 'closed',
      })
      .returning('*');

    const closedCheckout = mapCheckoutRow(closedRow);

    await recordStockMovement(trx, tenant, {
      movement_type: 'issue_in',
      service_id: checkoutRow.item_id,
      quantity: returnQuantity,
      to_location_id: targetLocation.location_id,
      source_doc_type: 'checkout',
      source_doc_id: closedCheckout.checkout_id,
      performed_by: params.actorUserId,
      reason: params.note,
    });

    const holderName = await resolveHolderDisplayName(
      trx,
      tenant,
      closedCheckout.holder_kind,
      closedCheckout.holder_id,
    );
    const checkedInAt = closedCheckout.checked_in_at ?? params.now;
    const checkInCtx = checkoutEventCtx(tenant, checkedInAt, params.actorUserId);
    const checkedInPayload = buildAssetCheckedInPayload({
      checkoutId: closedCheckout.checkout_id,
      itemKind: closedCheckout.item_kind,
      itemId: closedCheckout.item_id,
      clientId: closedCheckout.client_id,
      quantity: closedCheckout.quantity,
      holderKind: closedCheckout.holder_kind,
      holderId: closedCheckout.holder_id,
      holderName,
      expectedCheckinAt: closedCheckout.expected_checkin_at,
      source: closedCheckout.source,
      acceptanceState: closedCheckout.acceptance_state,
      checkedInAt,
      checkedInByUserId: closedCheckout.checked_in_by,
      note: closedCheckout.checkin_note,
      locationId: targetLocation.location_id,
    });

    registerAfterCommit(
      trx,
      () =>
        publishWorkflowEvent({
          eventType: 'ASSET_CHECKED_IN',
          payload: checkedInPayload,
          ctx: checkInCtx,
          idempotencyKey: `asset_checked_in:${closedCheckout.checkout_id}`,
        }),
      `ASSET_CHECKED_IN checkout=${closedCheckout.checkout_id} product=${checkoutRow.item_id}`,
    );

    return {
      checkout: closedCheckout,
      remainingCheckout: null,
      status: null,
      previousStatus: null,
      locationId: targetLocation.location_id,
      previousLocationId: checkoutRow.origin_stock_location_id ?? null,
    };
  }

  // Partial check-in by splitting: shrink the existing open checkout row and insert
  // a closed checkout row for the returned slice so the caller's open checkout_id stays valid.
  const [updatedOpenRow] = await table(trx, tenant, 'checkouts')
    .where({ checkout_id: checkoutId })
    .update({
      quantity: openQuantity - returnQuantity,
    })
    .returning('*');

  const [closedSplitRow] = await table(trx, tenant, 'checkouts')
    .insert({
      tenant,
      item_kind: checkoutRow.item_kind,
      item_id: checkoutRow.item_id,
      quantity: returnQuantity,
      holder_kind: checkoutRow.holder_kind,
      holder_id: checkoutRow.holder_id,
      client_id: checkoutRow.client_id,
      checked_out_at: checkoutRow.checked_out_at,
      checked_out_by: checkoutRow.checked_out_by ?? null,
      expected_checkin_at: checkoutRow.expected_checkin_at ?? null,
      checked_in_at: params.now,
      checked_in_by: params.actorUserId,
      checkout_note: checkoutRow.checkout_note ?? null,
      checkin_note: params.note,
      source: checkoutRow.source,
      state: 'closed',
      acceptance_state: checkoutRow.acceptance_state ?? 'not_required',
      acceptance_request_id: checkoutRow.acceptance_request_id ?? null,
      origin_stock_location_id: checkoutRow.origin_stock_location_id ?? null,
    })
    .returning('*');

  const closedCheckout = mapCheckoutRow(closedSplitRow);
  const remainingCheckout = mapCheckoutRow(updatedOpenRow);

  await recordStockMovement(trx, tenant, {
    movement_type: 'issue_in',
    service_id: checkoutRow.item_id,
    quantity: returnQuantity,
    to_location_id: targetLocation.location_id,
    source_doc_type: 'checkout',
    source_doc_id: closedCheckout.checkout_id,
    performed_by: params.actorUserId,
    reason: params.note,
  });

  const holderName = await resolveHolderDisplayName(
    trx,
    tenant,
    closedCheckout.holder_kind,
    closedCheckout.holder_id,
  );
  const checkedInAt = closedCheckout.checked_in_at ?? params.now;
  const checkInCtx = checkoutEventCtx(tenant, checkedInAt, params.actorUserId);
  const checkedInPayload = buildAssetCheckedInPayload({
    checkoutId: closedCheckout.checkout_id,
    itemKind: closedCheckout.item_kind,
    itemId: closedCheckout.item_id,
    clientId: closedCheckout.client_id,
    quantity: closedCheckout.quantity,
    holderKind: closedCheckout.holder_kind,
    holderId: closedCheckout.holder_id,
    holderName,
    expectedCheckinAt: closedCheckout.expected_checkin_at,
    source: closedCheckout.source,
    acceptanceState: closedCheckout.acceptance_state,
    checkedInAt,
    checkedInByUserId: closedCheckout.checked_in_by,
    note: closedCheckout.checkin_note,
    locationId: targetLocation.location_id,
  });

  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'ASSET_CHECKED_IN',
        payload: checkedInPayload,
        ctx: checkInCtx,
        idempotencyKey: `asset_checked_in:${closedCheckout.checkout_id}`,
      }),
    `ASSET_CHECKED_IN checkout=${closedCheckout.checkout_id} product=${checkoutRow.item_id}`,
  );

  return {
    checkout: closedCheckout,
    remainingCheckout,
    status: null,
    previousStatus: null,
    locationId: targetLocation.location_id,
    previousLocationId: checkoutRow.origin_stock_location_id ?? null,
  };
}

async function checkOutLoanerProductUnit(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  holder: CheckoutHolderRef,
  params: {
    stockUnitId: string;
    borrowerClientId: string | null;
    source: CheckoutSource;
    now: string;
    requestedExpectedCheckinAt: string | Date | null | undefined;
    normalizedExpectedCheckinAt: string | undefined;
    actorUserId: string | null;
    note: string | null;
  },
): Promise<CheckOutResult> {
  const expectedCheckinAt = await resolveExpectedCheckinAt(
    trx,
    tenant,
    params.now,
    params.requestedExpectedCheckinAt,
    params.normalizedExpectedCheckinAt,
  );
  // Lock stock_units first (matching checkIn lock order: stock_units -> checkouts -> stock_levels).
  const unit = await table(trx, tenant, 'stock_units')
    .where({ unit_id: params.stockUnitId })
    .forUpdate()
    .first<StockUnitLockRow>(...STOCK_UNIT_LOCK_COLUMNS);

  if (!unit) {
    throw new Error('Stock unit not found');
  }
  if (unit.status !== 'in_stock') {
    throw new Error(`Unit must be in_stock to loan out (current status: ${unit.status})`);
  }
  if (unit.service_id !== serviceId) {
    throw new AssetCheckoutError(
      'product_not_found',
      `Stock unit "${params.stockUnitId}" does not match product "${serviceId}"`,
    );
  }

  const service = await table(trx, tenant, 'service_catalog')
    .where({ service_id: serviceId })
    .first<{ service_id: string; service_name?: string | null }>('service_id', 'service_name');

  if (!service) {
    throw new AssetCheckoutError('product_not_found', `Product "${serviceId}" not found`);
  }

  let stockLocation: StockLocationRow | undefined;
  if (unit.location_id) {
    stockLocation = await table(trx, tenant, 'stock_locations')
      .where({ location_id: unit.location_id })
      .first<StockLocationRow>('location_id', 'name', 'location_type', 'client_id', 'is_active');
  }

  const ownership: CheckoutItemOwnership = stockLocation?.client_id != null ? 'client' : 'msp';
  const itemClientId =
    stockLocation?.client_id != null
      ? stockLocation.client_id
      : await resolveDefaultCompanyClientId(trx, tenant);

  const resolvedHolder = await validateAndResolveHolder(
    trx,
    tenant,
    {
      ownership,
      clientId: itemClientId,
      itemKind: 'product',
      itemId: serviceId,
    },
    holder,
  );

  const mirrorClientId = resolveLoanerMirrorClientId(resolvedHolder, params.borrowerClientId);

  const [insertedRow] = await table(trx, tenant, 'checkouts')
    .insert({
      tenant,
      item_kind: 'product',
      item_id: unit.service_id,
      quantity: 1,
      holder_kind: resolvedHolder.kind,
      holder_id: resolvedHolder.id,
      client_id: itemClientId,
      origin_stock_location_id: unit.location_id ?? null,
      checked_out_at: params.now,
      checked_out_by: params.actorUserId,
      expected_checkin_at: expectedCheckinAt,
      checkout_note: params.note,
      source: params.source,
      state: 'open',
      acceptance_state: 'not_required',
    })
    .returning('*');

  const checkout = mapCheckoutRow(insertedRow);

  const stockMovement = await recordStockMovement(trx, tenant, {
    movement_type: 'loan_out',
    service_id: unit.service_id,
    quantity: 1,
    unit_id: unit.unit_id,
    from_location_id: unit.location_id ?? null,
    source_doc_type: 'loan',
    source_doc_id: checkout.checkout_id,
    performed_by: params.actorUserId,
    reason: params.note,
    unitPatch: {
      status: 'on_loan',
      client_id: mirrorClientId,
      loan_due_at: expectedCheckinAt,
      location_id: null,
    },
  });

  const checkoutCtx = checkoutEventCtx(tenant, checkout.checked_out_at, params.actorUserId);
  const checkedOutPayload = buildAssetCheckedOutPayload({
    checkoutId: checkout.checkout_id,
    itemKind: checkout.item_kind,
    itemId: checkout.item_id,
    clientId: checkout.client_id,
    quantity: checkout.quantity,
    holderKind: checkout.holder_kind,
    holderId: checkout.holder_id,
    holderName: resolvedHolder.displayName,
    expectedCheckinAt: checkout.expected_checkin_at,
    source: checkout.source,
    acceptanceState: checkout.acceptance_state,
    checkedOutAt: checkout.checked_out_at,
    checkedOutByUserId: checkout.checked_out_by,
    note: checkout.checkout_note,
  });

  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'ASSET_CHECKED_OUT',
        payload: checkedOutPayload,
        ctx: checkoutCtx,
        idempotencyKey: `asset_checked_out:${checkout.checkout_id}`,
      }),
    `ASSET_CHECKED_OUT checkout=${checkout.checkout_id} product=${serviceId} unit=${unit.unit_id}`,
  );

  return { checkout, previousCheckout: null, stockMovement };
}

async function checkInLoanerProductUnit(
  trx: Knex.Transaction,
  tenant: string,
  checkoutId: string,
  initialRow: any,
  params: {
    stockUnitId: string;
    requestedQuantity: number | undefined;
    requestedStockLocationId: string | null | undefined;
    now: string;
    actorUserId: string | null;
    note: string | null;
  },
): Promise<CheckInResult> {
  if (params.requestedQuantity !== undefined && params.requestedQuantity !== 1) {
    throw new AssetCheckoutError(
      'invalid_quantity',
      'Serialized stock unit check-ins must have quantity 1',
    );
  }

  const targetLocation = await requireActiveStockLocation(
    trx,
    tenant,
    params.requestedStockLocationId,
    'Return stock location',
  );

  // Lock stock_units BEFORE checkouts (matching checkOut lock order: stock_units -> checkouts -> stock_levels).
  const unit = await table(trx, tenant, 'stock_units')
    .where({ unit_id: params.stockUnitId })
    .forUpdate()
    .first<StockUnitLockRow>(...STOCK_UNIT_LOCK_COLUMNS);

  if (!unit) {
    throw new Error('Stock unit not found');
  }
  if (unit.status !== 'on_loan') {
    throw new Error(`Unit must be on_loan to return (current status: ${unit.status})`);
  }
  if (unit.service_id !== initialRow.item_id) {
    throw new AssetCheckoutError(
      'product_not_found',
      `Stock unit "${params.stockUnitId}" does not match checkout product "${initialRow.item_id}"`,
    );
  }

  const checkoutRow = await table(trx, tenant, 'checkouts')
    .where({ checkout_id: checkoutId })
    .forUpdate()
    .first();

  if (!checkoutRow) {
    throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
  }
  if (checkoutRow.state !== 'open' || checkoutRow.checked_in_at != null) {
    throw new AssetCheckoutError('checkout_not_open', `Checkout "${checkoutId}" is not open`);
  }

  const openQuantity = Number(checkoutRow.quantity ?? 1);
  if (openQuantity !== 1) {
    throw new AssetCheckoutError(
      'invalid_quantity',
      `Serialized stock unit checkout "${checkoutId}" has unexpected quantity ${openQuantity}`,
    );
  }

  const [closedRow] = await table(trx, tenant, 'checkouts')
    .where({ checkout_id: checkoutId })
    .update({
      checked_in_at: params.now,
      checked_in_by: params.actorUserId,
      checkin_note: params.note,
      state: 'closed',
    })
    .returning('*');

  const closedCheckout = mapCheckoutRow(closedRow);

  const stockMovement = await recordStockMovement(trx, tenant, {
    movement_type: 'loan_in',
    service_id: unit.service_id,
    quantity: 1,
    unit_id: unit.unit_id,
    to_location_id: targetLocation.location_id,
    source_doc_type: 'loan',
    source_doc_id: closedCheckout.checkout_id,
    performed_by: params.actorUserId,
    reason: params.note,
    unitPatch: {
      status: 'in_stock',
      location_id: targetLocation.location_id,
      client_id: null,
      loan_due_at: null,
    },
  });

  const holderName = await resolveHolderDisplayName(
    trx,
    tenant,
    closedCheckout.holder_kind,
    closedCheckout.holder_id,
  );
  const checkedInAt = closedCheckout.checked_in_at ?? params.now;
  const checkInCtx = checkoutEventCtx(tenant, checkedInAt, params.actorUserId);
  const checkedInPayload = buildAssetCheckedInPayload({
    checkoutId: closedCheckout.checkout_id,
    itemKind: closedCheckout.item_kind,
    itemId: closedCheckout.item_id,
    clientId: closedCheckout.client_id,
    quantity: closedCheckout.quantity,
    holderKind: closedCheckout.holder_kind,
    holderId: closedCheckout.holder_id,
    holderName,
    expectedCheckinAt: closedCheckout.expected_checkin_at,
    source: closedCheckout.source,
    acceptanceState: closedCheckout.acceptance_state,
    checkedInAt,
    checkedInByUserId: closedCheckout.checked_in_by,
    note: closedCheckout.checkin_note,
    locationId: targetLocation.location_id,
  });

  registerAfterCommit(
    trx,
    () =>
      publishWorkflowEvent({
        eventType: 'ASSET_CHECKED_IN',
        payload: checkedInPayload,
        ctx: checkInCtx,
        idempotencyKey: `asset_checked_in:${closedCheckout.checkout_id}`,
      }),
    `ASSET_CHECKED_IN checkout=${closedCheckout.checkout_id} product=${unit.service_id} unit=${unit.unit_id}`,
  );

  return {
    checkout: closedCheckout,
    remainingCheckout: null,
    status: null,
    previousStatus: null,
    locationId: targetLocation.location_id,
    previousLocationId: checkoutRow.origin_stock_location_id ?? null,
    stockMovement,
  };
}

/**
 * Checks an asset, software license seat, or stocked product out to a holder.
 *
 * - For `item.kind === 'asset'`: supports all five holder kinds (`contact`, `user`,
 *   `location`, `asset`, `client`), enforces at-most-one open checkout (or closes the
 *   prior open checkout atomically when `options.transfer === true`), updates `assets`
 *   holder/contact/location columns, and records `asset_history`.
 * - For `item.kind === 'license'`: supports `contact`, `user`, and `asset` holders only,
 *   locks the `software_licenses` row `FOR UPDATE` to serialize seat allocation, enforces
 *   `usedSeats < license.seats`, and writes a ledger row without modifying `assets` or
 *   `asset_history`.
 * - For `item.kind === 'product'`: supports tracked non-serialized products across three
 *   `product_inventory_settings.asset_role` values, locking `stock_levels` `FOR UPDATE`,
 *   enforcing non-negative free stock, and writing an `issue_out` stock movement:
 *   - `'accessory'`: `contact`, `user`, `location`, or `client` holders; inserts an open
 *     checkout row that can be returned via `checkIn` (full or partial split).
 *   - `'consumable'`: `contact`, `user`, `location`, or `client` holders; inserts an
 *     immediately closed checkout row (`checked_out_at === checked_in_at`, `state: 'closed'`,
 *     `expected_checkin_at: null`) for history and is never returned.
 *   - `'component'`: `asset` holders only (owned by the stock location's client or the
 *     MSP default company); inserts an open checkout row without mutating the holder asset
 *     and can be removed back to a compatible stock location via `checkIn`.
 */
export async function checkOut(
  conn: Knex | Knex.Transaction,
  tenant: string,
  item: CheckoutItemRef,
  holder: CheckoutHolderRef,
  options?: CheckOutOptions,
): Promise<CheckOutResult> {
  if (!item || !CHECKOUT_ITEM_KINDS.includes(item.kind)) {
    throw new AssetCheckoutError(
      'unsupported_item_kind',
      `Checkout item kind "${String(item?.kind ?? '')}" is not supported; only "asset", "license", and "product" are supported`,
    );
  }

  const quantity =
    options?.quantity === undefined
      ? 1
      : parsePositiveIntegerQuantity(options.quantity, 'Checkout quantity');

  if (item.kind === 'asset' && quantity !== 1) {
    throw new AssetCheckoutError(
      'invalid_quantity',
      'Asset checkouts must have quantity 1',
    );
  }

  if (item.kind === 'license' && quantity !== 1) {
    throw new AssetCheckoutError(
      'invalid_quantity',
      'License checkouts must have quantity 1',
    );
  }

  const itemId = typeof item.id === 'string' ? item.id.trim() : '';
  if (!itemId) {
    if (item.kind === 'product') {
      throw new AssetCheckoutError('product_not_found', 'Product ID is required');
    }
    if (item.kind === 'license') {
      throw new AssetCheckoutError('license_not_found', 'License ID is required');
    }
    throw new AssetCheckoutError('asset_not_found', 'Asset ID is required');
  }

  if (!holder || !CHECKOUT_HOLDER_KINDS.includes(holder.kind)) {
    throw new AssetCheckoutError(
      'invalid_holder_kind',
      `Invalid holder kind "${String(holder?.kind ?? '')}"`,
    );
  }

  if (item.kind === 'license' && !LICENSE_CHECKOUT_HOLDER_KINDS.includes(holder.kind)) {
    throw new AssetCheckoutError(
      'invalid_holder_kind',
      `Holder kind "${holder.kind}" is not allowed for license checkouts; allowed kinds are contact, user, asset`,
    );
  }

  const holderId = typeof holder.id === 'string' ? holder.id.trim() : '';
  if (!holderId) {
    throw new AssetCheckoutError('holder_not_found', 'Holder ID is required');
  }

  const source: CheckoutSource = options?.source ?? 'manual';
  if (!CHECKOUT_SOURCES.includes(source)) {
    throw new AssetCheckoutError('invalid_source', `Invalid checkout source "${String(source)}"`);
  }

  const now = options?.checkedOutAt !== undefined
    ? normalizeTimestamp(options.checkedOutAt, 'checkedOutAt')
    : new Date().toISOString();

  const normalizedExpectedCheckinAt =
    options?.expectedCheckinAt !== undefined && options.expectedCheckinAt !== null
      ? normalizeTimestamp(options.expectedCheckinAt, 'expectedCheckinAt')
      : undefined;

  const actorUserId = options?.actorUserId ?? null;
  const note = options?.note ?? null;
  const transferNote = options?.transferNote ?? null;
  const stockUnitId =
    typeof options?.stockUnitId === 'string' && options.stockUnitId.trim()
      ? options.stockUnitId.trim()
      : null;
  const borrowerClientId =
    typeof options?.borrowerClientId === 'string' && options.borrowerClientId.trim()
      ? options.borrowerClientId.trim()
      : null;

  if (item.kind === 'product') {
    if (stockUnitId) {
      if (quantity !== 1) {
        throw new AssetCheckoutError(
          'invalid_quantity',
          'Serialized stock unit checkouts must have quantity 1',
        );
      }

      return withTransaction(conn, (trx) =>
        checkOutLoanerProductUnit(
          trx,
          tenant,
          itemId,
          { kind: holder.kind, id: holderId },
          {
            stockUnitId,
            borrowerClientId,
            source,
            now,
            requestedExpectedCheckinAt: options?.expectedCheckinAt,
            normalizedExpectedCheckinAt,
            actorUserId,
            note,
          },
        ),
      );
    }

    const stockLocationId =
      typeof options?.stockLocationId === 'string' ? options.stockLocationId.trim() : '';
    if (!stockLocationId) {
      throw new AssetCheckoutError(
        'invalid_stock_location',
        'Stock location ID is required for product checkouts',
      );
    }

    return withTransaction(conn, (trx) =>
      checkOutProduct(
        trx,
        tenant,
        itemId,
        { kind: holder.kind, id: holderId },
        {
          quantity,
          stockLocationId,
          source,
          now,
          requestedExpectedCheckinAt: options?.expectedCheckinAt,
          normalizedExpectedCheckinAt,
          actorUserId,
          note,
        },
      ),
    );
  }

  if (item.kind === 'license') {
    if (stockUnitId) {
      throw new AssetCheckoutError(
        'unsupported_item_kind',
        'Stock unit checkouts are only supported for asset or product items',
      );
    }
    return withTransaction(conn, async (trx) => {
      // Lock the license row FOR UPDATE first (software_licenses -> checkouts) to serialize
      // concurrent seat allocations and match `checkIn` lock order.
      const license = await table(trx, tenant, 'software_licenses')
        .where({ license_id: itemId })
        .forUpdate()
        .first<LicenseLockRow>(...LICENSE_LOCK_COLUMNS);

      if (!license) {
        throw new AssetCheckoutError('license_not_found', `License "${itemId}" not found`);
      }

      let ownership: CheckoutItemOwnership;
      let checkoutClientId: string;
      if (license.client_id != null) {
        ownership = 'client';
        checkoutClientId = license.client_id;
      } else {
        ownership = 'msp';
        const defaultCompany = await table(trx, tenant, 'tenant_companies')
          .where({ is_default: true })
          .whereNull('deleted_at')
          .first<{ client_id: string }>('client_id');

        if (!defaultCompany?.client_id) {
          throw new AssetCheckoutError(
            'missing_default_company',
            'Cannot check out an MSP-internal license because the tenant has no active default company',
          );
        }
        checkoutClientId = defaultCompany.client_id;
      }

      const resolvedHolder = await validateAndResolveHolder(
        trx,
        tenant,
        {
          ownership,
          clientId: checkoutClientId,
          itemKind: 'license',
          itemId: license.license_id,
        },
        {
          kind: holder.kind,
          id: holderId,
        },
      );

      const seatUsageRow = await table(trx, tenant, 'checkouts')
        .where({ item_kind: 'license', item_id: license.license_id })
        .whereNull('checked_in_at')
        .whereNot({ state: 'requested' })
        .whereNot({ state: 'rejected' })
        .sum<{ used_seats: string | number | null }>('quantity as used_seats')
        .first();

      const usedSeats = Number(seatUsageRow?.used_seats ?? 0);
      const totalSeats = Number(license.seats);
      if (usedSeats >= totalSeats) {
        throw new AssetCheckoutError(
          'no_seats_available',
          `License "${license.license_id}" has no available seats (${usedSeats}/${totalSeats} in use)`,
        );
      }

      const expectedCheckinAt = await resolveExpectedCheckinAt(
        trx,
        tenant,
        now,
        options?.expectedCheckinAt,
        normalizedExpectedCheckinAt,
      );

      const [insertedRow] = await table(trx, tenant, 'checkouts')
        .insert({
          tenant,
          item_kind: 'license',
          item_id: license.license_id,
          quantity: 1,
          holder_kind: resolvedHolder.kind,
          holder_id: resolvedHolder.id,
          client_id: checkoutClientId,
          checked_out_at: now,
          checked_out_by: actorUserId,
          expected_checkin_at: expectedCheckinAt,
          checkout_note: note,
          source,
          state: 'open',
          acceptance_state: 'not_required',
        })
        .returning('*');

      const checkout = mapCheckoutRow(insertedRow);
      const checkoutCtx = checkoutEventCtx(tenant, checkout.checked_out_at, actorUserId);
      const checkedOutPayload = buildAssetCheckedOutPayload({
        checkoutId: checkout.checkout_id,
        itemKind: checkout.item_kind,
        itemId: checkout.item_id,
        clientId: checkout.client_id,
        quantity: checkout.quantity,
        holderKind: checkout.holder_kind,
        holderId: checkout.holder_id,
        holderName: resolvedHolder.displayName,
        expectedCheckinAt: checkout.expected_checkin_at,
        source: checkout.source,
        acceptanceState: checkout.acceptance_state,
        checkedOutAt: checkout.checked_out_at,
        checkedOutByUserId: checkout.checked_out_by,
        note: checkout.checkout_note,
      });

      registerAfterCommit(
        trx,
        () =>
          publishWorkflowEvent({
            eventType: 'ASSET_CHECKED_OUT',
            payload: checkedOutPayload,
            ctx: checkoutCtx,
            idempotencyKey: `asset_checked_out:${checkout.checkout_id}`,
          }),
        `ASSET_CHECKED_OUT checkout=${checkout.checkout_id} license=${license.license_id}`,
      );

      return {
        checkout,
        previousCheckout: null,
      };
    });
  }

  return withTransaction(conn, async (trx) => {
    let loanerUnit: StockUnitLockRow | null = null;
    if (stockUnitId) {
      // Lock stock_units BEFORE assets -> checkouts to match checkIn lock order.
      const unitRow = await table(trx, tenant, 'stock_units')
        .where({ unit_id: stockUnitId })
        .forUpdate()
        .first<StockUnitLockRow>(...STOCK_UNIT_LOCK_COLUMNS);

      if (!unitRow) {
        throw new Error('Stock unit not found');
      }
      if (unitRow.status !== 'in_stock') {
        throw new Error(`Unit must be in_stock to loan out (current status: ${unitRow.status})`);
      }
      if (unitRow.asset_id !== itemId) {
        throw new AssetCheckoutError(
          'asset_not_found',
          `Stock unit "${stockUnitId}" is not linked to asset "${itemId}"`,
        );
      }
      loanerUnit = unitRow;
    }

    const asset = await lockAssetForCheckOut(trx, tenant, itemId, {
      kind: holder.kind,
      id: holderId,
    });

    if (!asset) {
      throw new AssetCheckoutError('asset_not_found', `Asset "${itemId}" not found`);
    }

    const resolvedHolder = await validateAndResolveHolder(
      trx,
      tenant,
      {
        ownership: asset.ownership,
        clientId: asset.client_id,
        itemKind: 'asset',
        itemId: asset.asset_id,
      },
      {
        kind: holder.kind,
        id: holderId,
      },
    );

    const loanerMirrorClientId =
      loanerUnit || borrowerClientId
        ? resolveLoanerMirrorClientId(resolvedHolder, borrowerClientId)
        : null;

    const existingOpen = await table(trx, tenant, 'checkouts')
      .where({ item_kind: 'asset', item_id: asset.asset_id })
      .whereNull('checked_in_at')
      .whereNot({ state: 'requested' })
      .forUpdate()
      .first();

    let previousCheckout: Checkout | null = null;
    let previousHolderName: string | null = null;

    if (existingOpen) {
      if (!options?.transfer) {
        throw new AssetCheckoutError(
          'already_checked_out',
          `Asset "${asset.asset_id}" already has an open checkout`,
        );
      }

      const [closedRow] = await table(trx, tenant, 'checkouts')
        .where({ checkout_id: existingOpen.checkout_id })
        .update({
          checked_in_at: now,
          checked_in_by: actorUserId,
          checkin_note: transferNote,
          state: 'closed',
        })
        .returning('*');

      previousCheckout = mapCheckoutRow(closedRow);

      previousHolderName = await resolveHolderDisplayName(
        trx,
        tenant,
        previousCheckout.holder_kind,
        previousCheckout.holder_id,
      );

      await table(trx, tenant, 'asset_history').insert({
        tenant,
        asset_id: asset.asset_id,
        changed_by: actorUserId,
        change_type: 'checked_in',
        changes: {
          checkout_id: previousCheckout.checkout_id,
          holder_kind: previousCheckout.holder_kind,
          holder_id: previousCheckout.holder_id,
          holder_name: previousHolderName,
          transfer: true,
          note: transferNote,
        },
        changed_at: now,
      });
    }

    const expectedCheckinAt = await resolveExpectedCheckinAt(
      trx,
      tenant,
      now,
      options?.expectedCheckinAt,
      normalizedExpectedCheckinAt,
    );

    let insertedRow: any;
    try {
      [insertedRow] = await table(trx, tenant, 'checkouts')
        .insert({
          tenant,
          item_kind: 'asset',
          item_id: asset.asset_id,
          quantity: 1,
          holder_kind: resolvedHolder.kind,
          holder_id: resolvedHolder.id,
          client_id: asset.client_id,
          ...(loanerUnit ? { origin_stock_location_id: loanerUnit.location_id ?? null } : {}),
          checked_out_at: now,
          checked_out_by: actorUserId,
          expected_checkin_at: expectedCheckinAt,
          checkout_note: note,
          source,
          state: 'open',
          acceptance_state: 'not_required',
        })
        .returning('*');
    } catch (error) {
      if (isOpenAssetCheckoutConflict(error)) {
        throw new AssetCheckoutError(
          'already_checked_out',
          `Asset "${asset.asset_id}" already has an open checkout`,
        );
      }
      throw error;
    }

    const checkout = mapCheckoutRow(insertedRow);

    const shouldUpdateLocation =
      resolvedHolder.kind === 'location' && resolvedHolder.clientId === asset.client_id;

    const effectiveContactId = await resolveEffectiveContactForHolder(trx, tenant, resolvedHolder);

    const assetPatch: Record<string, unknown> = {
      holder_kind: resolvedHolder.kind,
      holder_id: resolvedHolder.id,
      contact_name_id: effectiveContactId,
      updated_at: now,
    };

    if (shouldUpdateLocation) {
      assetPatch.location_id = resolvedHolder.id;
    }

    await table(trx, tenant, 'assets')
      .where({ asset_id: asset.asset_id })
      .update(assetPatch);

    await propagateEffectiveContactToDescendants(trx, tenant, asset.asset_id, effectiveContactId, now);

    await table(trx, tenant, 'asset_history').insert({
      tenant,
      asset_id: asset.asset_id,
      changed_by: actorUserId,
      change_type: 'checked_out',
      changes: {
        checkout_id: checkout.checkout_id,
        source,
        holder_kind: resolvedHolder.kind,
        holder_id: resolvedHolder.id,
        holder_name: resolvedHolder.displayName,
        expected_checkin_at: expectedCheckinAt,
        note,
        ...(previousCheckout
          ? { transfer: true, previous_checkout_id: previousCheckout.checkout_id }
          : {}),
        ...(shouldUpdateLocation ? { location_id: resolvedHolder.id } : {}),
        ...(options?.provider ? { provider: options.provider } : {}),
      },
      changed_at: now,
    });

    let stockMovement: IStockMovement | null = null;
    if (loanerUnit) {
      stockMovement = await recordStockMovement(trx, tenant, {
        movement_type: 'loan_out',
        service_id: loanerUnit.service_id,
        quantity: 1,
        unit_id: loanerUnit.unit_id,
        from_location_id: loanerUnit.location_id ?? null,
        source_doc_type: 'loan',
        source_doc_id: checkout.checkout_id,
        performed_by: actorUserId,
        reason: note,
        unitPatch: {
          status: 'on_loan',
          client_id: loanerMirrorClientId,
          loan_due_at: expectedCheckinAt,
          location_id: null,
        },
      });
    }

    // Build all event payloads before registering after-commit hooks so any
    // payload construction error rolls back the transaction instead of failing
    // silently post-commit.
    if (previousCheckout) {
      const transferCtx = checkoutEventCtx(tenant, now, actorUserId);
      const transferCheckedInPayload = buildAssetCheckedInPayload({
        checkoutId: previousCheckout.checkout_id,
        itemKind: previousCheckout.item_kind,
        itemId: previousCheckout.item_id,
        assetId: asset.asset_id,
        clientId: previousCheckout.client_id,
        quantity: previousCheckout.quantity,
        holderKind: previousCheckout.holder_kind,
        holderId: previousCheckout.holder_id,
        holderName: previousHolderName,
        expectedCheckinAt: previousCheckout.expected_checkin_at,
        source: previousCheckout.source,
        acceptanceState: previousCheckout.acceptance_state,
        checkedInAt: now,
        checkedInByUserId: actorUserId,
        note: transferNote,
        transfer: true,
      });
      const transferUnassignedPayload = buildAssetUnassignedPayload({
        assetId: asset.asset_id,
        previousOwnerType: previousCheckout.holder_kind,
        previousOwnerId: previousCheckout.holder_id,
        unassignedAt: now,
        reason: transferNote ?? 'transfer',
      });
      const previousCheckoutId = previousCheckout.checkout_id;

      registerAfterCommit(
        trx,
        () =>
          publishWorkflowEvent({
            eventType: 'ASSET_CHECKED_IN',
            payload: transferCheckedInPayload,
            ctx: transferCtx,
            idempotencyKey: `asset_checked_in:${previousCheckoutId}:${now}`,
          }),
        `ASSET_CHECKED_IN checkout=${previousCheckoutId} asset=${asset.asset_id}`,
      );
      registerAfterCommit(
        trx,
        () =>
          publishWorkflowEvent({
            eventType: 'ASSET_UNASSIGNED',
            payload: transferUnassignedPayload,
            ctx: transferCtx,
            idempotencyKey: `asset_unassigned:${previousCheckoutId}:${now}`,
          }),
        `ASSET_UNASSIGNED checkout=${previousCheckoutId} asset=${asset.asset_id}`,
      );
    }

    const checkoutCtx = checkoutEventCtx(tenant, checkout.checked_out_at, actorUserId);
    const checkedOutPayload = buildAssetCheckedOutPayload({
      checkoutId: checkout.checkout_id,
      itemKind: checkout.item_kind,
      itemId: checkout.item_id,
      assetId: asset.asset_id,
      clientId: checkout.client_id,
      quantity: checkout.quantity,
      holderKind: checkout.holder_kind,
      holderId: checkout.holder_id,
      holderName: resolvedHolder.displayName,
      expectedCheckinAt: checkout.expected_checkin_at,
      source: checkout.source,
      acceptanceState: checkout.acceptance_state,
      checkedOutAt: checkout.checked_out_at,
      checkedOutByUserId: checkout.checked_out_by,
      note: checkout.checkout_note,
      ...(options?.notifyHolder === true ? { notifyHolder: true } : {}),
      ...(previousCheckout
        ? { transfer: true, previousCheckoutId: previousCheckout.checkout_id }
        : {}),
    });
    const assignedPayload = buildAssetAssignedPayload({
      assetId: asset.asset_id,
      ...(previousCheckout
        ? {
            previousOwnerType: previousCheckout.holder_kind,
            previousOwnerId: previousCheckout.holder_id,
          }
        : {}),
      newOwnerType: checkout.holder_kind,
      newOwnerId: checkout.holder_id,
      assignedAt: checkout.checked_out_at,
    });

    registerAfterCommit(
      trx,
      () =>
        publishWorkflowEvent({
          eventType: 'ASSET_CHECKED_OUT',
          payload: checkedOutPayload,
          ctx: checkoutCtx,
          idempotencyKey: `asset_checked_out:${checkout.checkout_id}`,
        }),
      `ASSET_CHECKED_OUT checkout=${checkout.checkout_id} asset=${asset.asset_id}`,
    );
    registerAfterCommit(
      trx,
      () =>
        publishWorkflowEvent({
          eventType: 'ASSET_ASSIGNED',
          payload: assignedPayload,
          ctx: checkoutCtx,
          idempotencyKey: `asset_assigned:${checkout.checkout_id}`,
        }),
      `ASSET_ASSIGNED checkout=${checkout.checkout_id} asset=${asset.asset_id}`,
    );

    return {
      checkout,
      previousCheckout,
      ...(loanerUnit ? { stockMovement } : {}),
    };
  });
}

/**
 * Checks an open asset, software license, or accessory product checkout back in.
 *
 * Runs inside a single transaction (reusing `conn` if it is already a `Knex.Transaction`):
 * - For assets: locks the asset row before the checkout row (matching `checkOut` lock
 *   ordering), closes the ledger row, clears holder columns, applies the chosen or default
 *   deployable status, optionally updates `assets.location_id`, and writes a `checked_in`
 *   `asset_history` row.
 * - For licenses: locks the `software_licenses` row before the checkout row, refuses
 *   non-reassignable licenses (`license_not_reassignable`), and closes the ledger row
 *   without modifying `assets` or `asset_history`.
 * - For accessory and component products: validates the checkout is open and returnable
 *   (refusing consumables), locks `stock_levels` before `checkouts` (matching `checkOut`),
 *   closes the row or splits it on partial check-in, and records an `issue_in` stock movement
 *   to the chosen compatible stock location (defaulting to `origin_stock_location_id`).
 */
export async function checkIn(
  conn: Knex | Knex.Transaction,
  tenant: string,
  checkout: CheckoutRef,
  options?: CheckInOptions,
): Promise<CheckInResult> {
  const checkoutId = resolveCheckoutId(checkout);
  if (!checkoutId) {
    throw new AssetCheckoutError('checkout_not_found', 'Checkout ID is required');
  }

  const requestedQuantity =
    options?.quantity === undefined
      ? undefined
      : parsePositiveIntegerQuantity(options.quantity, 'Check-in quantity');

  const now = options?.checkedInAt !== undefined
    ? normalizeTimestamp(options.checkedInAt, 'checkedInAt')
    : new Date().toISOString();

  const actorUserId = options?.actorUserId ?? null;
  const note = options?.note ?? null;
  const stockUnitId =
    typeof options?.stockUnitId === 'string' && options.stockUnitId.trim()
      ? options.stockUnitId.trim()
      : null;

  return withTransaction(conn, async (trx) => {
    const initialRow = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .first();

    if (!initialRow) {
      throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
    }

    if (initialRow.item_kind === 'product') {
      if (stockUnitId) {
        return checkInLoanerProductUnit(trx, tenant, checkoutId, initialRow, {
          stockUnitId,
          requestedQuantity,
          requestedStockLocationId: options?.stockLocationId,
          now,
          actorUserId,
          note,
        });
      }

      return checkInProduct(trx, tenant, checkoutId, initialRow, {
        requestedQuantity,
        requestedStockLocationId: options?.stockLocationId,
        now,
        actorUserId,
        note,
      });
    }

    if (initialRow.item_kind === 'license') {
      if (stockUnitId) {
        throw new AssetCheckoutError(
          'unsupported_item_kind',
          'Stock unit check-ins are only supported for asset or product items',
        );
      }
      if (requestedQuantity !== undefined && requestedQuantity !== 1) {
        throw new AssetCheckoutError(
          'invalid_quantity',
          'License check-ins must have quantity 1',
        );
      }

      // Lock the license row before locking the checkout row so lock acquisition order matches
      // `checkOut` (software_licenses -> checkouts) and cannot deadlock under concurrency.
      const license = await table(trx, tenant, 'software_licenses')
        .where({ license_id: initialRow.item_id })
        .forUpdate()
        .first<LicenseLockRow>(...LICENSE_LOCK_COLUMNS);

      if (!license) {
        throw new AssetCheckoutError('license_not_found', `License "${initialRow.item_id}" not found`);
      }

      const checkoutRow = await table(trx, tenant, 'checkouts')
        .where({ checkout_id: checkoutId })
        .forUpdate()
        .first();

      if (!checkoutRow) {
        throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
      }

      if (checkoutRow.state !== 'open' || checkoutRow.checked_in_at != null) {
        throw new AssetCheckoutError(
          'checkout_not_open',
          `Checkout "${checkoutId}" is not open`,
        );
      }

      if (license.reassignable === false) {
        throw new AssetCheckoutError(
          'license_not_reassignable',
          `License "${license.license_id}" is not reassignable and its seats cannot be checked in`,
        );
      }

      const [closedRow] = await table(trx, tenant, 'checkouts')
        .where({ checkout_id: checkoutId })
        .update({
          checked_in_at: now,
          checked_in_by: actorUserId,
          checkin_note: note,
          state: 'closed',
        })
        .returning('*');

      const closedCheckout = mapCheckoutRow(closedRow);
      const holderName = await resolveHolderDisplayName(
        trx,
        tenant,
        closedCheckout.holder_kind,
        closedCheckout.holder_id,
      );

      const checkedInAt = closedCheckout.checked_in_at ?? now;
      const checkInCtx = checkoutEventCtx(tenant, checkedInAt, actorUserId);
      const checkedInPayload = buildAssetCheckedInPayload({
        checkoutId: closedCheckout.checkout_id,
        itemKind: closedCheckout.item_kind,
        itemId: closedCheckout.item_id,
        clientId: closedCheckout.client_id,
        quantity: closedCheckout.quantity,
        holderKind: closedCheckout.holder_kind,
        holderId: closedCheckout.holder_id,
        holderName,
        expectedCheckinAt: closedCheckout.expected_checkin_at,
        source: closedCheckout.source,
        acceptanceState: closedCheckout.acceptance_state,
        checkedInAt,
        checkedInByUserId: closedCheckout.checked_in_by,
        note: closedCheckout.checkin_note,
      });

      registerAfterCommit(
        trx,
        () =>
          publishWorkflowEvent({
            eventType: 'ASSET_CHECKED_IN',
            payload: checkedInPayload,
            ctx: checkInCtx,
            idempotencyKey: `asset_checked_in:${closedCheckout.checkout_id}`,
          }),
        `ASSET_CHECKED_IN checkout=${closedCheckout.checkout_id} license=${license.license_id}`,
      );

      return {
        checkout: closedCheckout,
        status: null,
        previousStatus: null,
        locationId: null,
        previousLocationId: null,
      };
    }

    if (initialRow.item_kind !== 'asset') {
      throw new AssetCheckoutError(
        'unsupported_item_kind',
        `Checkout item kind "${String(initialRow.item_kind)}" is not supported; only "asset", "license", and "product" are supported`,
      );
    }

    if (requestedQuantity !== undefined && requestedQuantity !== 1) {
      throw new AssetCheckoutError(
        'invalid_quantity',
        'Asset check-ins must have quantity 1',
      );
    }

    let loanerUnit: StockUnitLockRow | null = null;
    let returnStockLocation: StockLocationRow | null = null;
    if (stockUnitId) {
      returnStockLocation = await requireActiveStockLocation(
        trx,
        tenant,
        options?.stockLocationId,
        'Return stock location',
      );

      // Lock stock_units BEFORE assets -> checkouts to match checkOut lock order.
      const unitRow = await table(trx, tenant, 'stock_units')
        .where({ unit_id: stockUnitId })
        .forUpdate()
        .first<StockUnitLockRow>(...STOCK_UNIT_LOCK_COLUMNS);

      if (!unitRow) {
        throw new Error('Stock unit not found');
      }
      if (unitRow.status !== 'on_loan') {
        throw new Error(`Unit must be on_loan to return (current status: ${unitRow.status})`);
      }
      if (unitRow.asset_id !== initialRow.item_id) {
        throw new AssetCheckoutError(
          'asset_not_found',
          `Stock unit "${stockUnitId}" is not linked to asset "${initialRow.item_id}"`,
        );
      }
      loanerUnit = unitRow;
    }

    // Lock the asset row before locking the checkout row so lock acquisition order matches
    // `checkOut` (assets -> checkouts) and cannot deadlock under concurrency.
    const asset = await table(trx, tenant, 'assets')
      .where({ asset_id: initialRow.item_id })
      .forUpdate()
      .first<AssetLockRow>(...ASSET_LOCK_COLUMNS);

    if (!asset) {
      throw new AssetCheckoutError('asset_not_found', `Asset "${initialRow.item_id}" not found`);
    }

    const checkoutRow = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .forUpdate()
      .first();

    if (!checkoutRow) {
      throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
    }

    if (checkoutRow.state !== 'open' || checkoutRow.checked_in_at != null) {
      throw new AssetCheckoutError(
        'checkout_not_open',
        `Checkout "${checkoutId}" is not open`,
      );
    }

    const targetStatus = await resolveCheckInStatus(trx, tenant, asset.status, options?.status);

    const previousLocationId = asset.location_id ?? null;
    let nextLocationId = previousLocationId;
    let locationChanged = false;

    if (options?.locationId !== undefined) {
      if (options.locationId === null) {
        nextLocationId = null;
        locationChanged = previousLocationId !== null;
      } else {
        const requestedLocationId = typeof options.locationId === 'string'
          ? options.locationId.trim()
          : '';
        if (!requestedLocationId) {
          throw new AssetCheckoutError(
            'invalid_location',
            'Return location ID must be a non-empty string or null',
          );
        }

        const locationRow = await table(trx, tenant, 'client_locations')
          .where({ location_id: requestedLocationId, client_id: asset.client_id })
          .first<{ location_id: string }>('location_id');

        if (!locationRow) {
          throw new AssetCheckoutError(
            'invalid_location',
            `Location "${requestedLocationId}" does not exist for this asset's client`,
          );
        }

        nextLocationId = locationRow.location_id;
        locationChanged = previousLocationId !== nextLocationId;
      }
    }

    const [closedRow] = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .update({
        checked_in_at: now,
        checked_in_by: actorUserId,
        checkin_note: note,
        state: 'closed',
      })
      .returning('*');

    const closedCheckout = mapCheckoutRow(closedRow);

    const assetPatch: Record<string, unknown> = {
      holder_kind: null,
      holder_id: null,
      contact_name_id: null,
      status: targetStatus,
      updated_at: now,
    };

    if (options?.locationId !== undefined) {
      assetPatch.location_id = nextLocationId;
    }

    await table(trx, tenant, 'assets')
      .where({ asset_id: asset.asset_id })
      .update(assetPatch);

    await propagateEffectiveContactToDescendants(trx, tenant, asset.asset_id, null, now);

    const holderName = await resolveHolderDisplayName(
      trx,
      tenant,
      closedCheckout.holder_kind,
      closedCheckout.holder_id,
    );

    await table(trx, tenant, 'asset_history').insert({
      tenant,
      asset_id: asset.asset_id,
      changed_by: actorUserId,
      change_type: 'checked_in',
      changes: {
        checkout_id: closedCheckout.checkout_id,
        holder_kind: closedCheckout.holder_kind,
        holder_id: closedCheckout.holder_id,
        holder_name: holderName,
        previous_status: asset.status,
        status: targetStatus,
        note,
        ...(locationChanged ? { location_id: nextLocationId } : {}),
      },
      changed_at: now,
    });

    let stockMovement: IStockMovement | null = null;
    if (loanerUnit && returnStockLocation) {
      stockMovement = await recordStockMovement(trx, tenant, {
        movement_type: 'loan_in',
        service_id: loanerUnit.service_id,
        quantity: 1,
        unit_id: loanerUnit.unit_id,
        to_location_id: returnStockLocation.location_id,
        source_doc_type: 'loan',
        source_doc_id: closedCheckout.checkout_id,
        performed_by: actorUserId,
        reason: note,
        unitPatch: {
          status: 'in_stock',
          location_id: returnStockLocation.location_id,
          client_id: null,
          loan_due_at: null,
        },
      });
    }

    const checkedInAt = closedCheckout.checked_in_at ?? now;
    const checkInCtx = checkoutEventCtx(tenant, checkedInAt, actorUserId);
    const checkedInPayload = buildAssetCheckedInPayload({
      checkoutId: closedCheckout.checkout_id,
      itemKind: closedCheckout.item_kind,
      itemId: closedCheckout.item_id,
      assetId: asset.asset_id,
      clientId: closedCheckout.client_id,
      quantity: closedCheckout.quantity,
      holderKind: closedCheckout.holder_kind,
      holderId: closedCheckout.holder_id,
      holderName,
      expectedCheckinAt: closedCheckout.expected_checkin_at,
      source: closedCheckout.source,
      acceptanceState: closedCheckout.acceptance_state,
      checkedInAt,
      checkedInByUserId: closedCheckout.checked_in_by,
      note: closedCheckout.checkin_note,
      status: targetStatus,
      previousStatus: asset.status,
      ...(nextLocationId ? { locationId: nextLocationId } : {}),
      ...(options?.notifyHolder === true ? { notifyHolder: true } : {}),
    });
    const unassignedPayload = buildAssetUnassignedPayload({
      assetId: asset.asset_id,
      previousOwnerType: closedCheckout.holder_kind,
      previousOwnerId: closedCheckout.holder_id,
      unassignedAt: checkedInAt,
      ...(note ? { reason: note } : {}),
    });

    registerAfterCommit(
      trx,
      () =>
        publishWorkflowEvent({
          eventType: 'ASSET_CHECKED_IN',
          payload: checkedInPayload,
          ctx: checkInCtx,
          idempotencyKey: `asset_checked_in:${closedCheckout.checkout_id}`,
        }),
      `ASSET_CHECKED_IN checkout=${closedCheckout.checkout_id} asset=${asset.asset_id}`,
    );
    registerAfterCommit(
      trx,
      () =>
        publishWorkflowEvent({
          eventType: 'ASSET_UNASSIGNED',
          payload: unassignedPayload,
          ctx: checkInCtx,
          idempotencyKey: `asset_unassigned:${closedCheckout.checkout_id}`,
        }),
      `ASSET_UNASSIGNED checkout=${closedCheckout.checkout_id} asset=${asset.asset_id}`,
    );

    return {
      checkout: closedCheckout,
      status: targetStatus,
      previousStatus: asset.status,
      locationId: nextLocationId,
      previousLocationId,
      ...(loanerUnit ? { stockMovement } : {}),
    };
  });
}

/**
 * Updates `checkouts.expected_checkin_at` on an open checkout inside a transaction,
 * mirroring `stock_units.loan_due_at` when linked to an on-loan stock unit.
 * Writes NO `stock_movements` row (a schedule update is not a physical stock movement).
 */
export async function updateCheckoutExpectedCheckin(
  conn: Knex | Knex.Transaction,
  tenant: string,
  checkout: CheckoutRef,
  expectedCheckinAt: string | Date | null,
  options?: UpdateCheckoutExpectedCheckinOptions,
): Promise<Checkout> {
  const checkoutId = resolveCheckoutId(checkout);
  if (!checkoutId) {
    throw new AssetCheckoutError('checkout_not_found', 'Checkout ID is required');
  }

  const normalizedExpectedCheckinAt =
    expectedCheckinAt != null
      ? normalizeTimestamp(expectedCheckinAt, 'expectedCheckinAt')
      : null;

  const explicitStockUnitId =
    typeof options?.stockUnitId === 'string' && options.stockUnitId.trim()
      ? options.stockUnitId.trim()
      : null;

  return withTransaction(conn, async (trx) => {
    let mirrorUnitId: string | null = explicitStockUnitId;

    if (explicitStockUnitId) {
      // Lock stock_units BEFORE checkouts to match checkOut / checkIn lock order.
      const unitRow = await table(trx, tenant, 'stock_units')
        .where({ unit_id: explicitStockUnitId })
        .forUpdate()
        .first<Pick<StockUnitLockRow, 'unit_id' | 'status'>>('unit_id', 'status');

      if (!unitRow) {
        throw new Error('Stock unit not found');
      }
      if (unitRow.status !== 'on_loan') {
        throw new Error(`Unit must be on_loan to change its due date (current status: ${unitRow.status})`);
      }
    } else {
      // Best-effort lookup of any linked on-loan stock unit BEFORE locking `checkouts`
      // so lock acquisition order always stays `stock_units -> checkouts`.
      const linkedMove = await table(trx, tenant, 'stock_movements')
        .where({ movement_type: 'loan_out', source_doc_type: 'loan', source_doc_id: checkoutId })
        .whereNotNull('unit_id')
        .orderBy('created_at', 'desc')
        .first<{ unit_id: string }>('unit_id');

      if (linkedMove?.unit_id) {
        const candidate = await table(trx, tenant, 'stock_units')
          .where({ unit_id: linkedMove.unit_id, status: 'on_loan' })
          .forUpdate()
          .first<{ unit_id: string }>('unit_id');
        if (candidate) {
          mirrorUnitId = candidate.unit_id;
        }
      } else {
        const peek = await table(trx, tenant, 'checkouts')
          .where({ checkout_id: checkoutId })
          .first<{ item_kind: string; item_id: string }>('item_kind', 'item_id');
        if (peek?.item_kind === 'asset') {
          const assetUnit = await table(trx, tenant, 'stock_units')
            .where({ asset_id: peek.item_id, status: 'on_loan' })
            .forUpdate()
            .first<{ unit_id: string }>('unit_id');
          if (assetUnit) {
            mirrorUnitId = assetUnit.unit_id;
          }
        }
      }
    }

    const checkoutRow = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .forUpdate()
      .first();

    if (!checkoutRow) {
      throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
    }
    if (checkoutRow.state !== 'open' || checkoutRow.checked_in_at != null) {
      throw new AssetCheckoutError('checkout_not_open', `Checkout "${checkoutId}" is not open`);
    }

    const [updatedRow] = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .update({
        expected_checkin_at: normalizedExpectedCheckinAt,
      })
      .returning('*');

    if (mirrorUnitId) {
      await table(trx, tenant, 'stock_units')
        .where({ unit_id: mirrorUnitId })
        .update({
          loan_due_at: normalizedExpectedCheckinAt,
          updated_at: trx.fn.now(),
        });
    }

    return mapCheckoutRow(updatedRow);
  });
}

/**
 * Resolves an on-loan `stock_units` row to its open `checkouts` ledger row using the
 * S23 3-step precedence rule:
 *   1. Latest `stock_movements` (`movement_type = 'loan_out'`, `source_doc_id IS NOT NULL`)
 *      pointing to an open checkout.
 *   2. Pre-S23 backfilled checkout with deterministic `md5('stock_units:' || unit_id)::uuid`.
 *   3. Asset-backed fallback when `unit.asset_id IS NOT NULL`: open `item_kind = 'asset'`
 *      checkout for `unit.asset_id`.
 */
export async function findOpenLoanerCheckoutForUnit(
  conn: Knex | Knex.Transaction,
  tenant: string,
  unit: Pick<IStockUnit, 'unit_id' | 'asset_id'> | string,
): Promise<Checkout | null> {
  let unitId: string;
  let assetId: string | null;

  if (typeof unit === 'string') {
    unitId = unit.trim();
    if (!unitId) return null;
    const unitRow = await table(conn, tenant, 'stock_units')
      .where({ unit_id: unitId })
      .first<{ unit_id: string; asset_id: string | null }>('unit_id', 'asset_id');
    if (!unitRow) return null;
    assetId = unitRow.asset_id ?? null;
  } else {
    unitId = typeof unit?.unit_id === 'string' ? unit.unit_id.trim() : '';
    if (!unitId) return null;
    assetId = unit.asset_id ?? null;
  }

  // 1. Primary: latest live loan_out movement link (source_doc_id -> checkout_id).
  const latestLoanOut = await table(conn, tenant, 'stock_movements')
    .where({ unit_id: unitId, movement_type: 'loan_out' })
    .whereNotNull('source_doc_id')
    .orderBy('created_at', 'desc')
    .orderBy('movement_id', 'desc')
    .first<{ source_doc_id: string | null }>('source_doc_id');

  if (latestLoanOut?.source_doc_id) {
    const linked = await table(conn, tenant, 'checkouts')
      .where({ checkout_id: latestLoanOut.source_doc_id, state: 'open' })
      .whereNull('checked_in_at')
      .first();
    if (linked) {
      return mapCheckoutRow(linked);
    }
  }

  // 2. Pre-S23 backfill link: deterministic md5('stock_units:' || unit_id)::uuid.
  const backfilledId = backfilledLoanerCheckoutId(unitId);
  const backfilled = await table(conn, tenant, 'checkouts')
    .where({ checkout_id: backfilledId, state: 'open' })
    .whereNull('checked_in_at')
    .first();
  if (backfilled) {
    return mapCheckoutRow(backfilled);
  }

  // 3. Asset-backed fallback.
  if (assetId) {
    const assetCheckout = await table(conn, tenant, 'checkouts')
      .where({ item_kind: 'asset', item_id: assetId, state: 'open' })
      .whereNull('checked_in_at')
      .orderBy('checked_out_at', 'desc')
      .first();
    if (assetCheckout) {
      return mapCheckoutRow(assetCheckout);
    }
  }

  return null;
}

/**
 * Records an already-closed historical asset checkout stay in the `checkouts`
 * ledger (plan 2026-11-09-asset-checkout-parity, F083 / FR-J J5).
 *
 * Keeps the checkout engine as the single writer of `checkouts` while leaving
 * the asset's current holder columns (`holder_kind`, `holder_id`, `contact_name_id`,
 * `location_id`, `status`), any existing open checkout, and live checkout/assignment
 * event streams completely untouched.
 */
export async function recordHistoricalCheckout(
  conn: Knex | Knex.Transaction,
  tenant: string,
  item: CheckoutItemRef,
  holder: CheckoutHolderRef,
  options: RecordHistoricalCheckoutOptions,
): Promise<RecordHistoricalCheckoutResult> {
  if (!item || item.kind !== 'asset') {
    throw new AssetCheckoutError(
      'unsupported_item_kind',
      `Historical checkout item kind "${String(item?.kind ?? '')}" is not supported; only "asset" is supported`,
    );
  }

  const itemId = typeof item.id === 'string' ? item.id.trim() : '';
  if (!itemId) {
    throw new AssetCheckoutError('asset_not_found', 'Asset ID is required');
  }

  const quantity = options?.quantity === undefined ? 1 : parsePositiveIntegerQuantity(options.quantity, 'Checkout quantity');
  if (quantity !== 1) {
    throw new AssetCheckoutError('invalid_quantity', 'Asset checkouts must have quantity 1');
  }

  if (!holder || !CHECKOUT_HOLDER_KINDS.includes(holder.kind)) {
    throw new AssetCheckoutError(
      'invalid_holder_kind',
      `Invalid holder kind "${String(holder?.kind ?? '')}"`,
    );
  }

  const holderId = typeof holder.id === 'string' ? holder.id.trim() : '';
  if (!holderId) {
    throw new AssetCheckoutError('holder_not_found', 'Holder ID is required');
  }

  const source: CheckoutSource = options?.source ?? 'import';
  if (!CHECKOUT_SOURCES.includes(source)) {
    throw new AssetCheckoutError('invalid_source', `Invalid checkout source "${String(source)}"`);
  }

  const checkedOutAt = normalizeHistoricalTimestamp(options?.checkedOutAt, 'checkedOutAt');
  const checkedInAt = normalizeHistoricalTimestamp(options?.checkedInAt, 'checkedInAt');
  if (Date.parse(checkedInAt) < Date.parse(checkedOutAt)) {
    throw new AssetCheckoutError(
      'invalid_timestamp',
      'Historical checkout checkedInAt must be on or after checkedOutAt',
    );
  }

  const expectedCheckinAt =
    options?.expectedCheckinAt != null
      ? normalizeHistoricalTimestamp(options.expectedCheckinAt, 'expectedCheckinAt')
      : null;

  const actorUserId = options?.actorUserId ?? null;
  const checkoutNote = options?.checkoutNote ?? null;
  const checkinNote = options?.checkinNote ?? null;

  return withTransaction(conn, async (trx) => {
    const asset = await table(trx, tenant, 'assets')
      .where({ asset_id: itemId })
      .first<Pick<AssetLockRow, 'asset_id' | 'client_id' | 'ownership'>>(
        'asset_id',
        'client_id',
        'ownership',
      );

    if (!asset) {
      throw new AssetCheckoutError('asset_not_found', `Asset "${itemId}" not found`);
    }

    const resolvedHolder = await validateAndResolveHolder(
      trx,
      tenant,
      {
        ownership: asset.ownership,
        clientId: asset.client_id,
        itemKind: 'asset',
        itemId: asset.asset_id,
      },
      {
        kind: holder.kind,
        id: holderId,
      },
      { historical: true },
    );

    const [insertedRow] = await table(trx, tenant, 'checkouts')
      .insert({
        tenant,
        item_kind: 'asset',
        item_id: asset.asset_id,
        quantity: 1,
        holder_kind: resolvedHolder.kind,
        holder_id: resolvedHolder.id,
        client_id: asset.client_id,
        checked_out_at: checkedOutAt,
        checked_out_by: actorUserId,
        expected_checkin_at: expectedCheckinAt,
        checked_in_at: checkedInAt,
        checked_in_by: actorUserId,
        checkout_note: checkoutNote,
        checkin_note: checkinNote,
        source,
        state: 'closed',
        acceptance_state: 'not_required',
      })
      .returning('*');

    return {
      checkout: mapCheckoutRow(insertedRow),
    };
  });
}

/**
 * Returns the asset's current open checkout from the ledger, or `null` when none exists.
 */
export async function getOpenAssetCheckout(
  conn: Knex | Knex.Transaction,
  tenant: string,
  assetId: string,
): Promise<Checkout | null> {
  const id = typeof assetId === 'string' ? assetId.trim() : '';
  if (!id) return null;

  const row = await table(conn, tenant, 'checkouts')
    .where({ item_kind: 'asset', item_id: id })
    .whereNull('checked_in_at')
    .whereNot({ state: 'requested' })
    .orderBy('checked_out_at', 'desc')
    .first();

  return row ? mapCheckoutRow(row) : null;
}
