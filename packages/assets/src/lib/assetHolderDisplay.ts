import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  createAssetReadContext,
  isAssetReadAllowed,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import type { CheckoutHolderKind } from '@alga-psa/types';

export interface AssetHolderDisplay {
  holder_name: string | null;
  /** Owning client of the holder (used for location chip links). */
  holder_client_id: string | null;
}

interface AssetHolderRef {
  asset_id: string;
  holder_kind?: CheckoutHolderKind | string | null;
  holder_id?: string | null;
}

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * S37 / F025: resolves display names for the direct holder (`assets.holder_kind` / `holder_id`)
 * of a page of assets in one batched lookup per holder kind, so list surfaces can render
 * `CheckoutHolderChip` without a per-row round trip and without exposing raw UUIDs.
 * Asset holders the caller cannot read resolve to a null name (the chip falls back to the kind label).
 */
export async function resolveAssetHolderDisplays(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  assets: AssetHolderRef[],
): Promise<Map<string, AssetHolderDisplay>> {
  const result = new Map<string, AssetHolderDisplay>();
  const ids: Record<CheckoutHolderKind, Set<string>> = {
    contact: new Set(),
    user: new Set(),
    location: new Set(),
    asset: new Set(),
    client: new Set(),
  };
  for (const asset of assets) {
    const kind = asset.holder_kind as CheckoutHolderKind | null | undefined;
    if (kind && asset.holder_id && ids[kind]) ids[kind].add(asset.holder_id);
  }
  if (Object.values(ids).every((set) => set.size === 0)) return result;

  const db = tenantDb(trx, tenant);
  const [contacts, users, locations, holderAssets, clients] = await Promise.all([
    ids.contact.size
      ? db.table('contacts').whereIn('contact_name_id', [...ids.contact]).select('contact_name_id', 'full_name', 'client_id')
      : [],
    ids.user.size
      ? db.table('users').whereIn('user_id', [...ids.user]).select('user_id', 'first_name', 'last_name', 'username')
      : [],
    ids.location.size
      ? db.table('client_locations').whereIn('location_id', [...ids.location]).select('location_id', 'location_name', 'client_id')
      : [],
    ids.asset.size
      ? db.table('assets').whereIn('asset_id', [...ids.asset]).select('asset_id', 'name', 'asset_tag', 'client_id')
      : [],
    ids.client.size
      ? db.table('clients').whereIn('client_id', [...ids.client]).select('client_id', 'client_name')
      : [],
  ]) as [
    Array<{ contact_name_id: string; full_name?: string | null; client_id?: string | null }>,
    Array<{ user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null }>,
    Array<{ location_id: string; location_name?: string | null; client_id?: string | null }>,
    Array<{ asset_id: string; name?: string | null; asset_tag?: string | null; client_id?: string | null }>,
    Array<{ client_id: string; client_name?: string | null }>,
  ];

  const lookups: Record<CheckoutHolderKind, Map<string, AssetHolderDisplay>> = {
    contact: new Map(contacts.map((c) => [c.contact_name_id, { holder_name: trimOrNull(c.full_name), holder_client_id: c.client_id ?? null }])),
    user: new Map(users.map((u) => [
      u.user_id,
      {
        holder_name: trimOrNull([u.first_name, u.last_name].map((p) => trimOrNull(p)).filter(Boolean).join(' ')) ?? trimOrNull(u.username),
        holder_client_id: null,
      },
    ])),
    location: new Map(locations.map((l) => [l.location_id, { holder_name: trimOrNull(l.location_name), holder_client_id: l.client_id ?? null }])),
    asset: new Map(),
    client: new Map(clients.map((c) => [c.client_id, { holder_name: trimOrNull(c.client_name), holder_client_id: c.client_id }])),
  };

  if (holderAssets.length > 0) {
    const readContext = await createAssetReadContext(trx as Knex.Transaction, tenant, user);
    for (const holderAsset of holderAssets) {
      const allowed = await isAssetReadAllowed(trx as Knex.Transaction, tenant, readContext, {
        asset_id: holderAsset.asset_id,
        client_id: holderAsset.client_id ?? null,
      });
      if (allowed) {
        lookups.asset.set(holderAsset.asset_id, {
          holder_name: trimOrNull(holderAsset.name) ?? trimOrNull(holderAsset.asset_tag),
          holder_client_id: holderAsset.client_id ?? null,
        });
      }
    }
  }

  for (const asset of assets) {
    const kind = asset.holder_kind as CheckoutHolderKind | null | undefined;
    if (!kind || !asset.holder_id || !lookups[kind]) continue;
    result.set(asset.asset_id, lookups[kind].get(asset.holder_id) ?? { holder_name: null, holder_client_id: null });
  }
  return result;
}
