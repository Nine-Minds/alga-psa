import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  createAssetReadContext,
  isAssetReadAllowed,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import type {
  AssetHolderSummary,
  AssetOwnerSummary,
  AssetOwnership,
  AssetPhysicalLocation,
  CheckoutHolderKind,
} from '@alga-psa/types';
import { formatCustodyPlace } from './custodyDisplay';
import { formatClientLocation, type ClientLocationLike } from './formatClientLocation';

const VALID_HOLDER_KINDS = new Set<CheckoutHolderKind>([
  'contact',
  'user',
  'location',
  'asset',
  'client',
]);

export interface OpenCustodyLocationSnapshot {
  custody_id: string;
  state: 'in_office' | 'with_vendor';
  location_id: string | null;
  location_name: string | null;
  bin: string | null;
}

export interface AssetIdentityRowInput {
  asset_id: string;
  ownership?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  holder_kind?: string | null;
  holder_id?: string | null;
  contact_name_id?: string | null;
  contact_name?: string | null;
  location_id?: string | null;
  location?: string | null;
}

export interface AssetIdentityDerivedFields {
  owner?: AssetOwnerSummary | null;
  holder?: AssetHolderSummary | null;
  physical_location?: AssetPhysicalLocation | null;
}

export interface HydrateAssetIdentityOptions {
  /** Caller used to enforce read authorization when `holder_kind === 'asset'`. */
  authUser?: AssetAuthUser | null;
  /** Internal trusted read (no user context) that may resolve holding asset names. */
  trustedAssetHolderRead?: boolean;
  /** Fields closed to the caller; derived objects depending on them are neither queried nor returned. */
  closedFields?: readonly string[];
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

function normalizeClosedField(field: string): string {
  return field.replace(/^assets?\./, '').replace(/^asset\./, '');
}

function hasAnyClosedField(closedFields: readonly string[], targets: readonly string[]): boolean {
  if (closedFields.length === 0) return false;
  const normalized = new Set(closedFields.map(normalizeClosedField));
  return targets.some((target) => normalized.has(target));
}

function isCheckoutHolderKind(value: unknown): value is CheckoutHolderKind {
  return typeof value === 'string' && VALID_HOLDER_KINDS.has(value as CheckoutHolderKind);
}

/**
 * Pure owner derivation from `ownership`, `client_id`, `client_name`, and the
 * tenant's default MSP company (when `ownership === 'msp'`).
 */
export function deriveAssetOwner(input: {
  ownership?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  mspDefaultClient?: { client_id: string; client_name: string | null } | null;
}): AssetOwnerSummary | null {
  const kind: AssetOwnership = input.ownership === 'msp' ? 'msp' : 'client';
  if (kind === 'msp' && input.mspDefaultClient?.client_id) {
    return {
      kind: 'msp',
      client_id: input.mspDefaultClient.client_id,
      name: trimOrNull(input.mspDefaultClient.client_name),
    };
  }
  const clientId = trimOrNull(input.client_id);
  if (!clientId) return null;
  return {
    kind,
    client_id: clientId,
    name: trimOrNull(input.client_name),
  };
}

/**
 * Pure physical location derivation (FR-M M3):
 * 1. If an open custody episode exists (`closed_at IS NULL`), physical location
 *    tracks that episode — stock location + optional bin when `in_office`, or
 *    `with_vendor` (never falling back to `assets.location_id` while with a vendor).
 * 2. Otherwise, falls back to `assets.location_id` (resolved from `client_locations`,
 *    falling back to trimmed `assets.location` if the row is missing), then trimmed
 *    free-text `assets.location`, else `null`.
 */
export function deriveAssetPhysicalLocation(input: {
  openCustody?: OpenCustodyLocationSnapshot | null;
  location_id?: string | null;
  clientLocation?: (ClientLocationLike & { location_id?: string | null }) | null;
  location?: string | null;
}): AssetPhysicalLocation | null {
  const open = input.openCustody;
  if (open) {
    if (open.state === 'with_vendor') {
      return {
        source: 'custody',
        custody_id: open.custody_id,
        custody_state: 'with_vendor',
        stock_location_id: null,
        stock_location_name: null,
        bin: null,
        location_id: null,
        location_name: null,
        label: 'With vendor',
      };
    }

    const stockLocationName = trimOrNull(open.location_name);
    const bin = trimOrNull(open.bin);
    return {
      source: 'custody',
      custody_id: open.custody_id,
      custody_state: 'in_office',
      stock_location_id: trimOrNull(open.location_id),
      stock_location_name: stockLocationName,
      bin,
      location_id: null,
      location_name: null,
      label: formatCustodyPlace(stockLocationName, bin),
    };
  }

  const trimmedLocation = trimOrNull(input.location);
  const locationId = trimOrNull(input.location_id);
  if (locationId) {
    const formatted = input.clientLocation ? trimOrNull(formatClientLocation(input.clientLocation)) : null;
    const rawName = input.clientLocation ? trimOrNull(input.clientLocation.location_name) : null;
    const locationName = rawName ?? formatted ?? trimmedLocation;
    const label = formatted ?? rawName ?? trimmedLocation;
    return {
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: locationId,
      location_name: locationName,
      label,
    };
  }

  if (trimmedLocation) {
    return {
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: null,
      location_name: trimmedLocation,
      label: trimmedLocation,
    };
  }

  return null;
}

/**
 * Resolves the direct holder reference for an asset row, falling back to
 * `contact_name_id` only for legacy rows that lack `holder_kind`/`holder_id`.
 */
export function resolveAssetHolderRef(
  asset: Pick<AssetIdentityRowInput, 'holder_kind' | 'holder_id' | 'contact_name_id'>
): { kind: CheckoutHolderKind; id: string } | null {
  const holderId = trimOrNull(asset.holder_id);
  if (isCheckoutHolderKind(asset.holder_kind) && holderId) {
    return { kind: asset.holder_kind, id: holderId };
  }
  const legacyContactId = trimOrNull(asset.contact_name_id);
  if (!asset.holder_kind && legacyContactId) {
    return { kind: 'contact', id: legacyContactId };
  }
  return null;
}

/**
 * Tenant-scoped, batch-capable derivation of `owner`, `holder`, and
 * `physical_location` for one or more asset rows.
 *
 * Shared by `getAssetWithExtensions` (server actions) and `AssetService`
 * (`GET /api/v1/assets` and `GET /api/v1/assets/{id}`) to keep SQL batched
 * and avoid duplicated derivation logic.
 */
export async function hydrateAssetIdentityDetails(
  trx: Knex | Knex.Transaction,
  tenant: string,
  assets: readonly AssetIdentityRowInput[],
  options: HydrateAssetIdentityOptions = {}
): Promise<Map<string, AssetIdentityDerivedFields>> {
  const result = new Map<string, AssetIdentityDerivedFields>();
  if (assets.length === 0) return result;

  const closedFields = options.closedFields ?? [];
  const includeOwner = !hasAnyClosedField(closedFields, ['ownership', 'client_id', 'client_name', 'owner', 'client']);
  const includeHolder = !hasAnyClosedField(closedFields, [
    'holder_kind',
    'holder_id',
    'contact_name_id',
    'contact_name',
    'holder',
  ]);
  const includePhysicalLocation = !hasAnyClosedField(closedFields, [
    'location_id',
    'location',
    'physical_location',
    'asset_custody',
    'stock_locations',
  ]);

  const db = tenantDb(trx, tenant);
  const assetIds = Array.from(new Set(assets.map((asset) => asset.asset_id).filter(Boolean)));

  const needsMspDefaultClient = includeOwner && assets.some((asset) => asset.ownership === 'msp');
  const ownerClientIdsNeedingName = new Set<string>();
  const holderRefs = new Map<string, { kind: CheckoutHolderKind; id: string }>();

  const contactIds = new Set<string>();
  const userIds = new Set<string>();
  const holderLocationIds = new Set<string>();
  const assetHolderIds = new Set<string>();
  const clientHolderIds = new Set<string>();
  const assetLocationIds = new Set<string>();

  for (const asset of assets) {
    if (includeOwner) {
      const cid = trimOrNull(asset.client_id);
      if (cid && !trimOrNull(asset.client_name)) {
        ownerClientIdsNeedingName.add(cid);
      }
    }

    if (includeHolder) {
      const ref = resolveAssetHolderRef(asset);
      if (ref) {
        holderRefs.set(asset.asset_id, ref);
        if (ref.kind === 'contact') contactIds.add(ref.id);
        else if (ref.kind === 'user') userIds.add(ref.id);
        else if (ref.kind === 'location') holderLocationIds.add(ref.id);
        else if (ref.kind === 'asset') assetHolderIds.add(ref.id);
        else if (ref.kind === 'client') clientHolderIds.add(ref.id);
      }
    }

    if (includePhysicalLocation) {
      const locId = trimOrNull(asset.location_id);
      if (locId) assetLocationIds.add(locId);
    }
  }

  const allClientIds = new Set<string>([...ownerClientIdsNeedingName, ...clientHolderIds]);
  const allClientLocationIds = new Set<string>([...holderLocationIds, ...assetLocationIds]);

  type OpenCustodyRow = {
    asset_id: string;
    custody_id: string;
    state: 'in_office' | 'with_vendor';
    location_id: string | null;
    bin: string | null;
    location_name: string | null;
  };
  type MspDefaultRow = { client_id: string; client_name: string | null };
  type ContactRow = { contact_name_id: string; full_name?: string | null; client_id?: string | null };
  type UserRow = { user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null };
  type ClientLocationRow = ClientLocationLike & { location_id: string; client_id?: string | null };
  type AssetHolderRow = { asset_id: string; name?: string | null; asset_tag?: string | null; client_id?: string | null };
  type ClientRow = { client_id: string; client_name?: string | null };

  const openCustodyQuery = (): Promise<OpenCustodyRow[]> => {
    if (!includePhysicalLocation || assetIds.length === 0) return Promise.resolve([]);
    const query = db
      .table('asset_custody as c')
      .whereIn('c.asset_id', assetIds)
      .whereNull('c.closed_at')
      .select(
        'c.asset_id',
        'c.custody_id',
        'c.state',
        'c.location_id',
        'c.bin',
        'l.name as location_name'
      );
    db.tenantJoin(query, 'stock_locations as l', 'l.location_id', 'c.location_id', { type: 'left' });
    return query as Promise<OpenCustodyRow[]>;
  };

  const mspDefaultCompanyQuery = (): Promise<MspDefaultRow | undefined> => {
    if (!needsMspDefaultClient) return Promise.resolve(undefined);
    const query = db
      .table('tenant_companies as tc')
      .where({ 'tc.is_default': true })
      .whereNull('tc.deleted_at')
      .select('tc.client_id', 'c.client_name');
    db.tenantJoin(query, 'clients as c', 'c.client_id', 'tc.client_id', { type: 'left' });
    return query.first<MspDefaultRow>();
  };

  const [
    openCustodyRows,
    mspDefaultRow,
    contacts,
    users,
    clientLocations,
    holderAssets,
    clients,
  ] = await Promise.all([
    openCustodyQuery(),
    mspDefaultCompanyQuery(),
    contactIds.size > 0
      ? (db
          .table('contacts')
          .whereIn('contact_name_id', Array.from(contactIds))
          .select('contact_name_id', 'full_name', 'client_id') as Promise<ContactRow[]>)
      : Promise.resolve<ContactRow[]>([]),
    userIds.size > 0
      ? (db
          .table('users')
          .whereIn('user_id', Array.from(userIds))
          .select('user_id', 'first_name', 'last_name', 'username') as Promise<UserRow[]>)
      : Promise.resolve<UserRow[]>([]),
    allClientLocationIds.size > 0
      ? (db
          .table('client_locations')
          .whereIn('location_id', Array.from(allClientLocationIds))
          .select(
            'location_id',
            'client_id',
            'location_name',
            'address_line1',
            'address_line2',
            'city',
            'state_province',
            'postal_code',
            'country_name'
          ) as Promise<ClientLocationRow[]>)
      : Promise.resolve<ClientLocationRow[]>([]),
    assetHolderIds.size > 0
      ? (db
          .table('assets')
          .whereIn('asset_id', Array.from(assetHolderIds))
          .select('asset_id', 'name', 'asset_tag', 'client_id') as Promise<AssetHolderRow[]>)
      : Promise.resolve<AssetHolderRow[]>([]),
    allClientIds.size > 0
      ? (db
          .table('clients')
          .whereIn('client_id', Array.from(allClientIds))
          .select('client_id', 'client_name') as Promise<ClientRow[]>)
      : Promise.resolve<ClientRow[]>([]),
  ]);

  const openCustodyByAsset = new Map<string, OpenCustodyLocationSnapshot>();
  for (const row of openCustodyRows) {
    if (row.state !== 'in_office' && row.state !== 'with_vendor') continue;
    openCustodyByAsset.set(row.asset_id, {
      custody_id: row.custody_id,
      state: row.state,
      location_id: row.location_id ?? null,
      location_name: row.location_name ?? null,
      bin: row.bin ?? null,
    });
  }

  const mspDefaultClient = mspDefaultRow?.client_id
    ? { client_id: mspDefaultRow.client_id, client_name: mspDefaultRow.client_name ?? null }
    : null;

  const contactMap = new Map<string, { name: string | null; clientId: string | null }>(
    contacts.map((c) => [c.contact_name_id, { name: trimOrNull(c.full_name), clientId: c.client_id ?? null }])
  );
  const userMap = new Map<string, string | null>(
    users.map((u) => [u.user_id, formatUserDisplayName(u)])
  );
  const locationMap = new Map<string, ClientLocationRow>(
    clientLocations.map((l) => [l.location_id, l])
  );
  const clientMap = new Map<string, string | null>(
    clients.map((c) => [c.client_id, trimOrNull(c.client_name)])
  );

  // Enforce read authorization for holding assets so unreadable asset names are never leaked.
  const authorizedHolderAssets = new Map<string, { name: string | null; clientId: string | null }>();
  if (holderAssets.length > 0) {
    if (options.authUser) {
      const readContext = await createAssetReadContext(trx, tenant, options.authUser);
      for (const holderAsset of holderAssets) {
        const allowed = await isAssetReadAllowed(trx, tenant, readContext, {
          asset_id: holderAsset.asset_id,
          client_id: holderAsset.client_id ?? null,
        });
        if (allowed) {
          authorizedHolderAssets.set(holderAsset.asset_id, {
            name: trimOrNull(holderAsset.name) ?? trimOrNull(holderAsset.asset_tag),
            clientId: holderAsset.client_id ?? null,
          });
        }
      }
    } else if (options.trustedAssetHolderRead) {
      for (const holderAsset of holderAssets) {
        authorizedHolderAssets.set(holderAsset.asset_id, {
          name: trimOrNull(holderAsset.name) ?? trimOrNull(holderAsset.asset_tag),
          clientId: holderAsset.client_id ?? null,
        });
      }
    }
  }

  for (const asset of assets) {
    const derived: AssetIdentityDerivedFields = {};

    if (includeOwner) {
      const clientName =
        trimOrNull(asset.client_name)
        ?? (asset.client_id ? clientMap.get(asset.client_id) ?? null : null);
      derived.owner = deriveAssetOwner({
        ownership: asset.ownership,
        client_id: asset.client_id,
        client_name: clientName,
        mspDefaultClient,
      });
    }

    if (includeHolder) {
      const ref = holderRefs.get(asset.asset_id);
      if (!ref) {
        derived.holder = null;
      } else {
        switch (ref.kind) {
          case 'contact': {
            const match = contactMap.get(ref.id);
            const fallbackName = ref.id === asset.contact_name_id ? trimOrNull(asset.contact_name) : null;
            derived.holder = {
              kind: 'contact',
              id: ref.id,
              name: match?.name ?? fallbackName,
              client_id: match?.clientId ?? null,
            };
            break;
          }
          case 'user': {
            derived.holder = {
              kind: 'user',
              id: ref.id,
              name: userMap.get(ref.id) ?? null,
              client_id: null,
            };
            break;
          }
          case 'location': {
            const match = locationMap.get(ref.id);
            derived.holder = {
              kind: 'location',
              id: ref.id,
              name: match ? trimOrNull(match.location_name) : null,
              client_id: match?.client_id ?? null,
            };
            break;
          }
          case 'asset': {
            const match = authorizedHolderAssets.get(ref.id);
            derived.holder = {
              kind: 'asset',
              id: ref.id,
              name: match?.name ?? null,
              client_id: match?.clientId ?? null,
            };
            break;
          }
          case 'client': {
            derived.holder = {
              kind: 'client',
              id: ref.id,
              name: clientMap.get(ref.id) ?? (ref.id === asset.client_id ? trimOrNull(asset.client_name) : null),
              client_id: ref.id,
            };
            break;
          }
        }
      }
    }

    if (includePhysicalLocation) {
      const openCustody = openCustodyByAsset.get(asset.asset_id) ?? null;
      const locId = trimOrNull(asset.location_id);
      derived.physical_location = deriveAssetPhysicalLocation({
        openCustody,
        location_id: locId,
        clientLocation: locId ? locationMap.get(locId) ?? null : null,
        location: asset.location,
      });
    }

    result.set(asset.asset_id, derived);
  }

  return result;
}
