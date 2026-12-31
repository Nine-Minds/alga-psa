'use server';

/**
 * Plan 2026-11-09-asset-checkout-parity, S40 (F067 / T031, PRD H5): the read-only checkout ledger for portal
 * users whose effective asset scope is `client`.
 *
 * Everything here sits behind the `asset-checkout` flag, evaluated server-side: with it off (or unavailable) the
 * action denies exactly as it does for a contact-scope user, so the backend stays as hidden as the page.
 *
 * The returned rows are an explicit allowlist (`ClientCheckoutLedgerRow`). The query selects only the allowlisted
 * `checkouts` columns, so commercial fields, MSP user ids, internal notes and the legacy/stock-location ids never
 * leave the database. Item and holder names come from separate name-only lookups.
 */

import { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { hasPermission, withAuth, type AuthContext } from '@alga-psa/auth';
import { evaluateFeatureFlag } from '@alga-psa/core/features';
import type { CheckoutItemKind, IUserWithRoles } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  isCheckoutOverdue,
  openCheckoutOverdueSql,
  resolveCheckoutTimezone,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { getClientContactVisibilityContext } from './visibilityResolver';
import { clientPortalActionErrorFrom, type ClientPortalActionError } from './clientPortalActionErrors';

export type ClientCheckoutLedgerStatus = 'open' | 'overdue' | 'closed';
export type ClientCheckoutLedgerItemKind = CheckoutItemKind;
export type ClientCheckoutLedgerHolderKind = 'contact' | 'user' | 'location' | 'asset' | 'client';

export interface ListClientCheckoutLedgerParams {
  page?: number;
  limit?: number;
  status?: ClientCheckoutLedgerStatus;
  item_kind?: ClientCheckoutLedgerItemKind;
}

/**
 * What a client user may see of a checkout. Allowed: the checkout id (a React key, never rendered), item kind,
 * item name and identifier (asset tag, or product SKU), quantity, holder kind and name, the three dates, state,
 * `is_overdue`, acceptance state and source.
 *
 * Excluded on purpose: every commercial field (asset purchase cost/currency, license cost and purchase fields,
 * product cost/pricing), license product keys, MSP user ids and names (`checked_out_by`, `checked_in_by`,
 * `requested_by`, `approved_by`; an MSP technician holder is shown by kind only, with no name),
 * `legacy_assignment_id`, `origin_stock_location_id`, and the internal notes (`checkout_note`, `checkin_note`,
 * `rejection_note`).
 */
export interface ClientCheckoutLedgerRow {
  checkout_id: string;
  item_kind: ClientCheckoutLedgerItemKind;
  item_name: string | null;
  item_identifier: string | null;
  quantity: number;
  holder_kind: ClientCheckoutLedgerHolderKind;
  holder_name: string | null;
  checked_out_at: string | null;
  expected_checkin_at: string | null;
  checked_in_at: string | null;
  state: 'open' | 'closed';
  is_overdue: boolean;
  acceptance_state: 'not_required' | 'pending' | 'accepted' | 'declined';
  source: string;
}

export interface ListClientCheckoutLedgerResponse {
  checkouts: ClientCheckoutLedgerRow[];
  total: number;
  page: number;
  limit: number;
}

const FLAG_KEY = 'asset-checkout';
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const STATUSES: readonly string[] = ['open', 'overdue', 'closed'];
const ITEM_KINDS: readonly string[] = ['asset', 'license', 'product'];

const DENIED_MESSAGE = 'Unauthorized: The checkout ledger is not available';

/** A failed or unavailable evaluation is off. */
async function isCheckoutFlagOn(tenant: string): Promise<boolean> {
  try {
    const result = await evaluateFeatureFlag(FLAG_KEY, { tenantId: tenant });
    return result.status === 'evaluated' && result.enabled === true;
  } catch {
    return false;
  }
}

/**
 * The client id when the caller may read the ledger, otherwise null. One message for every denial (flag off, not
 * a client user, no `asset_checkout:read`, contact scope) so the response does not reveal which condition failed.
 *
 * `asset_checkout:read` is the client-facing permission S39 seeded for client Admin, Finance and User
 * (migration 20261214140000); client roles hold no `asset:*` permission, so the asset kernel would deny everyone.
 */
async function resolveLedgerClientId(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
): Promise<string | null> {
  if (!isClientUserType(user.user_type) || !user.contact_id) return null;
  if (!(await isCheckoutFlagOn(tenant))) return null;
  if (!(await hasPermission(user, 'asset_checkout', 'read', trx))) return null;
  const visibility = await getClientContactVisibilityContext(trx, tenant, user.contact_id);
  // effectiveAssetScope is forced to 'client' for client admins.
  if (visibility.effectiveAssetScope !== 'client') return null;
  return visibility.clientId;
}

/**
 * Whether the signed-in user may open the ledger page: flag on, `asset_checkout:read` and client asset scope. Never throws; any failure
 * reads as "no". The page and the navigation both ask this server-side.
 */
export const getClientCheckoutLedgerAccess = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
): Promise<{ allowed: boolean }> => {
  try {
    const { knex } = await createTenantKnex();
    const clientId = await withTransaction(knex, (trx: Knex.Transaction) => resolveLedgerClientId(trx, user, tenant));
    return { allowed: clientId !== null };
  } catch {
    return { allowed: false };
  }
});

