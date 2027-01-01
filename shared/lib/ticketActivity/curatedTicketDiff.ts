/**
 * Curated ticket diff helper.
 *
 * Produces a structured `changes` object for ticket update activity rows.
 *
 * Why curated rather than column-wide?
 *  - V1 surfaces a user-meaningful operational timeline. Raw column-level
 *    diffs (e.g., `updated_at`, denormalized flags, attributes blob) would
 *    create noise and leak implementation details into UI history.
 *  - The curated list is centralized in `CURATED_TICKET_FIELDS` so future
 *    audit-worthy fields can be added in one place.
 *
 * No-op behavior:
 *  - Fields whose old and new values are deeply equal do not appear in the
 *    output. An update that touches only no-op fields therefore returns an
 *    empty object, which callers should treat as "no activity row needed".
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import {
  CURATED_TICKET_FIELDS,
  type CuratedTicketField,
  type TicketActivityChanges,
  type TicketActivityFieldChange,
} from './types';

type TicketLike = Record<string, unknown>;

function normalizeDateValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) {
    // Many ticket date columns come back as ISO strings already; keep as-is.
    return value;
  }
  return value;
}

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

export interface LabelResolutionMap {
  status?: Map<string, string>;
  priority?: Map<string, string>;
  user?: Map<string, string>;
  team?: Map<string, string>;
  board?: Map<string, string>;
  category?: Map<string, string>;
  client?: Map<string, string>;
  contact?: Map<string, string>;
  location?: Map<string, string>;
  ticket?: Map<string, string>;
  billingProfile?: Map<string, string>;
  contactGroup?: Map<string, string>;
}

function parseAttributes(raw: unknown): Record<string, unknown> | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * `description` is `attributes.description`. Only that key is compared: every other key (the
 * `watch_list` mirror in particular) is bookkeeping and stays out of the timeline.
 */
function descriptionChanged(current: TicketLike, update: TicketLike): boolean {
  if (!Object.prototype.hasOwnProperty.call(update, 'attributes')) return false;
  const next = parseAttributes(update.attributes);
  if (!next) return false;
  const previous = parseAttributes(current.attributes);
  return !isDeepEqual(previous?.description ?? null, next.description ?? null);
}

function labelFor(map: Map<string, string> | undefined, id: unknown): string | null {
  if (!map || id == null) return null;
  if (typeof id !== 'string') return null;
  return map.get(id) ?? null;
}

/**
 * Placement columns that are not curated on their own (an edit of just these adds no timeline row), but that a client
 * change records, so the row shows everything the move cleared or replaced.
 */
const CLIENT_CHANGE_FIELDS = ['location_id', 'billing_profile_id'] as const;

/**
 * Build a structured curated diff between current and proposed ticket state.
 *
 * @param current The current ticket row, e.g., fetched via `.first()`.
 * @param update  The validated update payload. Only keys present in this
 *                object are considered (an undefined value means "not being
 *                updated"; an explicit null means "set to null").
 * @param labels  Optional label resolution map. When provided, the result
 *                includes oldLabel/newLabel hints so the UI does not need to
 *                resolve IDs at render time.
 */
