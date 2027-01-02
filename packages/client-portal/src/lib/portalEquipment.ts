/**
 * Portal "My equipment" read model and acceptance decision (plan 2026-11-09-asset-checkout-parity,
 * S39; FR-H H1/H2, FR-D D4).
 *
 * Plain functions over a transaction so the integration tests can drive them against a real database;
 * the `withAuth` wrappers in `actions/client-portal-actions/client-equipment.ts` own authentication and
 * derive the contact from the session. Nothing here accepts a contact id from a client.
 *
 * Output is an allow-list: only names, due dates and acceptance state leave this module. Cost, order
 * number, supplier, product keys and raw ledger columns are never selected into a portal response.
 */
import type { Knex } from 'knex';
import { AcceptanceError, tenantDb } from '@alga-psa/db';
import {
  applyAssetVisibilityFilter,
  resolveVisibleContactIds,
  type ContactVisibilityContext,
} from '@alga-psa/authorization/portal/visibility';
import {
  isCheckoutOverdue,
  recordCheckoutAcceptanceDecision,
  resolveCheckoutTimezone,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { loadHolderEquipment } from '@alga-psa/shared/models/holderEquipmentModel';
import type {
  CheckoutAcceptanceState,
  EquipmentHolderKind,
} from '@alga-psa/types';

export type PortalEquipmentItemKind = 'asset' | 'license_seat' | 'accessory';
export type PortalEquipmentHolderGroupKind = 'me' | 'contact' | 'location' | 'client';

export interface PortalEquipmentItem {
  checkout_id: string;
  item_kind: PortalEquipmentItemKind;
  name: string;
  /** Asset tag / type, licence vendor, or accessory quantity — already display text, never an id. */
  detail: string | null;
  quantity: number | null;
  expected_checkin_at: string | null;
  /** Derived from `expected_checkin_at` by the checkout engine's overdue rule; never stored. */
  is_overdue: boolean;
  acceptance_state: CheckoutAcceptanceState;
  /** Name of the asset this item is held through (dock on a laptop), when it is held effectively. */
  held_via_name: string | null;
  /** An MSP-owned asset lent to the visible contact (PRD A6/H1). */
  is_loaner: boolean;
}

export interface PortalEquipmentHolderGroup {
  /** Stable React key; the holder's id, never displayed. */
  key: string;
  holder_kind: PortalEquipmentHolderGroupKind;
  holder_name: string;
  assets: PortalEquipmentItem[];
  license_seats: PortalEquipmentItem[];
  accessories: PortalEquipmentItem[];
}

export interface PortalPendingAcceptance {
  checkout_id: string;
  item_kind: PortalEquipmentItemKind;
  item_name: string;
  quantity: number | null;
  expected_checkin_at: string | null;
  is_overdue: boolean;
  /** The agreement the contact is shown, and the hash they must send back (what they saw is what they sign). */
  agreement_text: string;
  agreement_hash: string;
  /** Pre-fills the typed signer name. */
  suggested_signer_name: string | null;
}

export interface PortalEquipmentResult {
  pending: PortalPendingAcceptance[];
  groups: PortalEquipmentHolderGroup[];
  summary: { asset_count: number; license_seat_count: number; accessory_count: number };
}

export type PortalAcceptanceDecision = 'accepted' | 'declined';

export interface PortalDecisionInput {
  signerName?: string | null;
  comment?: string | null;
  agreementHash: string;
}

export interface PortalDecisionRequestContext {
  ip?: string | null;
  userAgent?: string | null;
}

/** Failure codes the action layer maps to messages. `not_found` is deliberately uniform. */
export class PortalEquipmentError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid_input' | 'agreement_changed' | 'no_longer_pending',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'PortalEquipmentError';
  }
}

type Tx = Knex | Knex.Transaction;

function trimOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const MAX_SIGNER_NAME = 200;
const MAX_COMMENT = 2000;

/** Contacts whose holdings this user may see. Client scope: the whole client; contact scope: me + reports-to subtree. */
async function resolveHolderContacts(
  trx: Tx,
  tenant: string,
  visibility: ContactVisibilityContext,
): Promise<Array<{ contact_name_id: string; full_name: string | null }>> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contacts').where({ client_id: visibility.clientId });
  if (visibility.effectiveAssetScope !== 'client') {
    query.whereIn('contact_name_id', resolveVisibleContactIds(visibility));
  }
  return query.select('contact_name_id', 'full_name');
}

/** Of `holderIds`, those with at least one open checkout of any item kind (saves a loader walk per idle holder). */
async function holdersWithOpenCheckouts(
  trx: Tx,
  tenant: string,
  holderKind: 'contact' | 'location' | 'client',
  holderIds: string[],
): Promise<Set<string>> {
  if (holderIds.length === 0) return new Set();
  const rows = await tenantDb(trx, tenant)
    .table('checkouts')
    .where({ holder_kind: holderKind, state: 'open' })
    .whereNull('checked_in_at')
    .whereIn('holder_id', holderIds)
    .distinct('holder_id');
  return new Set(rows.map((row: { holder_id: string }) => row.holder_id));
}

