import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type {
  Checkout,
  CheckoutAcceptanceState,
  CheckoutHolderKind,
  CheckoutItemKind,
  CheckoutSource,
  CheckoutState,
} from '@alga-psa/types';

/**
 * Single transactional checkout engine for assets (plan 2026-11-09-asset-checkout-parity,
 * FR-A A2 / A3 / A6 / A9).
 *
 * Every asset checkout and check-in flows through `checkOut` and `checkIn` so the
 * `checkouts` ledger, `assets` denormalised holder/location/status columns, and
 * `asset_history` stay consistent inside one transaction.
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
  | 'holder_not_found'
  | 'already_checked_out'
  | 'checkout_not_found'
  | 'checkout_not_open'
  | 'invalid_status'
  | 'invalid_location'
  | 'invalid_source';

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
}

export interface CheckOutResult {
  checkout: Checkout;
  previousCheckout: Checkout | null;
}

export type CheckoutRef = string | { checkout_id: string } | { checkoutId: string };

export interface CheckInOptions {
  actorUserId?: string | null;
  note?: string | null;
  status?: string;
  locationId?: string | null;
  checkedInAt?: string | Date;
}

export interface CheckInResult {
  checkout: Checkout;
  status: string;
  previousStatus: string;
  locationId: string | null;
  previousLocationId: string | null;
}

type AssetLockRow = {
  asset_id: string;
  client_id: string;
  status: string;
  location_id: string | null;
  holder_kind: CheckoutHolderKind | null;
  holder_id: string | null;
  contact_name_id: string | null;
};

interface ResolvedHolder {
  kind: CheckoutHolderKind;
  id: string;
  displayName: string | null;
  clientId?: string | null;
}

function table(conn: Knex | Knex.Transaction, tenant: string, name: string): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table(name) as Knex.QueryBuilder<any, any>;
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
 * Validates that the holder exists in `tenant` and resolves its display metadata.
 *
 * Dedicated seam for S3's ownership, active-state, shared-mailbox, and asset-cycle
 * validation rules (FR-A A4).
 */
