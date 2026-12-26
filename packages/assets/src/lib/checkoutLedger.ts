import type { Knex } from 'knex';
import {
  createAssetReadContext,
  projectReadableAssets,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { tenantDb } from '@alga-psa/db';
import {
  CHECKOUT_HOLDER_KINDS,
  CHECKOUT_ITEM_KINDS,
  CHECKOUT_LIST_STATUSES,
  CHECKOUT_ACCEPTANCE_FILTER_STATES,
  applyCheckoutLedgerFilters,
  isCheckoutOverdue,
  resolveCheckoutTimezone,
  type CheckoutLedgerFilters,
} from '@alga-psa/shared/models/assetCheckoutModel';
import type {
  CheckoutAcceptanceState,
  CheckoutHolderKind,
  CheckoutItemKind,
  CheckoutSource,
  CheckoutState,
  IUserWithRoles,
} from '@alga-psa/types';
import { resolveAssetHolderDisplays } from './assetHolderDisplay';

/**
 * Checkout ledger read model for Assets → Checkouts (plan 2026-11-09-asset-checkout-parity, F068 / F069, S38).
 *
 * Filter semantics are S35's (`applyCheckoutLedgerFilters`, shared with `GET /api/v1/checkouts`). Visibility mirrors
 * the REST `list()`: coarse per-kind read permission, asset rows through the asset read kernel (a denied or
 * identity-redacted asset drops its rows like a missing one), license rows by `license:read`, product rows by
 * `inventory:read` plus the owning client inside the caller's client scope. Authorization decides what is visible and
 * counted; SQL paging never does.
 */

/** Maximum rows one CSV export returns. A larger ledger is truncated (newest first) and the caller is told. */
export const CHECKOUT_LEDGER_EXPORT_ROW_CAP = 5000;
export const CHECKOUT_LEDGER_DEFAULT_PAGE_SIZE = 25;
export const CHECKOUT_LEDGER_MAX_PAGE_SIZE = 100;

export const CHECKOUT_LEDGER_SORT_COLUMNS = [
  'checked_out_at',
  'expected_checkin_at',
  'checked_in_at',
  'acceptance_state',
  'source',
] as const;
export type CheckoutLedgerSortColumn = (typeof CHECKOUT_LEDGER_SORT_COLUMNS)[number];

export interface CheckoutLedgerQuery extends CheckoutLedgerFilters {
  sort_by?: CheckoutLedgerSortColumn;
  sort_dir?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

/** A ledger row as the screen shows it. Ids are carried only to build links; they are never rendered. */
export interface CheckoutLedgerRow {
  checkout_id: string;
  item_kind: CheckoutItemKind;
  item_id: string;
  item_name: string | null;
  quantity: number;
  holder_kind: CheckoutHolderKind;
  holder_id: string;
  holder_name: string | null;
  holder_client_id: string | null;
  client_id: string;
  client_name: string | null;
  checked_out_at: string;
  checked_out_by_name: string | null;
  expected_checkin_at: string | null;
  checked_in_at: string | null;
  checkout_note: string | null;
  source: CheckoutSource;
  state: CheckoutState;
  acceptance_state: CheckoutAcceptanceState;
  is_overdue: boolean;
}

/** A ledger row as the CSV carries it: display names and instants only, no identifiers of any kind. */
export interface CheckoutLedgerExportRow {
  item_kind: CheckoutItemKind;
  item_name: string | null;
  quantity: number;
  holder_kind: CheckoutHolderKind;
  holder_name: string | null;
  client_name: string | null;
  checked_out_at: string;
  checked_out_by_name: string | null;
  expected_checkin_at: string | null;
  checked_in_at: string | null;
  state: CheckoutState;
  acceptance_state: CheckoutAcceptanceState;
  source: CheckoutSource;
  checkout_note: string | null;
  is_overdue: boolean;
}

export interface CheckoutLedgerPage {
  rows: CheckoutLedgerRow[];
  total: number;
  page: number;
  limit: number;
}

export interface CheckoutLedgerExport {
  rows: CheckoutLedgerExportRow[];
  /** Total visible rows matching the filters, which may exceed `rows.length` when `truncated`. */
  total: number;
  truncated: boolean;
  cap: number;
}

export interface CheckoutKindPermissions {
  asset: boolean;
  license: boolean;
  product: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIsoOrNull(value: unknown): string | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function userDisplayName(row: { first_name?: string | null; last_name?: string | null; username?: string | null }) {
  const full = [row.first_name, row.last_name].map((part) => trimOrNull(part)).filter(Boolean).join(' ');
  return full || trimOrNull(row.username);
}

/** Drops filter values the REST schema would reject, so a malformed filter narrows to "no filter", not a 500. */
export function normalizeCheckoutLedgerQuery(input: CheckoutLedgerQuery | null | undefined): Required<
  Pick<CheckoutLedgerQuery, 'sort_by' | 'sort_dir' | 'page' | 'limit'>
> & CheckoutLedgerFilters {
  const raw = input ?? {};
  const out: CheckoutLedgerFilters = {};
  if (raw.item_kind && (CHECKOUT_ITEM_KINDS as readonly string[]).includes(raw.item_kind)) out.item_kind = raw.item_kind;
  if (raw.holder_kind && (CHECKOUT_HOLDER_KINDS as readonly string[]).includes(raw.holder_kind)) out.holder_kind = raw.holder_kind;
  if (raw.client_id && UUID.test(raw.client_id)) out.client_id = raw.client_id;
  if (raw.status && (CHECKOUT_LIST_STATUSES as readonly string[]).includes(raw.status)) out.status = raw.status;
  if (raw.acceptance && (CHECKOUT_ACCEPTANCE_FILTER_STATES as readonly string[]).includes(raw.acceptance)) {
    out.acceptance = raw.acceptance;
  }
  for (const key of ['from', 'to'] as const) {
    const candidate = raw[key];
    const value = typeof candidate === 'string' ? candidate.trim() : '';
    if (value && (DATE_ONLY.test(value) || /^\d{4}-\d{2}-\d{2}T/.test(value)) && Number.isFinite(new Date(value).getTime())) {
      out[key] = value;
    }
  }
  const page = Number.isFinite(raw.page) ? Math.max(1, Math.floor(raw.page as number)) : 1;
  const limitRaw = Number.isFinite(raw.limit) ? Math.floor(raw.limit as number) : CHECKOUT_LEDGER_DEFAULT_PAGE_SIZE;
  const limit = Math.min(CHECKOUT_LEDGER_MAX_PAGE_SIZE, Math.max(1, limitRaw));
  const sort_by = raw.sort_by && (CHECKOUT_LEDGER_SORT_COLUMNS as readonly string[]).includes(raw.sort_by)
    ? raw.sort_by
    : 'checked_out_at';
  const sort_dir = raw.sort_dir === 'asc' ? 'asc' : 'desc';
  return { ...out, page, limit, sort_by, sort_dir };
}

interface VisibleCandidate {
  checkout_id: string;
  item_kind: CheckoutItemKind;
  item_id: string;
  client_id: string;
}

/** Read-authorized candidates (order preserved) plus the item display names the caller may see for asset rows. */
async function selectVisible(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  candidates: VisibleCandidate[],
): Promise<{ visible: VisibleCandidate[]; assetNames: Map<string, string | null> }> {
  const db = tenantDb(trx, tenant);
  const assetNames = new Map<string, string | null>();

  const assetIds = [...new Set(candidates.filter((row) => row.item_kind === 'asset').map((row) => row.item_id))];
  if (assetIds.length > 0) {
    const assetRows: Array<{ asset_id: string; client_id: string | null; name?: string | null; asset_tag?: string | null }> =
      await db.table('assets').whereIn('asset_id', assetIds).select('asset_id', 'client_id', 'name', 'asset_tag');
    const readContext = await createAssetReadContext(trx, tenant, user);
    const projected = await projectReadableAssets(trx, tenant, readContext, assetRows);
    for (const asset of projected) {
      assetNames.set(asset.asset_id, trimOrNull(asset.name) ?? trimOrNull(asset.asset_tag));
    }
  }

  let scope: { permits(resource: 'client', id: string): Promise<boolean> } | null = null;
  const clientDecisions = new Map<string, boolean>();
  const visible: VisibleCandidate[] = [];
  for (const row of candidates) {
    if (row.item_kind === 'asset') {
      if (assetNames.has(row.item_id)) visible.push(row);
    } else if (row.item_kind === 'product') {
      scope ??= await createClientScopeContext(trx, tenant, user as unknown as IUserWithRoles);
      let allowed = clientDecisions.get(row.client_id);
      if (allowed === undefined) {
        allowed = await scope.permits('client', row.client_id);
        clientDecisions.set(row.client_id, allowed);
      }
      if (allowed) visible.push(row);
    } else {
      visible.push(row);
    }
  }
  return { visible, assetNames };
}

async function hydrateRows(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  ids: string[],
  assetNames: Map<string, string | null>,
  timezone: string,
): Promise<CheckoutLedgerRow[]> {
  if (ids.length === 0) return [];
  const db = tenantDb(trx, tenant);
  const rows: Array<Record<string, any>> = [];
  // Chunked so a 5,000-row export never builds an oversized IN list.
  for (let i = 0; i < ids.length; i += 1000) {
    rows.push(...(await db.table('checkouts').whereIn('checkout_id', ids.slice(i, i + 1000))));
  }
  const byId = new Map(rows.map((row) => [String(row.checkout_id), row]));

  const licenseIds = [...new Set(rows.filter((r) => r.item_kind === 'license').map((r) => r.item_id))];
  const productIds = [...new Set(rows.filter((r) => r.item_kind === 'product').map((r) => r.item_id))];
  const clientIds = [...new Set(rows.map((r) => r.client_id).filter(Boolean))];
  const userIds = [...new Set(rows.map((r) => r.checked_out_by).filter(Boolean))];

  const [licenses, products, clients, users, holders] = await Promise.all([
    licenseIds.length
      ? db.table('software_licenses').whereIn('license_id', licenseIds).select('license_id', 'name')
      : [],
    productIds.length
      ? db.table('service_catalog').whereIn('service_id', productIds).select('service_id', 'service_name')
      : [],
    clientIds.length ? db.table('clients').whereIn('client_id', clientIds).select('client_id', 'client_name') : [],
    userIds.length
      ? db.table('users').whereIn('user_id', userIds).select('user_id', 'first_name', 'last_name', 'username')
      : [],
    // S37 / S18: the one holder-name resolution (every holder kind; unreadable asset holders resolve to no name).
    resolveAssetHolderDisplays(
      trx,
      tenant,
      user,
      rows.map((r) => ({ asset_id: String(r.checkout_id), holder_kind: r.holder_kind, holder_id: r.holder_id })),
    ),
  ]) as [
    Array<{ license_id: string; name?: string | null }>,
    Array<{ service_id: string; service_name?: string | null }>,
    Array<{ client_id: string; client_name?: string | null }>,
    Array<{ user_id: string; first_name?: string | null; last_name?: string | null; username?: string | null }>,
    Awaited<ReturnType<typeof resolveAssetHolderDisplays>>,
  ];

  const licenseNames = new Map(licenses.map((l) => [l.license_id, trimOrNull(l.name)]));
  const productNames = new Map(products.map((p) => [p.service_id, trimOrNull(p.service_name)]));
  const clientNames = new Map(clients.map((c) => [c.client_id, trimOrNull(c.client_name)]));
  const userNames = new Map(users.map((u) => [u.user_id, userDisplayName(u)]));
  const now = new Date();

  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const expected = toIsoOrNull(row.expected_checkin_at);
    const checkedIn = toIsoOrNull(row.checked_in_at);
    const itemName =
      row.item_kind === 'asset'
        ? assetNames.get(row.item_id) ?? null
        : row.item_kind === 'license'
          ? licenseNames.get(row.item_id) ?? null
          : productNames.get(row.item_id) ?? null;
    const holder = holders.get(id);
    return [{
      checkout_id: id,
      item_kind: row.item_kind,
      item_id: String(row.item_id),
      item_name: itemName,
      quantity: Number(row.quantity ?? 1),
      holder_kind: row.holder_kind,
      holder_id: String(row.holder_id),
      holder_name: holder?.holder_name ?? null,
      holder_client_id: holder?.holder_client_id ?? null,
      client_id: String(row.client_id),
      client_name: clientNames.get(row.client_id) ?? null,
      checked_out_at: toIsoOrNull(row.checked_out_at) ?? '',
      checked_out_by_name: row.checked_out_by ? userNames.get(row.checked_out_by) ?? null : null,
      expected_checkin_at: expected,
      checked_in_at: checkedIn,
      checkout_note: trimOrNull(row.checkout_note),
      source: row.source,
      state: row.state,
      acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
      is_overdue: isCheckoutOverdue(
        { state: row.state, checked_in_at: checkedIn, expected_checkin_at: expected },
        now,
        timezone,
      ),
    } satisfies CheckoutLedgerRow];
  });
}

/** Every visible id matching the filters, in sort order (newest first by default). */
async function visibleLedgerIds(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  perms: CheckoutKindPermissions,
  query: ReturnType<typeof normalizeCheckoutLedgerQuery>,
  timezone: string,
) {
  const allowedKinds = CHECKOUT_ITEM_KINDS.filter((kind) => perms[kind]);
  const candidates = tenantDb(trx, tenant).table('checkouts as co');
  applyCheckoutLedgerFilters(candidates, query, allowedKinds, timezone);
  // `sort_by` / `sort_dir` are whitelisted by normalizeCheckoutLedgerQuery, so interpolating them is safe.
  const direction = query.sort_dir === 'asc' ? 'asc' : 'desc';
  const light: VisibleCandidate[] = await candidates
    .select('co.checkout_id', 'co.item_kind', 'co.item_id', 'co.client_id')
    .orderByRaw(`co.${query.sort_by} ${direction} nulls last`)
    .orderBy('co.checkout_id', direction);
  return selectVisible(trx, tenant, user, light);
}

export async function loadCheckoutLedgerPage(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  perms: CheckoutKindPermissions,
  input: CheckoutLedgerQuery | null | undefined,
): Promise<CheckoutLedgerPage> {
  const query = normalizeCheckoutLedgerQuery(input);
  const timezone = await resolveCheckoutTimezone(trx, tenant);
  const { visible, assetNames } = await visibleLedgerIds(trx, tenant, user, perms, query, timezone);
  const start = (query.page - 1) * query.limit;
  const pageIds = visible.slice(start, start + query.limit).map((row) => row.checkout_id);
  const rows = await hydrateRows(trx, tenant, user, pageIds, assetNames, timezone);
  return { rows, total: visible.length, page: query.page, limit: query.limit };
}

/** All visible matching rows (up to {@link CHECKOUT_LEDGER_EXPORT_ROW_CAP}) as names-only export rows. */
export async function loadCheckoutLedgerExport(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  perms: CheckoutKindPermissions,
  input: CheckoutLedgerQuery | null | undefined,
): Promise<CheckoutLedgerExport> {
  const query = normalizeCheckoutLedgerQuery(input);
  const timezone = await resolveCheckoutTimezone(trx, tenant);
  const { visible, assetNames } = await visibleLedgerIds(trx, tenant, user, perms, query, timezone);
  const ids = visible.slice(0, CHECKOUT_LEDGER_EXPORT_ROW_CAP).map((row) => row.checkout_id);
  const hydrated = await hydrateRows(trx, tenant, user, ids, assetNames, timezone);
  const rows = hydrated.map((row): CheckoutLedgerExportRow => ({
    item_kind: row.item_kind,
    item_name: row.item_name,
    quantity: row.quantity,
    holder_kind: row.holder_kind,
    holder_name: row.holder_name,
    client_name: row.client_name,
    checked_out_at: row.checked_out_at,
    checked_out_by_name: row.checked_out_by_name,
    expected_checkin_at: row.expected_checkin_at,
    checked_in_at: row.checked_in_at,
    state: row.state,
    acceptance_state: row.acceptance_state,
    source: row.source,
    checkout_note: row.checkout_note,
    is_overdue: row.is_overdue,
  }));
  return { rows, total: visible.length, truncated: visible.length > rows.length, cap: CHECKOUT_LEDGER_EXPORT_ROW_CAP };
}