/**
 * Portal-safe replacement for the MSP read-authorization hook handed to `loadHolderEquipment`.
 *
 * - The client's own assets pass when the portal asset policy shows them to this user
 *   (`applyAssetVisibilityFilter`: client scope = the client's assets; contact scope = assigned to a visible contact).
 * - Another client's assets never pass. The one exception is an MSP-owned loaner reached from a visible
 *   *contact* holder (PRD A6/H1): `assets.client_id` is not the client's, but its open checkout names a
 *   visible contact. Location and client holders never admit foreign assets.
 */
function portalAssetFilter(
  trx: Tx,
  tenant: string,
  visibility: ContactVisibilityContext,
  holderIsContact: boolean,
) {
  return async <T extends { asset_id: string; client_id: string }>(assets: readonly T[]): Promise<T[]> => {
    if (assets.length === 0) return [];
    const db = tenantDb(trx, tenant);
    const ids = assets.map((asset) => asset.asset_id);

    const ownVisible = new Set<string>(
      (
        await applyAssetVisibilityFilter(db.table('assets').whereIn('assets.asset_id', ids), visibility, {
          clientColumn: 'assets.client_id',
          contactColumn: 'assets.contact_name_id',
          sharedWorkspace: { sharedWorkspaceIdColumn: 'assets.asset_id' },
        }).select('assets.asset_id')
      ).map((row: { asset_id: string }) => row.asset_id),
    );

    let mspOwned = new Set<string>();
    if (holderIsContact && assets.some((asset) => asset.client_id !== visibility.clientId)) {
      const rows = await db.table('assets').whereIn('asset_id', ids).where({ ownership: 'msp' }).select('asset_id');
      mspOwned = new Set(rows.map((row: { asset_id: string }) => row.asset_id));
    }

    return assets.filter((asset) =>
      asset.client_id === visibility.clientId ? ownVisible.has(asset.asset_id) : mspOwned.has(asset.asset_id),
    );
  };
}

function toPortalItems(result: Awaited<ReturnType<typeof loadHolderEquipment>>, visibility: ContactVisibilityContext) {
  const assets: PortalEquipmentItem[] = result.assets.map((asset) => ({
    checkout_id: asset.checkout_id,
    item_kind: 'asset',
    name: asset.asset_name,
    detail: [asset.asset_tag, asset.asset_type].filter(Boolean).join(' · ') || null,
    quantity: null,
    expected_checkin_at: asset.expected_checkin_at,
    is_overdue: asset.is_overdue,
    acceptance_state: asset.acceptance_state,
    held_via_name: asset.held_via_asset_name,
    is_loaner: asset.client_id !== visibility.clientId,
  }));
  const licenseSeats: PortalEquipmentItem[] = result.license_seats.map((seat) => ({
    checkout_id: seat.checkout_id,
    item_kind: 'license_seat',
    name: seat.license_name,
    detail: seat.manufacturer,
    quantity: null,
    expected_checkin_at: seat.expected_checkin_at,
    is_overdue: seat.is_overdue,
    acceptance_state: seat.acceptance_state,
    held_via_name: seat.held_via_asset_name,
    is_loaner: false,
  }));
  const accessories: PortalEquipmentItem[] = result.accessories.map((accessory) => ({
    checkout_id: accessory.checkout_id,
    item_kind: 'accessory',
    name: accessory.product_name,
    detail: null,
    quantity: accessory.quantity,
    expected_checkin_at: accessory.expected_checkin_at,
    is_overdue: accessory.is_overdue,
    acceptance_state: accessory.acceptance_state,
    held_via_name: null,
    is_loaner: false,
  }));
  return { assets, licenseSeats, accessories };
}

async function resolveItemName(
  trx: Tx,
  tenant: string,
  itemKind: string,
  itemId: string,
): Promise<{ kind: PortalEquipmentItemKind; name: string } | null> {
  const db = tenantDb(trx, tenant);
  if (itemKind === 'asset') {
    const row = await db.table('assets').where({ asset_id: itemId }).first<{ name?: string; asset_tag?: string }>('name', 'asset_tag');
    return { kind: 'asset', name: trimOrNull(row?.name) ?? trimOrNull(row?.asset_tag) ?? 'Unnamed asset' };
  }
  if (itemKind === 'license') {
    const row = await db.table('software_licenses').where({ license_id: itemId }).first<{ name?: string }>('name');
    return { kind: 'license_seat', name: trimOrNull(row?.name) ?? 'Unnamed license' };
  }
  if (itemKind === 'product') {
    const row = await db.table('service_catalog').where({ service_id: itemId }).first<{ service_name?: string }>('service_name');
    return { kind: 'accessory', name: trimOrNull(row?.service_name) ?? 'Unnamed accessory' };
  }
  return null;
}