export function buildCuratedTicketDiff(
  current: TicketLike | null | undefined,
  update: TicketLike,
  labels?: LabelResolutionMap,
): TicketActivityChanges {
  if (!current) return {};
  const changes: TicketActivityChanges = {};

  for (const field of CURATED_TICKET_FIELDS) {
    if (field === 'description') {
      // Record that it changed, never the text (old or new).
      if (descriptionChanged(current, update)) {
        changes.description = { old: null, new: null, redacted: true };
      }
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(update, field)) continue;
    const oldValueRaw = (current as Record<string, unknown>)[field];
    const newValueRaw = (update as Record<string, unknown>)[field];

    const oldValue =
      field === 'due_date' || field === 'closed_at'
        ? normalizeDateValue(oldValueRaw)
        : oldValueRaw;
    const newValue =
      field === 'due_date' || field === 'closed_at'
        ? normalizeDateValue(newValueRaw)
        : newValueRaw;

    if (isDeepEqual(oldValue, newValue)) continue;

    const entry: TicketActivityFieldChange = { old: oldValue ?? null, new: newValue ?? null };

    switch (field as CuratedTicketField) {
      case 'status_id':
        entry.oldLabel = labelFor(labels?.status, oldValue);
        entry.newLabel = labelFor(labels?.status, newValue);
        break;
      case 'priority_id':
        entry.oldLabel = labelFor(labels?.priority, oldValue);
        entry.newLabel = labelFor(labels?.priority, newValue);
        break;
      case 'assigned_to':
      case 'closed_by':
        entry.oldLabel = labelFor(labels?.user, oldValue);
        entry.newLabel = labelFor(labels?.user, newValue);
        break;
      case 'assigned_team_id':
        entry.oldLabel = labelFor(labels?.team, oldValue);
        entry.newLabel = labelFor(labels?.team, newValue);
        break;
      case 'board_id':
        entry.oldLabel = labelFor(labels?.board, oldValue);
        entry.newLabel = labelFor(labels?.board, newValue);
        break;
      case 'category_id':
      case 'subcategory_id':
        entry.oldLabel = labelFor(labels?.category, oldValue);
        entry.newLabel = labelFor(labels?.category, newValue);
        break;
      case 'client_id':
        entry.oldLabel = labelFor(labels?.client, oldValue);
        entry.newLabel = labelFor(labels?.client, newValue);
        break;
      case 'contact_name_id':
        entry.oldLabel = labelFor(labels?.contact, oldValue);
        entry.newLabel = labelFor(labels?.contact, newValue);
        break;
      case 'location_id':
        entry.oldLabel = labelFor(labels?.location, oldValue);
        entry.newLabel = labelFor(labels?.location, newValue);
        break;
      case 'master_ticket_id':
        entry.oldLabel = labelFor(labels?.ticket, oldValue);
        entry.newLabel = labelFor(labels?.ticket, newValue);
        break;
      case 'contact_group_id':
        entry.oldLabel = labelFor(labels?.contactGroup, oldValue);
        entry.newLabel = labelFor(labels?.contactGroup, newValue);
        break;
      default:
        break;
    }

    changes[field] = entry;
  }

  if (changes.client_id) {
    for (const field of CLIENT_CHANGE_FIELDS) {
      const oldValue = current[field] ?? null;
      if (update[field] === undefined || isDeepEqual(oldValue, update[field])) continue;
      const names = field === 'location_id' ? labels?.location : labels?.billingProfile;
      changes[field] = {
        old: oldValue,
        new: update[field],
        oldLabel: labelFor(names, oldValue),
        newLabel: labelFor(names, update[field]),
      };
    }
  }

  return changes;
}

/** Order-independent JSON, so two equal jsonb values never read as different. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function columnValueEqual(a: unknown, b: unknown): boolean {
  const left = a instanceof Date ? a.toISOString() : a;
  const right = b instanceof Date ? b.toISOString() : b;
  if (left == null || right == null) return left == null && right == null;
  // `attributes` comes back parsed from jsonb but may be written as a string.
  const parse = (v: unknown) => {
    if (typeof v !== 'string') return v;
    const t = v.trim();
    if (!(t.startsWith('{') || t.startsWith('['))) return v;
    try { return JSON.parse(t); } catch { return v; }
  };
  return stableJson(parse(left)) === stableJson(parse(right));
}

/**
 * The columns of `patch` whose value really differs from `before`, using the same equality as the
 * curated diff (dates compared as ISO instants, null and undefined equal). `updated_at` and
 * `updated_by` are the stamp, never a change. Used by the small writer to tell a no-op from a write.
 */
export function changedPatchColumns(
  before: TicketLike | null | undefined,
  patch: TicketLike,
): string[] {
  if (!before) return Object.keys(patch);
  return Object.keys(patch).filter((key) => {
    if (key === 'updated_at' || key === 'updated_by' || patch[key] === undefined) return false;
    return !columnValueEqual(before[key], patch[key]);
  });
}

export function hasCuratedChanges(changes: TicketActivityChanges | undefined): boolean {
  if (!changes) return false;
  return Object.keys(changes).length > 0;
}

