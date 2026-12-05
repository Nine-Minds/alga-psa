import type { Knex } from 'knex';
import type { IRecurrencePattern } from '@alga-psa/types';

type EntryWithPattern = { entry_id: string; recurrence_pattern?: IRecurrencePattern | string | null };
type WeekStartResolver = (db: Knex, tenant: string, entryIds: string[]) => Promise<ReadonlyMap<string, number>>;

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

  const weekStarts = await resolve(db, tenant, [...legacy.keys()]);
  return entries.map((entry) => {
    const pattern = legacy.get(entry.entry_id);
    const weekStartsOn = weekStarts.get(entry.entry_id);
    return pattern && weekStartsOn !== undefined
      ? { ...entry, recurrence_pattern: { ...pattern, weekStartsOn } }
      : entry;
  });
}