/**
 * Open checkouts awaiting this contact's decision (H2). The holder must be the contact themself:
 * a reports-to contact's or a location's pending acceptance is not theirs to decide, so it is not listed.
 */
async function loadPendingAcceptances(
  trx: Tx,
  tenant: string,
  contactId: string,
  fullName: string | null,
  now: Date,
  timezone: string,
): Promise<PortalPendingAcceptance[]> {
  const db = tenantDb(trx, tenant);
  const query = db
    .table('checkouts as ch')
    .where({
      'ch.holder_kind': 'contact',
      'ch.holder_id': contactId,
      'ch.state': 'open',
      'ch.acceptance_state': 'pending',
      'ar.state': 'pending',
      'ar.contact_id': contactId,
    })
    .whereNull('ch.checked_in_at')
    .orderBy('ch.checked_out_at', 'desc')
    .select(
      'ch.checkout_id',
      'ch.item_kind',
      'ch.item_id',
      'ch.quantity',
      'ch.expected_checkin_at',
      'ar.agreement_text',
      'ar.agreement_hash',
    );
  db.tenantJoin(query, 'acceptance_requests as ar', 'ar.request_id', 'ch.acceptance_request_id');
  const rows = await query;

  const out: PortalPendingAcceptance[] = [];
  for (const row of rows) {
    const item = await resolveItemName(trx, tenant, row.item_kind, row.item_id);
    if (!item) continue;
    const expected = row.expected_checkin_at ? new Date(row.expected_checkin_at).toISOString() : null;
    out.push({
      checkout_id: String(row.checkout_id),
      item_kind: item.kind,
      item_name: item.name,
      quantity: item.kind === 'accessory' ? Number(row.quantity ?? 1) : null,
      expected_checkin_at: expected,
      is_overdue: isCheckoutOverdue(
        { state: 'open', checked_in_at: null, expected_checkin_at: row.expected_checkin_at },
        now.getTime(),
        timezone,
      ),
      agreement_text: String(row.agreement_text ?? ''),
      agreement_hash: String(row.agreement_hash ?? ''),
      suggested_signer_name: fullName,
    });
  }
  return out;
}

/**
 * Everything the portal contact holds, directly or effectively (H1), plus the acceptances awaiting them (H2).
 * Holder sets follow the contact's resolved portal visibility; nothing here widens it.
 */
export async function loadPortalEquipment(
  trx: Tx,
  tenant: string,
  visibility: ContactVisibilityContext,
  options: { now?: Date } = {},
): Promise<PortalEquipmentResult> {
  const now = options.now ?? new Date();
  const db = tenantDb(trx, tenant);
  const timezone = await resolveCheckoutTimezone(trx, tenant);
  const loaderOptions = (holderIsContact: boolean) => ({
    filterReadableAssets: portalAssetFilter(trx, tenant, visibility, holderIsContact),
    now,
    timezone,
  });

  const contacts = await resolveHolderContacts(trx, tenant, visibility);
  const names = new Map(contacts.map((contact) => [contact.contact_name_id, trimOrNull(contact.full_name)]));
  const mine = names.get(visibility.contactId) ?? null;

  const activeContactIds = await holdersWithOpenCheckouts(
    trx,
    tenant,
    'contact',
    contacts.map((contact) => contact.contact_name_id),
  );

  const holders: Array<{ kind: PortalEquipmentHolderGroupKind; loadKind: EquipmentHolderKind; id: string }> = [];
  if (activeContactIds.has(visibility.contactId)) {
    holders.push({ kind: 'me', loadKind: 'contact', id: visibility.contactId });
  }
  for (const contact of [...contacts].sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''))) {
    if (contact.contact_name_id === visibility.contactId || !activeContactIds.has(contact.contact_name_id)) continue;
    holders.push({ kind: 'contact', loadKind: 'contact', id: contact.contact_name_id });
  }

  // Location- and client-held items belong to the client, so only client scope sees them (PRD open question 3).
  if (visibility.effectiveAssetScope === 'client') {
    const locations = await db.table('client_locations').where({ client_id: visibility.clientId }).select('location_id');
    const activeLocations = await holdersWithOpenCheckouts(
      trx,
      tenant,
      'location',
      locations.map((location: { location_id: string }) => location.location_id),
    );
    for (const id of activeLocations) holders.push({ kind: 'location', loadKind: 'location', id });
    if ((await holdersWithOpenCheckouts(trx, tenant, 'client', [visibility.clientId])).size > 0) {
      holders.push({ kind: 'client', loadKind: 'client', id: visibility.clientId });
    }
  }

  const groups: PortalEquipmentHolderGroup[] = [];
  const seenCheckouts = new Set<string>();
  for (const holder of holders) {
    const result = await loadHolderEquipment(trx, tenant, holder.loadKind, holder.id, loaderOptions(holder.loadKind === 'contact'));
    const items = toPortalItems(result, visibility);
    // A checkout reached through two holders (an asset chain crossing contacts) is listed once, under the first.
    const fresh = (list: PortalEquipmentItem[]) =>
      list.filter((item) => {
        if (seenCheckouts.has(item.checkout_id)) return false;
        seenCheckouts.add(item.checkout_id);
        return true;
      });
    const group: PortalEquipmentHolderGroup = {
      key: holder.id,
      holder_kind: holder.kind,
      holder_name: holder.kind === 'me' ? (mine ?? '') : result.holder.holder_name,
      assets: fresh(items.assets),
      license_seats: fresh(items.licenseSeats),
      accessories: fresh(items.accessories),
    };
    if (group.assets.length + group.license_seats.length + group.accessories.length > 0) groups.push(group);
  }

  const pending = await loadPendingAcceptances(trx, tenant, visibility.contactId, mine, now, timezone);

  return {
    pending,
    groups,
    summary: {
      asset_count: groups.reduce((n, g) => n + g.assets.length, 0),
      license_seat_count: groups.reduce((n, g) => n + g.license_seats.length, 0),
      accessory_count: groups.reduce((n, g) => n + g.accessories.length, 0),
    },
  };
}

