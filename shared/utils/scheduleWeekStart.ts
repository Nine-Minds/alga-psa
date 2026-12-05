import type { Knex } from 'knex';
import { runWithTenant, tenantDb, type TenantDb } from '@alga-psa/db';
import type { IRecurrencePattern } from '@alga-psa/types';

type EntryWithPattern = {
  entry_id: string;
  is_recurring?: boolean | null;
  recurrence_pattern?: IRecurrencePattern | string | null;
};
type TenantEntryWithPattern = EntryWithPattern & { tenant: string };
// A missing key uses the local rule. Null means the mapped rule could not be read.
type WeekStartResolver = (db: Knex, tenant: string, entryIds: string[], signal?: AbortSignal) => Promise<ReadonlyMap<string, number | null>>;

// Next.js can bundle the calendar subscriber and schedule actions separately.
const key = Symbol.for('alga.scheduleWeekStartResolver');
const registry = globalThis as unknown as Record<symbol, WeekStartResolver | undefined>;

export function registerScheduleWeekStartResolver(resolver?: WeekStartResolver): void {
  registry[key] = resolver;
}

function legacyWeeklyPattern(entry: EntryWithPattern): IRecurrencePattern | undefined {
  if (entry.is_recurring === false || entry.is_recurring === null) return;
  try {
    const stored = entry.recurrence_pattern;
    const pattern = typeof stored === 'string' ? JSON.parse(stored) : stored;
    if (pattern?.frequency === 'weekly' && pattern.weekStartsOn == null) return pattern;
  } catch {
    return;
  }
}

/** Values indicate whether at least one Outlook provider can attempt recovery. */
export async function unresolvedOutlookWeekStarts(db: TenantDb, entries: TenantEntryWithPattern[]): Promise<Map<string, Map<string, boolean>>> {
  const candidates = entries.filter(legacyWeeklyPattern);
  const unresolved = new Map<string, Map<string, boolean>>();
  // Read schedule entries and mappings separately. Some Citus deployments have
  // colocated schedule rows and coordinator-local calendar tables.
  const pageSize = 500;
  for (let offset = 0; offset < candidates.length; offset += pageSize) {
    const keys = candidates.slice(offset, offset + pageSize).map(({ tenant, entry_id }) => [tenant, entry_id]);
    const mappings = db.unscoped('calendar_event_mappings as mapping', 'look up Outlook mappings for selected tenant and entry pairs');
    db.tenantJoin(mappings, 'calendar_providers as outlook', 'outlook.id', 'mapping.calendar_provider_id');
    const rows = await mappings.where('outlook.provider_type', 'microsoft')
      .whereIn(['mapping.tenant', 'mapping.schedule_entry_id'], keys)
      .distinct('mapping.tenant', 'mapping.schedule_entry_id', 'outlook.is_active');
    for (const { tenant, schedule_entry_id, is_active } of rows) {
      const entriesForTenant = unresolved.get(tenant) ?? new Map<string, boolean>();
      entriesForTenant.set(schedule_entry_id, Boolean(is_active || entriesForTenant.get(schedule_entry_id)));
      unresolved.set(tenant, entriesForTenant);
    }
  }
  return unresolved;
}

export async function resolveScheduleWeekStarts<T extends EntryWithPattern>(db: Knex, tenant: string, entries: T[], signal?: AbortSignal): Promise<T[]> {
  const resolve = registry[key];
  if (!resolve) return entries;

  const legacy = new Map<string, IRecurrencePattern>();
  for (const entry of entries) {
    const pattern = legacyWeeklyPattern(entry);
    if (pattern) legacy.set(entry.entry_id, pattern);
  }
  if (!legacy.size) return entries;

  const weekStarts = await runWithTenant(tenant, () => resolve(db, tenant, [...legacy.keys()], signal));
  const resolved: T[] = [];
  for (const entry of entries) {
    const pattern = legacy.get(entry.entry_id);
    const weekStartsOn = weekStarts.get(entry.entry_id);
    if (weekStartsOn === null) continue;
    if (!pattern || weekStartsOn === undefined) {
      resolved.push(entry);
      continue;
    }

    const recurrence_pattern = { ...pattern, weekStartsOn };
    // The recovery task persists the rule. In-transaction callers only need
    // the effective pattern for the operation they already own.
    if (!db.isTransaction) {
      const updated = await tenantDb(db, tenant).table('schedule_entries')
        .where({ entry_id: entry.entry_id, is_recurring: true })
        .whereRaw('recurrence_pattern = ?::jsonb', [JSON.stringify(pattern)])
        .update({ recurrence_pattern: JSON.stringify(recurrence_pattern) });
      if (updated === 0) continue;
    }
    resolved.push({ ...entry, recurrence_pattern });
  }
  return resolved;
}
