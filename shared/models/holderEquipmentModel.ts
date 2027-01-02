import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type {
  CheckoutAcceptanceState,
  EquipmentHolderKind,
  HolderEquipmentMetadata,
  HolderEquipmentResult,
  HolderHeldAccessory,
  HolderHeldAsset,
  HolderHeldComponent,
  HolderHeldLicenseSeat,
} from '@alga-psa/types';
import { AssetCheckoutError } from './assetCheckoutModel';
import { isCheckoutOverdue } from './checkoutOverdue';
import { resolveCheckoutTimezone } from './checkoutTimezone';

/** Holder kinds the MSP equipment sheet and `getHolderEquipment` accept. Unchanged by S39. */
export const EQUIPMENT_HOLDER_KINDS: readonly EquipmentHolderKind[] = ['contact', 'user', 'location'];

export function isEquipmentHolderKind(value: unknown): value is EquipmentHolderKind {
  return value === 'contact' || value === 'user' || value === 'location';
}

/**
 * Kinds `loadHolderEquipment` can load: the MSP kinds plus `client` (S39, portal My equipment).
 * `client` is deliberately not in `isEquipmentHolderKind`, so MSP callers keep rejecting it.
 */
function isLoadableHolderKind(value: unknown): value is EquipmentHolderKind {
  return isEquipmentHolderKind(value) || value === 'client';
}

export interface HolderAssetCandidate {
  asset_id: string;
  client_id: string;
}

export interface LoadHolderEquipmentOptions {
  /**
   * Filters candidate assets through record-level read authorization BEFORE
   * child-asset traversal, asset-held license seat lookups, or installed
   * component lookups run, so unreadable assets and anything attached to them
   * are never traversed or leaked.
   */
  filterReadableAssets?: <T extends HolderAssetCandidate>(assets: readonly T[]) => Promise<T[]>;
  /** Reference clock for `is_overdue` and `generated_at` (defaults to `new Date()`). */
  now?: Date;
  /** Tenant timezone for `is_overdue` (defaults to the tenant's configured timezone, else UTC). */
  timezone?: string;
}

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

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

function formatUserDisplayName(row: {
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  email?: string | null;
}): string {
  const fullName = [row.first_name, row.last_name]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ');
  if (fullName) return fullName;
  return trimOrNull(row.username) ?? trimOrNull(row.email) ?? 'Unnamed user';
}

function formatLocationAddress(row: {
  address_line1?: string | null;
  address_line2?: string | null;
  address_line3?: string | null;
  city?: string | null;
  state_province?: string | null;
  postal_code?: string | null;
  country_name?: string | null;
  country_code?: string | null;
}): string | null {
  const cleanPart = (value: unknown): string | null => {
    const trimmed = trimOrNull(value);
    if (!trimmed) return null;
    if (trimmed.toLowerCase() === 'unknown') return null;
    return trimmed;
  };

  const parts: string[] = [];
  const streetLines = [cleanPart(row.address_line1), cleanPart(row.address_line2), cleanPart(row.address_line3)]
    .filter((v): v is string => Boolean(v));
  if (streetLines.length > 0) {
    parts.push(streetLines.join(', '));
  }

  const city = cleanPart(row.city);
  if (city) {
    parts.push(city);
  }

  const statePostal = [cleanPart(row.state_province), cleanPart(row.postal_code)]
    .filter((v): v is string => Boolean(v))
    .join(' ');
  if (statePostal) {
    parts.push(statePostal);
  }

  const countryCode = trimOrNull(row.country_code)?.toUpperCase() ?? null;
  const countryName = cleanPart(row.country_name);
  if (countryName && countryCode !== 'XX') {
    parts.push(countryName);
  } else if (countryCode && countryCode !== 'XX') {
    parts.push(countryCode);
  }

  return parts.length > 0 ? parts.join(', ') : null;
}

// Every row these queries read is an open, un-checked-in checkout (state = 'open', checked_in_at IS NULL).
function isOpenCheckoutOverdue(expectedCheckinAt: string | null, nowMs: number, timezone: string): boolean {
  return isCheckoutOverdue({ state: 'open', checked_in_at: null, expected_checkin_at: expectedCheckinAt }, nowMs, timezone);
}