/**
 * Records the signed-in contact's decision on one of their own pending checkouts (D4).
 *
 * The checkout must be open and pending and its holder must be this contact. Every other case — unknown id,
 * someone else's checkout, a reports-to contact's, a location's, already decided, another tenant — raises the
 * same `not_found`, so the response says nothing about checkouts the caller cannot see.
 * `recordCheckoutAcceptanceDecision` publishes CHECKOUT_ACCEPTED / CHECKOUT_DECLINED; this function does not.
 */
export async function decidePortalCheckoutAcceptance(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  checkoutId: string,
  decision: PortalAcceptanceDecision,
  input: PortalDecisionInput,
  request: PortalDecisionRequestContext = {},
) {
  if (decision !== 'accepted' && decision !== 'declined') {
    throw new PortalEquipmentError('invalid_input', 'Invalid decision');
  }
  if (typeof checkoutId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(checkoutId)) {
    throw new PortalEquipmentError('not_found');
  }
  const agreementHash = trimOrNull(input.agreementHash);
  if (!agreementHash) throw new PortalEquipmentError('invalid_input', 'Agreement hash is required');
  const signerName = trimOrNull(input.signerName);
  if (decision === 'accepted' && !signerName) {
    throw new PortalEquipmentError('invalid_input', 'Type your name to accept');
  }
  if ((signerName?.length ?? 0) > MAX_SIGNER_NAME || (trimOrNull(input.comment)?.length ?? 0) > MAX_COMMENT) {
    throw new PortalEquipmentError('invalid_input', 'Input is too long');
  }

  const db = tenantDb(trx, tenant);
  const checkout = await db
    .table('checkouts')
    .where({
      checkout_id: checkoutId,
      holder_kind: 'contact',
      holder_id: contactId,
      state: 'open',
      acceptance_state: 'pending',
    })
    .whereNull('checked_in_at')
    .forUpdate()
    .first<{ acceptance_request_id: string | null }>('acceptance_request_id');
  if (!checkout?.acceptance_request_id) throw new PortalEquipmentError('not_found');

  const owned = await db
    .table('acceptance_requests')
    .where({ request_id: checkout.acceptance_request_id, contact_id: contactId })
    .first('request_id');
  if (!owned) throw new PortalEquipmentError('not_found');

  const contact = await db
    .table('contacts')
    .where({ contact_name_id: contactId })
    .first<{ full_name?: string | null; email?: string | null }>('full_name', 'email');

  try {
    return await recordCheckoutAcceptanceDecision(trx, tenant, {
      requestId: checkout.acceptance_request_id,
      decision,
      method: 'portal',
      signer: { name: signerName ?? trimOrNull(contact?.full_name), email: trimOrNull(contact?.email) },
      comment: trimOrNull(input.comment),
      ip: request.ip ?? null,
      userAgent: request.userAgent ?? null,
      agreementHash,
      contactId,
    });
  } catch (error) {
    if (error instanceof AcceptanceError) {
      if (error.code === 'agreement_mismatch') throw new PortalEquipmentError('agreement_changed');
      if (error.code === 'not_pending' || error.code === 'expired') throw new PortalEquipmentError('no_longer_pending');
    }
    throw error;
  }
}