/** Server-side paginated, read-only checkout ledger of the portal user's client. */
export const listClientCheckoutLedger = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  params: ListClientCheckoutLedgerParams = {},
): Promise<ListClientCheckoutLedgerResponse | ClientPortalActionError> => {
  try {
    if (params.status !== undefined && !STATUSES.includes(params.status)) {
      throw new Error('Invalid status filter');
    }
    if (params.item_kind !== undefined && !ITEM_KINDS.includes(params.item_kind)) {
      throw new Error('Invalid item kind filter');
    }
    const page = Math.max(1, Math.floor(Number(params.page) || 1));
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(params.limit) || DEFAULT_LIMIT)));

    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const clientId = await resolveLedgerClientId(trx, user, tenant);
      if (!clientId) return permissionError(DENIED_MESSAGE);

      const db = tenantDb(trx, tenant);
      const timezone = await resolveCheckoutTimezone(trx, tenant);

      const candidates = () => {
        const query = db.table('checkouts as co');
        // Held by the client: the item belongs to the client, or the holder does (a contact or location of the
        // client, the client itself, or an asset it owns). The second arm covers MSP-owned loaners lent to the
        // client's people (PRD A6/H1), whose own `client_id` is the MSP's.
        query.where((scope) => {
          scope
            .where('co.client_id', clientId)
            .orWhere((holder) =>
              holder
                .where('co.holder_kind', 'contact')
                .whereIn('co.holder_id', db.table('contacts').where({ client_id: clientId }).select('contact_name_id')),
            )
            .orWhere((holder) =>
              holder
                .where('co.holder_kind', 'location')
                .whereIn('co.holder_id', db.table('client_locations').where({ client_id: clientId }).select('location_id')),
            )
            .orWhere((holder) => holder.where('co.holder_kind', 'client').where('co.holder_id', clientId))
            .orWhere((holder) =>
              holder
                .where('co.holder_kind', 'asset')
                .whereIn('co.holder_id', db.table('assets').where({ client_id: clientId }).select('asset_id')),
            );
        });
        if (params.item_kind) query.where('co.item_kind', params.item_kind);
        if (params.status === 'open') query.where('co.state', 'open').whereNull('co.checked_in_at');
        else if (params.status === 'overdue') query.whereRaw(openCheckoutOverdueSql('co', timezone));
        else if (params.status === 'closed') query.where('co.state', 'closed');
        // Requested and rejected checkouts are not custody; the ledger shows open and closed ones.
        else query.whereIn('co.state', ['open', 'closed']);
        return query;
      };

      const countRow = await candidates().count<{ count: string }>('co.checkout_id as count').first();
      const total = Number(countRow?.count ?? 0);

      const rows: Array<Record<string, any>> = await candidates()
        .select(
          'co.checkout_id',
          'co.item_kind',
          'co.item_id',
          'co.quantity',
          'co.holder_kind',
          'co.holder_id',
          'co.checked_out_at',
          'co.expected_checkin_at',
          'co.checked_in_at',
          'co.state',
          'co.acceptance_state',
          'co.source',
        )
        .orderBy('co.checked_out_at', 'desc')
        .orderBy('co.checkout_id', 'desc')
        .limit(limit)
        .offset((page - 1) * limit);

      const names = await resolveNames(trx, tenant, clientId, rows);
      const now = new Date();
      const checkouts = rows.map((row): ClientCheckoutLedgerRow => {
        const item = names.items.get(`${row.item_kind}:${row.item_id}`);
        const holderName = row.holder_kind === 'user' ? null : (names.holders.get(`${row.holder_kind}:${row.holder_id}`) ?? null);
        const checkedInAt = iso(row.checked_in_at);
        const expected = iso(row.expected_checkin_at);
        return {
          checkout_id: row.checkout_id,
          item_kind: row.item_kind,
          item_name: item?.name ?? null,
          item_identifier: item?.identifier ?? null,
          quantity: Number(row.quantity ?? 1),
          holder_kind: row.holder_kind,
          holder_name: holderName,
          checked_out_at: iso(row.checked_out_at),
          expected_checkin_at: expected,
          checked_in_at: checkedInAt,
          state: row.state,
          is_overdue: isCheckoutOverdue(
            { state: row.state, checked_in_at: checkedInAt, expected_checkin_at: expected },
            now,
            timezone,
          ),
          acceptance_state: row.acceptance_state,
          source: row.source,
        };
      });

      return { checkouts, total, page, limit };
    });
  } catch (error) {
    const mapped = clientPortalActionErrorFrom(error);
    if (mapped) return mapped;
    throw error;
  }
});