async function resolveHolderMetadata(
  trx: Knex | Knex.Transaction,
  tenant: string,
  holderKind: EquipmentHolderKind,
  holderId: string,
  generatedAt: string,
): Promise<HolderEquipmentMetadata> {
  const db = tenantDb(trx, tenant);

  switch (holderKind) {
    case 'contact': {
      const query = db
        .table('contacts as c')
        .where({ 'c.contact_name_id': holderId })
        .select(
          'c.contact_name_id',
          'c.full_name',
          'c.email',
          'c.client_id',
          'cl.client_name',
        );
      db.tenantJoin(query, 'clients as cl', 'cl.client_id', 'c.client_id', { type: 'left' });

      const row = await query.first<{
        contact_name_id: string;
        full_name?: string | null;
        email?: string | null;
        client_id?: string | null;
        client_name?: string | null;
      }>();

      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Contact holder "${holderId}" not found`);
      }

      return {
        holder_kind: 'contact',
        holder_id: row.contact_name_id,
        holder_name: trimOrNull(row.full_name) ?? trimOrNull(row.email) ?? 'Unnamed contact',
        client_id: row.client_id ?? null,
        client_name: trimOrNull(row.client_name),
        email: trimOrNull(row.email),
        location_address: null,
        generated_at: generatedAt,
      };
    }

    case 'user': {
      const row = await db
        .table('users')
        .where({ user_id: holderId })
        .first<{
          user_id: string;
          first_name?: string | null;
          last_name?: string | null;
          username?: string | null;
          email?: string | null;
          user_type?: string | null;
        }>('user_id', 'first_name', 'last_name', 'username', 'email', 'user_type');

      if (!row || row.user_type === 'client') {
        throw new AssetCheckoutError('holder_not_found', `User holder "${holderId}" not found`);
      }

      return {
        holder_kind: 'user',
        holder_id: row.user_id,
        holder_name: formatUserDisplayName(row),
        client_id: null,
        client_name: null,
        email: trimOrNull(row.email),
        location_address: null,
        generated_at: generatedAt,
      };
    }

    case 'client': {
      const row = await db
        .table('clients')
        .where({ client_id: holderId })
        .first<{ client_id: string; client_name?: string | null }>('client_id', 'client_name');

      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Client holder "${holderId}" not found`);
      }

      return {
        holder_kind: 'client',
        holder_id: row.client_id,
        holder_name: trimOrNull(row.client_name) ?? 'Unnamed client',
        client_id: row.client_id,
        client_name: trimOrNull(row.client_name),
        email: null,
        location_address: null,
        generated_at: generatedAt,
      };
    }

    case 'location': {
      const query = db
        .table('client_locations as l')
        .where({ 'l.location_id': holderId })
        .select(
          'l.location_id',
          'l.location_name',
          'l.client_id',
          'l.email',
          'l.address_line1',
          'l.address_line2',
          'l.address_line3',
          'l.city',
          'l.state_province',
          'l.postal_code',
          'l.country_code',
          'l.country_name',
          'cl.client_name',
        );
      db.tenantJoin(query, 'clients as cl', 'cl.client_id', 'l.client_id', { type: 'left' });

      const row = await query.first<{
        location_id: string;
        location_name?: string | null;
        client_id: string;
        email?: string | null;
        address_line1?: string | null;
        address_line2?: string | null;
        address_line3?: string | null;
        city?: string | null;
        state_province?: string | null;
        postal_code?: string | null;
        country_code?: string | null;
        country_name?: string | null;
        client_name?: string | null;
      }>();

      if (!row) {
        throw new AssetCheckoutError('holder_not_found', `Location holder "${holderId}" not found`);
      }

      const formattedAddress = formatLocationAddress(row);
      return {
        holder_kind: 'location',
        holder_id: row.location_id,
        holder_name: trimOrNull(row.location_name) ?? formattedAddress ?? 'Unnamed location',
        client_id: row.client_id,
        client_name: trimOrNull(row.client_name),
        email: trimOrNull(row.email),
        location_address: formattedAddress,
        generated_at: generatedAt,
      };
    }
  }
}

