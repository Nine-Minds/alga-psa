import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import type { IRecurrencePattern } from '@alga-psa/types';

type EntryWithPattern = {
  entry_id: string;
  is_recurring?: boolean | null;
  recurrence_pattern?: IRecurrencePattern | string | null;
};
// A missing key uses the local rule. Null means the mapped rule could not be read.
type WeekStartResolver = (db: Knex, tenant: string, entryIds: string[]) => Promise<ReadonlyMap<string, number | null>>;

// Next.js can bundle the calendar subscriber and schedule actions separately.
const key = Symbol.for('alga.scheduleWeekStartResolver');
const registry = globalThis as unknown as Record<symbol, WeekStartResolver | undefined>;

export function registerScheduleWeekStartResolver(resolver?: WeekStartResolver): void {
  registry[key] = resolver;
}

export async function resolveScheduleWeekStarts<T extends EntryWithPattern>(db: Knex, tenant: string, entries: T[]): Promise<T[]> {
  const resolve = registry[key];
  if (!resolve) return entries;

  const legacy = new Map<string, IRecurrencePattern>();
  for (const entry of entries) {
    if (entry.is_recurring === false || entry.is_recurring === null) continue;
    const stored = entry.recurrence_pattern;
    // PostgreSQL returns recurrence_pattern as JSONB. Some older reads pass it as a string.
    let pattern: IRecurrencePattern | null | undefined;
    try {
      pattern = typeof stored === 'string' ? JSON.parse(stored) : stored;
    } catch {
      continue;
    }
    if (pattern?.frequency === 'weekly' && pattern.weekStartsOn == null) legacy.set(entry.entry_id, pattern);
  }
  if (!legacy.size) return entries;

  const weekStarts = await runWithTenant(tenant, () => resolve(db, tenant, [...legacy.keys()]));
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
    // Read and edit transactions can already hold schedule locks. Background
    // callers recover the rule before acquiring locks for occurrence delivery.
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