/** A location reads as its name, or its address when it has none. Never its ID. */
async function resolveLocationLabels(
  knex: Knex | Knex.Transaction,
  tenant: string,
  ids: string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  try {
    const rows = await tenantDb(knex, tenant)
      .table('client_locations')
      .whereIn('location_id', ids)
      .select('location_id', 'location_name', 'address_line1', 'city', 'state_province');
    for (const row of rows as Array<Record<string, unknown>>) {
      const name = typeof row.location_name === 'string' ? row.location_name.trim() : '';
      const address = [row.address_line1, row.city, row.state_province]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .map((part) => part.trim())
        .join(', ');
      const label = name || address;
      if (typeof row.location_id === 'string' && label) map.set(row.location_id, label);
    }
  } catch (err) {
    console.warn('[ticketActivity] label resolution failed for client_locations', {
      tenant,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return map;
}

/**
 * Convenience: derive a curated diff and asynchronously resolve labels for
 * the IDs that appear in the diff. Label lookups are best-effort.
 */
export async function buildCuratedTicketDiffWithLabels(
  knex: Knex | Knex.Transaction,
  tenant: string,
  current: TicketLike | null | undefined,
  update: TicketLike,
): Promise<TicketActivityChanges> {
  const naked = buildCuratedTicketDiff(current, update);
  if (!hasCuratedChanges(naked)) return naked;

  const labels: LabelResolutionMap = {};

  const collect = (field: CuratedTicketField | (typeof CLIENT_CHANGE_FIELDS)[number]): string[] => {
    const entry = naked[field];
    if (!entry) return [];
    const ids: string[] = [];
    if (typeof entry.old === 'string') ids.push(entry.old);
    if (typeof entry.new === 'string') ids.push(entry.new);
    return ids;
  };

  const tryResolve = async <T extends Record<string, unknown>>(
    table: string,
    idColumn: string,
    labelColumn: string,
    ids: string[],
    fallbackColumn?: string,
  ): Promise<Map<string, string>> => {
    if (ids.length === 0) return new Map();
    try {
      const rows = await tenantDb(knex as Knex | Knex.Transaction, tenant)
        .table<T>(table)
        .whereIn(idColumn, ids)
        .select(idColumn, labelColumn, ...(fallbackColumn ? [fallbackColumn] : []));
      const map = new Map<string, string>();
      for (const row of rows as T[]) {
        const id = row[idColumn];
        const label = row[labelColumn] || (fallbackColumn ? row[fallbackColumn] : null);
        if (typeof id === 'string' && typeof label === 'string') {
          map.set(id, label);
        }
      }
      return map;
    } catch (err) {
      console.warn(`[ticketActivity] label resolution failed for ${table}`, {
        tenant,
        error: err instanceof Error ? err.message : String(err),
      });
      return new Map();
    }
  };

  const [statuses, priorities, users, teams, boards, categories, clients, contacts, locations, tickets, billingProfiles, contactGroups] = await Promise.all([
    tryResolve('statuses', 'status_id', 'name', collect('status_id')),
    tryResolve('priorities', 'priority_id', 'priority_name', collect('priority_id')),
    tryResolve('users', 'user_id', 'first_name', [
      ...collect('assigned_to'),
      ...collect('closed_by'),
    ]),
    tryResolve('teams', 'team_id', 'team_name', collect('assigned_team_id')),
    tryResolve('boards', 'board_id', 'board_name', collect('board_id')),
    tryResolve('categories', 'category_id', 'category_name', [
      ...collect('category_id'),
      ...collect('subcategory_id'),
    ]),
    tryResolve('clients', 'client_id', 'client_name', collect('client_id')),
    tryResolve('contacts', 'contact_name_id', 'full_name', collect('contact_name_id')),
    resolveLocationLabels(knex, tenant, collect('location_id')),
    // A bundle master reads as its ticket number, never its ID.
    tryResolve('tickets', 'ticket_id', 'ticket_number', collect('master_ticket_id')),
    tryResolve('client_billing_profiles', 'billing_profile_id', 'name', collect('billing_profile_id')),
    tryResolve('client_portal_visibility_groups', 'group_id', 'name', collect('contact_group_id')),
  ]);

  labels.status = statuses;
  labels.priority = priorities;
  labels.user = users;
  labels.team = teams;
  labels.board = boards;
  labels.category = categories;
  labels.client = clients;
  labels.contact = contacts;
  labels.location = locations;
  labels.ticket = tickets;
  labels.billingProfile = billingProfiles;
  labels.contactGroup = contactGroups;

  return buildCuratedTicketDiff(current, update, labels);
}

/**
 * The client, contact, location and billing profile changes of a write that moves a ticket to another client, for a
 * writer that builds the rest of its activity diff itself. Empty, and no statement, when the client is unchanged.
 */
export async function buildClientChangeDiff(
  knex: Knex | Knex.Transaction,
  tenant: string,
  current: TicketLike,
  update: TicketLike,
): Promise<TicketActivityChanges> {
  if (update.client_id === undefined || update.client_id === current.client_id) return {};
  const placement: TicketLike = {};
  for (const field of ['client_id', 'contact_name_id', ...CLIENT_CHANGE_FIELDS]) {
    if (update[field] !== undefined) placement[field] = update[field];
  }
  return buildCuratedTicketDiffWithLabels(knex, tenant, current, placement);
}
