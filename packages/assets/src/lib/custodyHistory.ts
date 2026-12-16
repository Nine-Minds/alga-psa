import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AssetReadAuthorizationContext } from './assetReadAuthorization';
import { isAssetReadAllowed } from './assetReadAuthorization';
import { CUSTODY_HISTORY_KIND_TEXT as KIND_TEXT, type CustodyHistoryKind } from './custodyHistoryKinds';

export type { CustodyHistoryKind } from './custodyHistoryKinds';

/**
 * Chain-of-custody read model (S45, F095; PRD FR-M M4). Lives beside, not inside, lib/custody: that folder is
 * guarded against naming stock tables (custody never touches stock), and the delivery steps read stock_movements.
 *
 * Merges, for ONE asset, every row that says who held it, where it was and who decided what:
 *   - `checkouts`                  (ledger: requested / checked out / checked in / rejected / checkin requested)
 *   - approval decisions           (`checkouts.approved_*`, rejections; S24)
 *   - acceptance requests/decisions (`acceptance_requests`, `acceptance_decisions`; S30/S31)
 *   - custody episodes and events  (`asset_custody`, `asset_custody_events`)
 *   - receiving                    (a custody episode / `received` event opened from a ticket, receiveEquipment.ts)
 *   - delivery                     (`stock_movements` consume of the asset's stock unit; checkouts with source 'delivery')
 *   - staging                      (`project_staging_lines`; checkouts with source 'staging')
 * into one ordered list. It only reads. Every query is tenant-scoped through `tenantDb`.
 *
 * Ordering (deterministic): `occurred_at` ascending, then SOURCE_RANK of the entry's `source`
 * (approval < checkout < acceptance < receiving < custody < delivery < staging), then `ref.id`, then
 * `entry_id`. The rank makes "approved" precede the "checked out" it caused when both carry the same
 * instant (approval stamps `checked_out_at = approved_at`).
 *
 * Weak or missing links, handled here:
 *   - approving a request resets `checkouts.checked_out_at` to the approval time, so the original request
 *     instant of an approved request is not stored: no `checkout_requested` entry is emitted for it, and the
 *     requester is named on the approval entry instead. Pending and rejected requests do have the instant.
 *   - a rejection is stamped on `checked_in_at` / `checked_in_by`, so it is emitted as `checkout_rejected`, not a check-in.
 *   - `checkin_requested_*` is cleared when the checkout closes: only an open request is visible.
 *   - a cancelled acceptance request has only `updated_at` as its time.
 *   - acceptance links to a checkout through `checkouts.acceptance_request_id` (what S31's decision handler uses)
 *     and, for requests that were replaced, `acceptance_requests.subject_kind='checkout'` + `subject_id`.
 *   - rows with no usable timestamp (staging stages never reached) are skipped, never faked.
 *   - `asset_history` is NOT read: custody and checkout steps already have first-class rows, so it would duplicate them.
 */

export const CUSTODY_HISTORY_SOURCES = [
  'approval',
  'checkout',
  'acceptance',
  'receiving',
  'custody',
  'delivery',
  'staging',
] as const;
export type CustodyHistorySource = (typeof CUSTODY_HISTORY_SOURCES)[number];

export interface CustodyHistoryEntry {
  /** Stable across requests: `<table>:<row id>:<phase>`. */
  entry_id: string;
  /** ISO-8601 instant. */
  occurred_at: string;
  source: CustodyHistorySource;
  kind: CustodyHistoryKind;
  /** Display name of the user (or signer) who did it; never an id. */
  actor: string | null;
  /** Display name of the holder / recipient / counterparty, with its kind when it is a checkout holder. */
  holder: string | null;
  holder_kind: string | null;
  /** Display name of the location involved. */
  location: string | null;
  ticket_number: string | null;
  note: string | null;
  /** One-line English description built from the fields above. The UI localises by `kind` and uses the fields. */
  summary: string;
  /** The source row this entry was derived from. */
  ref: { type: string; id: string };
}

export interface CustodyHistory {
  entries: CustodyHistoryEntry[];
}

type Row = Record<string, any>;

const SOURCE_RANK: Record<CustodyHistorySource, number> = Object.fromEntries(
  CUSTODY_HISTORY_SOURCES.map((s, i) => [s, i])
) as Record<CustodyHistorySource, number>;