async function validateAndResolveHolder(
  trx: Knex | Knex.Transaction,
  tenant: string,
  _asset: AssetLockRow,
  holder: CheckoutHolderRef,
): Promise<ResolvedHolder> {
  switch (holder.kind) {
    case 'contact': {
      const row = await table(trx, tenant, 'contacts')
        .where({ contact_name_id: holder.id })
        .first<{ contact_name_id: string; full_name?: string | null }>('contact_name_id', 'full_name');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Contact holder "${holder.id}" not found`);
      }
      return {
        kind: 'contact',
        id: row.contact_name_id,
        displayName: typeof row.full_name === 'string' && row.full_name.trim() ? row.full_name.trim() : null,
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
        }>('user_id', 'first_name', 'last_name', 'username');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `User holder "${holder.id}" not found`);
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
        .first<{ location_id: string; location_name?: string | null; client_id: string }>(
          'location_id',
          'location_name',
          'client_id',
        );
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Location holder "${holder.id}" not found`);
      }
      return {
        kind: 'location',
        id: row.location_id,
        displayName: typeof row.location_name === 'string' && row.location_name.trim() ? row.location_name.trim() : null,
        clientId: row.client_id,
      };
    }
    case 'asset': {
      const row = await table(trx, tenant, 'assets')
        .where({ asset_id: holder.id })
        .first<{ asset_id: string; name?: string | null; asset_tag?: string | null }>(
          'asset_id',
          'name',
          'asset_tag',
        );
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Asset holder "${holder.id}" not found`);
      }
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null;
      const tag = typeof row.asset_tag === 'string' && row.asset_tag.trim() ? row.asset_tag.trim() : null;
      return {
        kind: 'asset',
        id: row.asset_id,
        displayName: name ?? tag,
      };
    }
    case 'client': {
      const row = await table(trx, tenant, 'clients')
        .where({ client_id: holder.id })
        .first<{ client_id: string; client_name?: string | null }>('client_id', 'client_name');
      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Client holder "${holder.id}" not found`);
      }
      return {
        kind: 'client',
        id: row.client_id,
        displayName: typeof row.client_name === 'string' && row.client_name.trim() ? row.client_name.trim() : null,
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

/**
 * Checks an asset out to a holder (`contact`, `user`, `location`, `asset`, or `client`).
 *
 * Runs inside a single transaction (reusing `conn` if it is already a `Knex.Transaction`):
 * locks the asset row, validates the holder, enforces at-most-one open checkout (or closes
 * the prior open checkout atomically when `options.transfer === true`), writes the ledger
 * row, updates `assets` holder/contact/location columns, and records `asset_history`.
 */
export async function checkOut(
  conn: Knex | Knex.Transaction,
  tenant: string,
  item: CheckoutItemRef,
  holder: CheckoutHolderRef,
  options?: CheckOutOptions,
): Promise<CheckOutResult> {
  if (!item || item.kind !== 'asset') {
    throw new AssetCheckoutError(
      'unsupported_item_kind',
      `Checkout item kind "${String(item?.kind ?? '')}" is not supported; only "asset" is supported`,
    );
  }

  const itemId = typeof item.id === 'string' ? item.id.trim() : '';
  if (!itemId) {
    throw new AssetCheckoutError('asset_not_found', 'Asset ID is required');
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

  const source: CheckoutSource = options?.source ?? 'manual';
  if (!CHECKOUT_SOURCES.includes(source)) {
    throw new AssetCheckoutError('invalid_source', `Invalid checkout source "${String(source)}"`);
  }

  const now = options?.checkedOutAt !== undefined
    ? normalizeTimestamp(options.checkedOutAt, 'checkedOutAt')
    : new Date().toISOString();

  const expectedCheckinAt = options?.expectedCheckinAt != null
    ? normalizeTimestamp(options.expectedCheckinAt, 'expectedCheckinAt')
    : null;

  const actorUserId = options?.actorUserId ?? null;
  const note = options?.note ?? null;
  const transferNote = options?.transferNote ?? null;

  return withTransaction(conn, async (trx) => {
    const asset = await table(trx, tenant, 'assets')
      .where({ asset_id: itemId })
      .forUpdate()
      .first<AssetLockRow>(
        'asset_id',
        'client_id',
        'status',
        'location_id',
        'holder_kind',
        'holder_id',
        'contact_name_id',
      );

    if (!asset) {
      throw new AssetCheckoutError('asset_not_found', `Asset "${itemId}" not found`);
    }

    const resolvedHolder = await validateAndResolveHolder(trx, tenant, asset, {
      kind: holder.kind,
      id: holderId,
    });

    const existingOpen = await table(trx, tenant, 'checkouts')
      .where({ item_kind: 'asset', item_id: asset.asset_id })
      .whereNull('checked_in_at')
      .whereNot({ state: 'requested' })
      .forUpdate()
      .first();

    let previousCheckout: Checkout | null = null;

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

      const previousHolderName = await resolveHolderDisplayName(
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

    const assetPatch: Record<string, unknown> = {
      holder_kind: resolvedHolder.kind,
      holder_id: resolvedHolder.id,
      // S3 replaces this with effective-contact chain resolution across asset holders.
      contact_name_id: resolvedHolder.kind === 'contact' ? resolvedHolder.id : null,
      updated_at: now,
    };

    if (shouldUpdateLocation) {
      assetPatch.location_id = resolvedHolder.id;
    }

    await table(trx, tenant, 'assets')
      .where({ asset_id: asset.asset_id })
      .update(assetPatch);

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

    return { checkout, previousCheckout };
  });
}

/**
 * Checks an open asset checkout back in.
 *
 * Runs inside a single transaction (reusing `conn` if it is already a `Knex.Transaction`):
 * locks the asset row before the checkout row (matching `checkOut` lock ordering), closes
 * the ledger row, clears holder columns, applies the chosen or default deployable status,
 * optionally updates `assets.location_id`, and writes a `checked_in` `asset_history` row.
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

  const now = options?.checkedInAt !== undefined
    ? normalizeTimestamp(options.checkedInAt, 'checkedInAt')
    : new Date().toISOString();

  const actorUserId = options?.actorUserId ?? null;
  const note = options?.note ?? null;

  return withTransaction(conn, async (trx) => {
    const initialRow = await table(trx, tenant, 'checkouts')
      .where({ checkout_id: checkoutId })
      .first();

    if (!initialRow) {
      throw new AssetCheckoutError('checkout_not_found', `Checkout "${checkoutId}" not found`);
    }

    if (initialRow.item_kind !== 'asset') {
      throw new AssetCheckoutError(
        'unsupported_item_kind',
        `Checkout item kind "${String(initialRow.item_kind)}" is not supported; only "asset" is supported`,
      );
    }

    // Lock the asset row before locking the checkout row so lock acquisition order matches
    // `checkOut` (assets -> checkouts) and cannot deadlock under concurrency.
    const asset = await table(trx, tenant, 'assets')
      .where({ asset_id: initialRow.item_id })
      .forUpdate()
      .first<AssetLockRow>(
        'asset_id',
        'client_id',
        'status',
        'location_id',
        'holder_kind',
        'holder_id',
        'contact_name_id',
      );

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

    return {
      checkout: closedCheckout,
      status: targetStatus,
      previousStatus: asset.status,
      locationId: nextLocationId,
      previousLocationId,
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