function iso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function trimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Name-only lookups for one page of rows. Only `name`-like columns are selected, so a commercial column cannot
 * ride along. Holder names resolve only for holders that belong to the portal client: a row that is visible
 * because the item is the client's, but whose holder belongs to someone else, shows no holder name.
 */
async function resolveNames(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  rows: Array<Record<string, any>>,
): Promise<{
  items: Map<string, { name: string | null; identifier: string | null }>;
  holders: Map<string, string | null>;
}> {
  const db = tenantDb(trx, tenant);
  const ids = (kind: 'item_kind' | 'holder_kind', value: string, idKey: 'item_id' | 'holder_id') => [
    ...new Set(rows.filter((row) => row[kind] === value).map((row) => row[idKey] as string)),
  ];
  const items = new Map<string, { name: string | null; identifier: string | null }>();
  const holders = new Map<string, string | null>();

  const itemAssetIds = ids('item_kind', 'asset', 'item_id');
  const holderAssetIds = ids('holder_kind', 'asset', 'holder_id');
  const allAssetIds = [...new Set([...itemAssetIds, ...holderAssetIds])];
  if (allAssetIds.length > 0) {
    const assets = await db
      .table('assets')
      .whereIn('asset_id', allAssetIds)
      .select('asset_id', 'name', 'asset_tag', 'client_id');
    for (const asset of assets) {
      if (itemAssetIds.includes(asset.asset_id)) {
        items.set(`asset:${asset.asset_id}`, { name: trimmed(asset.name), identifier: trimmed(asset.asset_tag) });
      }
      if (holderAssetIds.includes(asset.asset_id) && asset.client_id === clientId) {
        holders.set(`asset:${asset.asset_id}`, trimmed(asset.name) ?? trimmed(asset.asset_tag));
      }
    }
  }

  const licenseIds = ids('item_kind', 'license', 'item_id');
  if (licenseIds.length > 0) {
    const licenses = await db.table('software_licenses').whereIn('license_id', licenseIds).select('license_id', 'name');
    for (const license of licenses) {
      items.set(`license:${license.license_id}`, { name: trimmed(license.name), identifier: null });
    }
  }

  const productIds = ids('item_kind', 'product', 'item_id');
  if (productIds.length > 0) {
    const products = await db.table('service_catalog').whereIn('service_id', productIds).select('service_id', 'service_name', 'sku');
    for (const product of products) {
      items.set(`product:${product.service_id}`, { name: trimmed(product.service_name), identifier: trimmed(product.sku) });
    }
  }

  const contactIds = ids('holder_kind', 'contact', 'holder_id');
  if (contactIds.length > 0) {
    const contacts = await db
      .table('contacts')
      .whereIn('contact_name_id', contactIds)
      .where({ client_id: clientId })
      .select('contact_name_id', 'full_name', 'email');
    for (const contact of contacts) {
      holders.set(`contact:${contact.contact_name_id}`, trimmed(contact.full_name) ?? trimmed(contact.email));
    }
  }

  const locationIds = ids('holder_kind', 'location', 'holder_id');
  if (locationIds.length > 0) {
    const locations = await db
      .table('client_locations')
      .whereIn('location_id', locationIds)
      .where({ client_id: clientId })
      .select('location_id', 'location_name');
    for (const location of locations) {
      holders.set(`location:${location.location_id}`, trimmed(location.location_name));
    }
  }

  if (rows.some((row) => row.holder_kind === 'client' && row.holder_id === clientId)) {
    const client = await db.table('clients').where({ client_id: clientId }).first('client_name');
    holders.set(`client:${clientId}`, trimmed(client?.client_name));
  }

  return { items, holders };
}