export function compareCustodyHistoryEntries(a: CustodyHistoryEntry, b: CustodyHistoryEntry): number {
  const ta = Date.parse(a.occurred_at);
  const tb = Date.parse(b.occurred_at);
  if (ta !== tb) return ta - tb;
  if (SOURCE_RANK[a.source] !== SOURCE_RANK[b.source]) return SOURCE_RANK[a.source] - SOURCE_RANK[b.source];
  if (a.ref.id !== b.ref.id) return a.ref.id < b.ref.id ? -1 : 1;
  return a.entry_id < b.entry_id ? -1 : a.entry_id > b.entry_id ? 1 : 0;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

const uniq = (ids: Array<unknown>): string[] =>
  Array.from(new Set(ids.filter((v): v is string => typeof v === 'string' && v.length > 0)));

const DEPLOYMENT_SOURCES = new Set(['receiving', 'delivery', 'staging']);

function summarize(
  kind: CustodyHistoryKind,
  parts: { holder?: string | null; location?: string | null; actor?: string | null; ticket_number?: string | null },
): string {
  const bits = [KIND_TEXT[kind]];
  if (parts.holder) bits.push(`${kind === 'checked_in' ? 'from' : 'to'} ${parts.holder}`);
  if (parts.location) bits.push(`at ${parts.location}`);
  if (parts.ticket_number) bits.push(`(ticket ${parts.ticket_number})`);
  if (parts.actor) bits.push(`by ${parts.actor}`);
  return bits.join(' ');
}

interface Lookups {
  users: Map<string, string>;
  contacts: Map<string, string>;
  locations: Map<string, string>; // stock_locations
  clientLocations: Map<string, string>;
  assets: Map<string, string>; // only assets the viewer may read
  clients: Map<string, string>;
  tickets: Map<string, string>;
}

function holderName(lookups: Lookups, kind: string | null, id: string | null): string | null {
  if (!kind || !id) return null;
  switch (kind) {
    case 'contact':
      return lookups.contacts.get(id) ?? null;
    case 'user':
      return lookups.users.get(id) ?? null;
    case 'location':
      return lookups.clientLocations.get(id) ?? lookups.locations.get(id) ?? null;
    case 'asset':
      return lookups.assets.get(id) ?? null;
    case 'client':
      return lookups.clients.get(id) ?? null;
    default:
      return null;
  }
}

export async function getCustodyHistory(
  knex: Knex | Knex.Transaction,
  tenant: string,
  authContext: AssetReadAuthorizationContext,
  assetId: string,
): Promise<CustodyHistory> {
  const db = tenantDb(knex, tenant);

  const [checkouts, episodes, events, units, stagingByAsset] = await Promise.all([
    db.table('checkouts').where({ item_kind: 'asset', item_id: assetId }).select('*') as Promise<Row[]>,
    db.table('asset_custody').where({ asset_id: assetId }).select('*') as Promise<Row[]>,
    db.table('asset_custody_events').where({ asset_id: assetId }).select('*') as Promise<Row[]>,
    db.table('stock_units').where({ asset_id: assetId }).select('unit_id') as Promise<Row[]>,
    db.table('project_staging_lines').where({ asset_id: assetId }).select('*') as Promise<Row[]>,
  ]);
  const assetRow = (await db.table('assets').where({ asset_id: assetId }).first('stock_unit_id')) as Row | undefined;
  const unitIds = uniq([...units.map((u) => u.unit_id), assetRow?.stock_unit_id]);

  const [movements, stagingByUnit] = unitIds.length
    ? await Promise.all([
        db.table('stock_movements').whereIn('unit_id', unitIds).where({ movement_type: 'consume' }).select('*') as Promise<Row[]>,
        db.table('project_staging_lines').whereIn('unit_id', unitIds).select('*') as Promise<Row[]>,
      ])
    : [[] as Row[], [] as Row[]];
  const staging = Array.from(new Map([...stagingByAsset, ...stagingByUnit].map((r) => [r.staging_line_id, r])).values());

  // Acceptance: the checkout's own pointer, plus any request addressed to one of this asset's checkouts.
  const checkoutIds = checkouts.map((c) => c.checkout_id);
  const pointerIds = uniq(checkouts.map((c) => c.acceptance_request_id));
  const requests: Row[] =
    checkoutIds.length || pointerIds.length
      ? await db
          .table('acceptance_requests')
          .where((qb: Knex.QueryBuilder) => {
            if (checkoutIds.length) {
              qb.where((inner) => inner.where({ subject_kind: 'checkout' }).whereIn('subject_id', checkoutIds));
            }
            if (pointerIds.length) qb.orWhereIn('request_id', pointerIds);
          })
          .select('*')
      : [];
  const decisions: Row[] = requests.length
    ? await db.table('acceptance_decisions').whereIn('request_id', requests.map((r) => r.request_id)).select('*')
    : [];

  // ---- name lookups (one query per kind) ----
  const userIds = uniq([
    ...checkouts.flatMap((c) => [c.checked_out_by, c.checked_in_by, c.requested_by, c.approved_by, c.checkin_requested_by]),
    ...episodes.flatMap((e) => [e.opened_by, e.closed_by, e.holder_user_id]),
    ...events.flatMap((e) => [e.actor_user_id, e.from_holder_user_id, e.to_holder_user_id]),
    ...requests.map((r) => r.created_by),
    ...decisions.map((d) => d.actor_user_id),
    ...movements.map((m) => m.performed_by),
    ...staging.flatMap((s) => [s.reserved_by, s.staged_by, s.installed_by, s.released_by]),
  ]);
  const holderIds = (kind: string) => uniq(checkouts.filter((c) => c.holder_kind === kind).map((c) => c.holder_id));
  const contactIds = uniq([
    ...holderIds('contact'),
    ...requests.map((r) => r.contact_id),
    ...decisions.map((d) => d.contact_id),
  ]);
  const stockLocationIds = uniq([
    ...checkouts.map((c) => c.origin_stock_location_id),
    ...episodes.map((e) => e.location_id),
    ...events.flatMap((e) => [e.from_location_id, e.to_location_id]),
    ...movements.flatMap((m) => [m.from_location_id, m.to_location_id]),
    ...staging.map((s) => s.reserved_location_id),
  ]);
  const clientLocationIds = holderIds('location');
  const assetHolderIds = holderIds('asset');
  const clientIds = holderIds('client');
  const ticketIds = uniq(episodes.map((e) => e.ticket_id));

  const [userRows, contactRows, locRows, clientLocRows, assetRows, clientRows, ticketRows] = await Promise.all([
    userIds.length ? db.table('users').whereIn('user_id', userIds).select('user_id', 'first_name', 'last_name', 'username') : [],
    contactIds.length ? db.table('contacts').whereIn('contact_name_id', contactIds).select('contact_name_id', 'full_name') : [],
    stockLocationIds.length ? db.table('stock_locations').whereIn('location_id', stockLocationIds).select('location_id', 'name') : [],
    clientLocationIds.length ? db.table('client_locations').whereIn('location_id', clientLocationIds).select('location_id', 'location_name') : [],
    assetHolderIds.length ? db.table('assets').whereIn('asset_id', assetHolderIds).select('asset_id', 'name', 'asset_tag', 'client_id') : [],
    clientIds.length ? db.table('clients').whereIn('client_id', clientIds).select('client_id', 'client_name') : [],
    ticketIds.length ? db.table('tickets').whereIn('ticket_id', ticketIds).select('ticket_id', 'ticket_number') : [],
  ]) as Row[][];

  const lookups: Lookups = {
    users: new Map(
      userRows.map((u) => [
        u.user_id,
        text([u.first_name, u.last_name].filter(Boolean).join(' ')) ?? text(u.username) ?? 'Unknown user',
      ])
    ),
    contacts: new Map(contactRows.flatMap((c) => (text(c.full_name) ? [[c.contact_name_id, text(c.full_name)!] as [string, string]] : []))),
    locations: new Map(locRows.flatMap((l) => (text(l.name) ? [[l.location_id, text(l.name)!] as [string, string]] : []))),
    clientLocations: new Map(clientLocRows.flatMap((l) => (text(l.location_name) ? [[l.location_id, text(l.location_name)!] as [string, string]] : []))),
    assets: new Map(),
    clients: new Map(clientRows.flatMap((c) => (text(c.client_name) ? [[c.client_id, text(c.client_name)!] as [string, string]] : []))),
    tickets: new Map(ticketRows.map((t) => [t.ticket_id, String(t.ticket_number)])),
  };
  // A holder asset is another record: show its name only when the viewer may read it.
  for (const a of assetRows) {
    if (await isAssetReadAllowed(knex, tenant, authContext, { asset_id: a.asset_id, client_id: a.client_id ?? null })) {
      const name = text(a.name) ?? text(a.asset_tag);
      if (name) lookups.assets.set(a.asset_id, name);
    }
  }

  const userName = (id: unknown) => (typeof id === 'string' ? lookups.users.get(id) ?? null : null);
  const locName = (id: unknown) => (typeof id === 'string' ? lookups.locations.get(id) ?? null : null);

  const entries: CustodyHistoryEntry[] = [];
  const push = (
    entry: Omit<CustodyHistoryEntry, 'summary' | 'holder_kind' | 'ticket_number' | 'location' | 'holder' | 'note' | 'actor'> &
      Partial<Pick<CustodyHistoryEntry, 'holder_kind' | 'ticket_number' | 'location' | 'holder' | 'note' | 'actor'>>,
  ) => {
    const at = iso(entry.occurred_at);
    if (!at) return; // never fake a time
    const full = {
      holder_kind: null,
      ticket_number: null,
      location: null,
      holder: null,
      note: null,
      actor: null,
      ...entry,
      occurred_at: at,
    };
    entries.push({ ...full, summary: summarize(entry.kind, full) });
  };

  // ---- checkouts, approvals ----
  const requestById = new Map(requests.map((r) => [r.request_id, r]));
  for (const c of checkouts) {
    const holder = holderName(lookups, c.holder_kind, c.holder_id);
    const checkoutSource: CustodyHistorySource = DEPLOYMENT_SOURCES.has(c.source) ? (c.source as CustodyHistorySource) : 'checkout';
    const base = { holder, holder_kind: c.holder_kind as string, location: locName(c.origin_stock_location_id) };
    const ref = { type: 'checkouts', id: c.checkout_id as string };

    if (c.state === 'requested' || c.state === 'rejected') {
      push({
        entry_id: `checkouts:${c.checkout_id}:requested`, occurred_at: c.checked_out_at, source: 'checkout',
        kind: 'checkout_requested', actor: userName(c.requested_by), note: text(c.checkout_note), ref, ...base,
      });
    }
    if (c.state === 'rejected') {
      push({
        entry_id: `checkouts:${c.checkout_id}:rejected`, occurred_at: c.checked_in_at, source: 'approval',
        kind: 'checkout_rejected', actor: userName(c.checked_in_by), note: text(c.rejection_note), ref, ...base,
      });
      continue;
    }
    if (c.state === 'requested') continue;

    if (c.approved_at) {
      const requester = userName(c.requested_by);
      push({
        entry_id: `checkouts:${c.checkout_id}:approved`, occurred_at: c.approved_at, source: 'approval',
        kind: 'checkout_approved', actor: userName(c.approved_by),
        note: requester ? `Requested by ${requester}` : null, ref, ...base,
      });
    }
    push({
      entry_id: `checkouts:${c.checkout_id}:out`, occurred_at: c.checked_out_at, source: checkoutSource,
      kind: checkoutSource === 'delivery' || checkoutSource === 'staging' ? 'deployed' : 'checked_out',
      actor: userName(c.checked_out_by), note: text(c.checkout_note), ref, ...base,
    });
    if (c.checkin_requested_at) {
      push({
        entry_id: `checkouts:${c.checkout_id}:checkin_requested`, occurred_at: c.checkin_requested_at, source: 'checkout',
        kind: 'checkin_requested', actor: userName(c.checkin_requested_by), ref, ...base,
      });
    }
    if (c.checked_in_at) {
      push({
        entry_id: `checkouts:${c.checkout_id}:in`, occurred_at: c.checked_in_at, source: checkoutSource === 'checkout' ? 'checkout' : checkoutSource,
        kind: 'checked_in', actor: userName(c.checked_in_by), note: text(c.checkin_note), ref, ...base,
      });
    }
  }

  // ---- acceptance ----
  const checkoutByRequest = new Map<string, Row>();
  for (const c of checkouts) if (c.acceptance_request_id) checkoutByRequest.set(c.acceptance_request_id, c);
  const checkoutById = new Map(checkouts.map((c) => [c.checkout_id, c]));
  const acceptanceHolder = (request: Row) => {
    const checkout = checkoutByRequest.get(request.request_id) ?? checkoutById.get(request.subject_id);
    const viaRecipient = request.contact_id ? lookups.contacts.get(request.contact_id) : userName(request.user_id);
    return {
      holder: viaRecipient ?? (checkout ? holderName(lookups, checkout.holder_kind, checkout.holder_id) : null),
      holder_kind: request.contact_id ? 'contact' : request.user_id ? 'user' : null,
    };
  };
  for (const r of requests) {
    const ref = { type: 'acceptance_requests', id: r.request_id as string };
    const who = acceptanceHolder(r);
    push({
      entry_id: `acceptance_requests:${r.request_id}:requested`, occurred_at: r.created_at, source: 'acceptance',
      kind: 'acceptance_requested', actor: userName(r.created_by), ref, ...who,
    });
    if (r.state === 'cancelled') {
      push({
        entry_id: `acceptance_requests:${r.request_id}:cancelled`, occurred_at: r.updated_at, source: 'acceptance',
        kind: 'acceptance_cancelled', ref, ...who,
      });
    }
  }
  for (const d of decisions) {
    const request = requestById.get(d.request_id);
    if (!request) continue;
    const who = acceptanceHolder(request);
    push({
      entry_id: `acceptance_decisions:${d.decision_id}:decided`, occurred_at: d.decided_at, source: 'acceptance',
      kind: d.decision === 'accepted' ? 'acceptance_accepted' : 'acceptance_declined',
      actor: userName(d.actor_user_id) ?? text(d.signer_name) ?? (d.contact_id ? lookups.contacts.get(d.contact_id) ?? null : null),
      note: text(d.comment), ref: { type: 'acceptance_decisions', id: d.decision_id as string }, ...who,
    });
  }

  // ---- custody episodes and events (receiving = an episode opened from a ticket) ----
  const episodeById = new Map(episodes.map((e) => [e.custody_id, e]));
  const episodesWithReceivedEvent = new Set(events.filter((e) => e.event_type === 'received').map((e) => e.custody_id));
  const ticketNo = (episode: Row | undefined) => (episode?.ticket_id ? lookups.tickets.get(episode.ticket_id) ?? null : null);
  for (const e of episodes) {
    const ref = { type: 'asset_custody', id: e.custody_id as string };
    const receiving = Boolean(e.ticket_id);
    if (!episodesWithReceivedEvent.has(e.custody_id)) {
      push({
        entry_id: `asset_custody:${e.custody_id}:opened`, occurred_at: e.opened_at, source: receiving ? 'receiving' : 'custody',
        kind: receiving ? 'received' : 'custody_opened', actor: userName(e.opened_by),
        holder: userName(e.holder_user_id), holder_kind: e.holder_user_id ? 'user' : null,
        location: locName(e.location_id), ticket_number: ticketNo(e), ref,
      });
    }
    if (e.closed_at) {
      push({
        entry_id: `asset_custody:${e.custody_id}:closed`, occurred_at: e.closed_at, source: 'custody',
        kind: 'custody_closed', actor: userName(e.closed_by), location: locName(e.location_id),
        ticket_number: ticketNo(e), note: text(e.close_reason)?.replace(/_/g, ' ') ?? null, ref,
      });
    }
  }
  const EVENT_KIND: Record<string, CustodyHistoryKind> = {
    received: 'received', moved: 'custody_moved', handed_off: 'custody_handed_off',
    shipped: 'custody_shipped', returned: 'custody_returned',
  };
  for (const ev of events) {
    const episode = episodeById.get(ev.custody_id);
    const kind = EVENT_KIND[ev.event_type];
    if (!kind) continue;
    const toHolder = userName(ev.to_holder_user_id);
    push({
      entry_id: `asset_custody_events:${ev.event_id}:event`, occurred_at: ev.occurred_at,
      source: kind === 'received' && episode?.ticket_id ? 'receiving' : 'custody', kind,
      actor: userName(ev.actor_user_id),
      holder: toHolder ?? text(ev.counterparty), holder_kind: toHolder ? 'user' : null,
      location: locName(ev.to_location_id) ?? locName(ev.from_location_id),
      ticket_number: ticketNo(episode), note: text(ev.note),
      ref: { type: 'asset_custody_events', id: ev.event_id as string },
    });
  }

  // ---- delivery ----
  for (const m of movements) {
    push({
      entry_id: `stock_movements:${m.movement_id}:delivered`, occurred_at: m.created_at, source: 'delivery',
      kind: 'delivered', actor: userName(m.performed_by), location: locName(m.from_location_id),
      note: text(m.reason), ref: { type: 'stock_movements', id: m.movement_id as string },
    });
  }

  // ---- staging ----
  for (const s of staging) {
    const ref = { type: 'project_staging_lines', id: s.staging_line_id as string };
    const stages: Array<[string, CustodyHistoryKind, unknown, unknown]> = [
      ['reserved', 'staging_reserved', s.reserved_at, s.reserved_by],
      ['staged', 'staging_staged', s.staged_at, s.staged_by],
      ['installed', 'staging_installed', s.installed_at, s.installed_by],
      ['released', 'staging_released', s.released_at, s.released_by],
    ];
    for (const [phase, kind, at, by] of stages) {
      push({
        entry_id: `project_staging_lines:${s.staging_line_id}:${phase}`, occurred_at: at as string, source: 'staging',
        kind, actor: userName(by), location: phase === 'reserved' ? locName(s.reserved_location_id) : null,
        note: text(s.description), ref,
      });
    }
  }

  entries.sort(compareCustodyHistoryEntries);
  return { entries };
}