type AssetCheckoutJoinRow = {
  checkout_id: string;
  item_id: string;
  holder_kind: string;
  holder_id: string;
  checked_out_at: unknown;
  expected_checkin_at: unknown;
  acceptance_state: string | null;
  checkout_note: string | null;
  asset_id: string;
  asset_name: string | null;
  asset_tag: string | null;
  asset_type: string | null;
  serial_number: string | null;
  asset_status: string | null;
  client_id: string;
  client_name: string | null;
};

type LoadedHolderAsset = HolderHeldAsset & { checked_out_at: string; acceptance_state: CheckoutAcceptanceState };

/**
 * Loads all open equipment currently held by a contact, MSP user, or client location
 * directly from the `checkouts` ledger (F060 / F061):
 * 1. Directly held assets + transitively held child assets (cycle-guarded BFS),
 * 2. License seats held directly by the holder or by any authorized held asset,
 * 3. Accessories (open direct product checkouts, excluding component role),
 * 4. Components installed into any authorized held asset (`item_kind='product'`, `holder_kind='asset'`, `asset_role='component'`).
 *
 * Only open checkouts (`state = 'open' AND checked_in_at IS NULL`) are included.
 * Every display field is resolved to a human-readable name (never a raw UUID).
 */
export async function loadHolderEquipment(
  trx: Knex | Knex.Transaction,
  tenant: string,
  holderKind: EquipmentHolderKind,
  holderId: string,
  options?: LoadHolderEquipmentOptions,
): Promise<Omit<HolderEquipmentResult, 'assets'> & { assets: LoadedHolderAsset[] }> {
  if (!isLoadableHolderKind(holderKind)) {
    throw new AssetCheckoutError('invalid_holder_kind', `Unsupported equipment holder kind "${String(holderKind)}"`);
  }

  const normalizedHolderId = typeof holderId === 'string' ? holderId.trim() : '';
  if (!normalizedHolderId) {
    throw new AssetCheckoutError('holder_not_found', 'Holder ID is required');
  }

  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const generatedAt = now.toISOString();
  const filterAssets = options?.filterReadableAssets;
  const db = tenantDb(trx, tenant);
  const timezone = options?.timezone ?? await resolveCheckoutTimezone(trx, tenant);

  const holder = await resolveHolderMetadata(trx, tenant, holderKind, normalizedHolderId, generatedAt);

  // --- 1. Held assets (direct + transitive asset-holder chains, authorized per hop) ---
  const fetchOpenAssetCheckouts = async (
    queryHolderKind: 'contact' | 'user' | 'location' | 'client' | 'asset',
    queryHolderIds: string[],
  ): Promise<AssetCheckoutJoinRow[]> => {
    if (queryHolderIds.length === 0) return [];
    const query = db
      .table('checkouts as ch')
      .where({
        'ch.item_kind': 'asset',
        'ch.holder_kind': queryHolderKind,
        'ch.state': 'open',
      })
      .whereNull('ch.checked_in_at')
      .whereIn('ch.holder_id', queryHolderIds)
      .orderBy('ch.checked_out_at', 'desc')
      .orderBy('ch.checkout_id', 'desc')
      .select(
        'ch.checkout_id',
        'ch.item_id',
        'ch.holder_kind',
        'ch.holder_id',
        'ch.checked_out_at',
        'ch.expected_checkin_at',
        'ch.acceptance_state',
        'ch.checkout_note',
        'a.asset_id',
        'a.name as asset_name',
        'a.asset_tag',
        'a.asset_type',
        'a.serial_number',
        'a.status as asset_status',
        'a.client_id',
        'cl.client_name',
      );
    db.tenantJoin(query, 'assets as a', 'a.asset_id', 'ch.item_id');
    db.tenantJoin(query, 'clients as cl', 'cl.client_id', 'a.client_id', { type: 'left' });
    return (await query) as AssetCheckoutJoinRow[];
  };

  const visitedAssetIds = new Set<string>();
  const assetDisplayMap = new Map<string, { name: string; tag: string | null }>();
  const heldAssets: LoadedHolderAsset[] = [];

  const appendAuthorizedAssetRows = async (
    rows: AssetCheckoutJoinRow[],
    isTransitive: boolean,
  ): Promise<string[]> => {
    const unseen = rows.filter((row) => row.asset_id && !visitedAssetIds.has(row.asset_id));
    if (unseen.length === 0) return [];

    // Filter candidate assets through record-level authorization BEFORE adding
    // them to the BFS frontier so unauthorized assets and their descendants are never leaked.
    const authorized = filterAssets ? await filterAssets(unseen) : unseen;
    const nextFrontier: string[] = [];

    for (const row of authorized) {
      if (visitedAssetIds.has(row.asset_id)) continue;
      visitedAssetIds.add(row.asset_id);

      const displayName = trimOrNull(row.asset_name) ?? trimOrNull(row.asset_tag) ?? 'Unnamed asset';
      const assetTag = trimOrNull(row.asset_tag);
      assetDisplayMap.set(row.asset_id, { name: displayName, tag: assetTag });
      nextFrontier.push(row.asset_id);

      const expectedCheckinAt = toIsoOrNull(row.expected_checkin_at);
      const parentInfo = isTransitive ? assetDisplayMap.get(row.holder_id) : undefined;

      heldAssets.push({
        checkout_id: String(row.checkout_id),
        asset_id: row.asset_id,
        asset_name: displayName,
        asset_tag: assetTag,
        asset_type: trimOrNull(row.asset_type),
        serial_number: trimOrNull(row.serial_number),
        asset_status: trimOrNull(row.asset_status),
        client_id: row.client_id,
        client_name: trimOrNull(row.client_name),
        checked_out_at: toIsoRequired(row.checked_out_at),
        expected_checkin_at: expectedCheckinAt,
        acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
        is_overdue: isOpenCheckoutOverdue(expectedCheckinAt, nowMs, timezone),
        checkout_note: trimOrNull(row.checkout_note),
        held_via_asset_id: isTransitive ? row.holder_id : null,
        held_via_asset_name: isTransitive ? (parentInfo?.name ?? null) : null,
        // S37: direct holder for the shared holder chip. Asset holders must belong to the item's client (A4).
        holder_kind: isTransitive ? 'asset' : holderKind,
        holder_id: isTransitive ? row.holder_id : normalizedHolderId,
        holder_name: isTransitive ? (parentInfo?.name ?? null) : holder.holder_name,
        holder_client_id: isTransitive ? row.client_id : holder.client_id,
      });
    }

    return nextFrontier;
  };

  const directAssetRows = await fetchOpenAssetCheckouts(holderKind, [normalizedHolderId]);
  let frontier = await appendAuthorizedAssetRows(directAssetRows, false);

  while (frontier.length > 0) {
    const childAssetRows = await fetchOpenAssetCheckouts('asset', frontier);
    frontier = await appendAuthorizedAssetRows(childAssetRows, true);
  }

  heldAssets.sort((a, b) => {
    const directDiff = Number(Boolean(a.held_via_asset_id)) - Number(Boolean(b.held_via_asset_id));
    if (directDiff !== 0) return directDiff;
    const nameDiff = a.asset_name.localeCompare(b.asset_name);
    if (nameDiff !== 0) return nameDiff;
    return a.checkout_id.localeCompare(b.checkout_id);
  });

  const authorizedHeldAssetIds = Array.from(visitedAssetIds);

  // --- 2. License seats (directly held + held by any authorized held asset) ---
  type LicenseSeatJoinRow = {
    checkout_id: string;
    item_id: string;
    holder_kind: string;
    holder_id: string;
    checked_out_at: unknown;
    expected_checkin_at: unknown;
    acceptance_state: string | null;
    checkout_note: string | null;
    license_id: string;
    license_name: string | null;
    manufacturer: string | null;
    expiration_date: unknown;
    seats: number | string | null;
    license_client_id: string | null;
  };

  const licenseQuery = db
    .table('checkouts as ch')
    .where({
      'ch.item_kind': 'license',
      'ch.state': 'open',
    })
    .whereNull('ch.checked_in_at')
    .andWhere((builder) => {
      builder.where((direct) => {
        direct.where('ch.holder_kind', holderKind).andWhere('ch.holder_id', normalizedHolderId);
      });
      if (authorizedHeldAssetIds.length > 0) {
        builder.orWhere((viaAsset) => {
          viaAsset.where('ch.holder_kind', 'asset').whereIn('ch.holder_id', authorizedHeldAssetIds);
        });
      }
    })
    .select(
      'ch.checkout_id',
      'ch.item_id',
      'ch.holder_kind',
      'ch.holder_id',
      'ch.checked_out_at',
      'ch.expected_checkin_at',
      'ch.acceptance_state',
      'ch.checkout_note',
      'sl.license_id',
      'sl.name as license_name',
      'sl.manufacturer',
      'sl.expiration_date',
      'sl.seats',
      'sl.client_id as license_client_id',
    );
  db.tenantJoin(licenseQuery, 'software_licenses as sl', 'sl.license_id', 'ch.item_id');

  const licenseRows = (await licenseQuery) as LicenseSeatJoinRow[];
  const licenseSeats: HolderHeldLicenseSeat[] = licenseRows
    .map((row) => {
      const expectedCheckinAt = toIsoOrNull(row.expected_checkin_at);
      const isViaAsset = row.holder_kind === 'asset';
      const parentAsset = isViaAsset ? assetDisplayMap.get(row.holder_id) : undefined;
      return {
        checkout_id: String(row.checkout_id),
        license_id: row.license_id,
        license_name: trimOrNull(row.license_name) ?? 'Unnamed license',
        manufacturer: trimOrNull(row.manufacturer),
        expiration_date: toIsoOrNull(row.expiration_date),
        seats: Number(row.seats ?? 1),
        client_id: row.license_client_id ?? null,
        checked_out_at: toIsoRequired(row.checked_out_at),
        expected_checkin_at: expectedCheckinAt,
        acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
        is_overdue: isOpenCheckoutOverdue(expectedCheckinAt, nowMs, timezone),
        checkout_note: trimOrNull(row.checkout_note),
        held_via_asset_id: isViaAsset ? row.holder_id : null,
        held_via_asset_name: isViaAsset ? (parentAsset?.name ?? null) : null,
      };
    })
    .sort((a, b) => {
      const directDiff = Number(Boolean(a.held_via_asset_id)) - Number(Boolean(b.held_via_asset_id));
      if (directDiff !== 0) return directDiff;
      const nameDiff = a.license_name.localeCompare(b.license_name);
      if (nameDiff !== 0) return nameDiff;
      return a.checkout_id.localeCompare(b.checkout_id);
    });

  // --- 3. Accessories (open direct product checkouts; exclude component role) ---
  type ProductCheckoutJoinRow = {
    checkout_id: string;
    item_id: string;
    quantity: number | string | null;
    holder_id: string;
    origin_stock_location_id: string | null;
    origin_stock_location_name: string | null;
    checked_out_at: unknown;
    expected_checkin_at: unknown;
    acceptance_state: string | null;
    checkout_note: string | null;
    service_name: string | null;
    asset_role: string | null;
  };

  const accessoryQuery = db
    .table('checkouts as ch')
    .where({
      'ch.item_kind': 'product',
      'ch.holder_kind': holderKind,
      'ch.holder_id': normalizedHolderId,
      'ch.state': 'open',
    })
    .whereNull('ch.checked_in_at')
    .andWhere((builder) => {
      builder.whereNull('pis.asset_role').orWhereNot('pis.asset_role', 'component');
    })
    .select(
      'ch.checkout_id',
      'ch.item_id',
      'ch.quantity',
      'ch.holder_id',
      'ch.origin_stock_location_id',
      'loc.name as origin_stock_location_name',
      'ch.checked_out_at',
      'ch.expected_checkin_at',
      'ch.acceptance_state',
      'ch.checkout_note',
      'sc.service_name',
      'pis.asset_role',
    );
  db.tenantJoin(accessoryQuery, 'service_catalog as sc', 'sc.service_id', 'ch.item_id');
  db.tenantJoin(accessoryQuery, 'product_inventory_settings as pis', 'pis.service_id', 'ch.item_id', { type: 'left' });
  db.tenantJoin(accessoryQuery, 'stock_locations as loc', 'loc.location_id', 'ch.origin_stock_location_id', { type: 'left' });

  const accessoryRows = (await accessoryQuery) as ProductCheckoutJoinRow[];
  const accessories: HolderHeldAccessory[] = accessoryRows
    .map((row) => {
      const expectedCheckinAt = toIsoOrNull(row.expected_checkin_at);
      return {
        checkout_id: String(row.checkout_id),
        service_id: row.item_id,
        product_name: trimOrNull(row.service_name) ?? 'Unnamed accessory',
        quantity: Number(row.quantity ?? 1),
        origin_stock_location_id: trimOrNull(row.origin_stock_location_id),
        origin_stock_location_name: trimOrNull(row.origin_stock_location_name),
        checked_out_at: toIsoRequired(row.checked_out_at),
        expected_checkin_at: expectedCheckinAt,
        acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
        is_overdue: isOpenCheckoutOverdue(expectedCheckinAt, nowMs, timezone),
        checkout_note: trimOrNull(row.checkout_note),
      };
    })
    .sort((a, b) => {
      const nameDiff = a.product_name.localeCompare(b.product_name);
      if (nameDiff !== 0) return nameDiff;
      return a.checkout_id.localeCompare(b.checkout_id);
    });

  // --- 4. Components (open product checkouts installed into authorized held assets) ---
  let components: HolderHeldComponent[] = [];
  if (authorizedHeldAssetIds.length > 0) {
    const componentQuery = db
      .table('checkouts as ch')
      .where({
        'ch.item_kind': 'product',
        'ch.holder_kind': 'asset',
        'ch.state': 'open',
        'pis.asset_role': 'component',
      })
      .whereNull('ch.checked_in_at')
      .whereIn('ch.holder_id', authorizedHeldAssetIds)
      .select(
        'ch.checkout_id',
        'ch.item_id',
        'ch.quantity',
        'ch.holder_id',
        'ch.origin_stock_location_id',
        'loc.name as origin_stock_location_name',
        'ch.checked_out_at',
        'ch.expected_checkin_at',
        'ch.acceptance_state',
        'ch.checkout_note',
        'sc.service_name',
        'pis.asset_role',
      );
    db.tenantJoin(componentQuery, 'service_catalog as sc', 'sc.service_id', 'ch.item_id');
    db.tenantJoin(componentQuery, 'product_inventory_settings as pis', 'pis.service_id', 'ch.item_id', { type: 'left' });
    db.tenantJoin(componentQuery, 'stock_locations as loc', 'loc.location_id', 'ch.origin_stock_location_id', { type: 'left' });

    const componentRows = (await componentQuery) as ProductCheckoutJoinRow[];
    components = componentRows
      .map((row) => {
        const parentAsset = assetDisplayMap.get(row.holder_id);
        return {
          checkout_id: String(row.checkout_id),
          service_id: row.item_id,
          product_name: trimOrNull(row.service_name) ?? 'Unnamed component',
          quantity: Number(row.quantity ?? 1),
          parent_asset_id: row.holder_id,
          parent_asset_name: parentAsset?.name ?? 'Unnamed asset',
          parent_asset_tag: parentAsset?.tag ?? null,
          origin_stock_location_id: trimOrNull(row.origin_stock_location_id),
          origin_stock_location_name: trimOrNull(row.origin_stock_location_name),
          checked_out_at: toIsoRequired(row.checked_out_at),
          checkout_note: trimOrNull(row.checkout_note),
        };
      })
      .sort((a, b) => {
        const assetDiff = a.parent_asset_name.localeCompare(b.parent_asset_name);
        if (assetDiff !== 0) return assetDiff;
        const nameDiff = a.product_name.localeCompare(b.product_name);
        if (nameDiff !== 0) return nameDiff;
        return a.checkout_id.localeCompare(b.checkout_id);
      });
  }

  return {
    holder,
    summary: {
      asset_count: heldAssets.length,
      license_seat_count: licenseSeats.length,
      accessory_line_count: accessories.length,
      accessory_quantity_total: accessories.reduce((sum, item) => sum + item.quantity, 0),
      component_line_count: components.length,
      component_quantity_total: components.reduce((sum, item) => sum + item.quantity, 0),
    },
    assets: heldAssets,
    license_seats: licenseSeats,
    accessories,
    components,
  };
}
