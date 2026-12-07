import type { Knex } from 'knex';
import { runWithTenant, tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import type { IRecurrencePattern } from '@alga-psa/types';
import { scheduleRecurrenceAnchorWeekday } from './recurrenceUtils';

type EntryWithPattern = {
  entry_id: string;
  scheduled_start: Date | string;
  is_all_day?: boolean | null;
  is_recurring?: boolean | null;
  recurrence_pattern?: IRecurrencePattern | string | null;
};
type TenantEntryWithPattern = EntryWithPattern & { tenant: string };

export interface ScheduleWeekStartMappingSnapshot {
  id: string;
  schedule_entry_id: string;
  calendar_provider_id: string;
  external_event_id: string;
  sync_direction: string | null;
  updated_at: string;
}

export interface ResolvedScheduleWeekStart {
  weekStartsOn: number;
  mapping?: ScheduleWeekStartMappingSnapshot;
  skippedMappings?: ScheduleWeekStartMappingSnapshot[];
}

export interface ResolveScheduleWeekStartsOptions {
  signal?: AbortSignal;
  /** 'omit' (default) drops unresolved entries for strict mutations; 'keep' retains the local rule for Schedule reads. */
  onUnresolved?: 'omit' | 'keep';
}

// A missing key uses the local rule. Null means the mapped rule could not be read.
type WeekStartResolver = (
  db: Knex,
  tenant: string,
  entryIds: string[],
  signal?: AbortSignal,
) => Promise<ReadonlyMap<string, ResolvedScheduleWeekStart | number | null>>;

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
    const pattern = (typeof stored === 'string' ? JSON.parse(stored) : stored) as IRecurrencePattern | null | undefined;
    if (pattern?.frequency !== 'weekly' || pattern.weekStartsOn != null) return;
    if ((pattern.interval ?? 1) <= 1) return;
    const days = Array.isArray(pattern.daysOfWeek)
      ? [...new Set(pattern.daysOfWeek.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))]
      : [];
    if (days.length === 0) return;
    if (days.length > 1) return pattern;
    const anchorWeekday = scheduleRecurrenceAnchorWeekday({
      scheduled_start: entry.scheduled_start,
      is_all_day: entry.is_all_day,
      recurrence_pattern: pattern,
    });
    if (anchorWeekday === undefined || days[0] !== anchorWeekday) return pattern;
  } catch {
    return;
  }
}

function sameMappingSnapshot(
  a: ScheduleWeekStartMappingSnapshot,
  b: ScheduleWeekStartMappingSnapshot,
): boolean {
  return a.id === b.id
    && a.schedule_entry_id === b.schedule_entry_id
    && a.calendar_provider_id === b.calendar_provider_id
    && a.external_event_id === b.external_event_id
    && (a.sync_direction ?? null) === (b.sync_direction ?? null)
    && a.updated_at === b.updated_at;
}

/**
 * Confirm the mapping read from Graph is still current, its provider is still an
 * active Microsoft calendar, and no higher-priority or newer active Microsoft
 * mapping has superseded it. Queries only calendar tables so Citus deployments
 * with coordinator-local calendar tables never join distributed schedule rows.
 */
async function isMappingSnapshotCurrent(
  trx: Knex,
  tenant: string,
  snapshot: ScheduleWeekStartMappingSnapshot,
  skippedMappings: ScheduleWeekStartMappingSnapshot[] = [],
): Promise<boolean> {
  const owner = tenantDb(trx, tenant);
  const query = owner.table('calendar_event_mappings as mapping')
    .where('mapping.schedule_entry_id', snapshot.schedule_entry_id);
  owner.tenantJoin(query, 'calendar_providers as outlook', 'outlook.id', 'mapping.calendar_provider_id');
  const activeMappings: ScheduleWeekStartMappingSnapshot[] = await query
    .where('outlook.provider_type', 'microsoft')
    .where('outlook.is_active', true)
    .orderByRaw("CASE WHEN mapping.sync_direction = 'from_external' THEN 0 ELSE 1 END")
    .orderBy('mapping.updated_at', 'desc')
    .orderBy('mapping.id', 'asc')
    .forShare('mapping', 'outlook')
    .select(
      'mapping.id',
      'mapping.schedule_entry_id',
      'mapping.calendar_provider_id',
      'mapping.external_event_id',
      'mapping.sync_direction',
      trx.raw('mapping.updated_at::text as updated_at'),
    );
  const index = activeMappings.findIndex((row) => sameMappingSnapshot(row, snapshot));
  if (index === -1) return false;
  for (let i = 0; i < index; i++) {
    if (!skippedMappings.some((skipped) => sameMappingSnapshot(activeMappings[i], skipped))) {
      return false;
    }
  }
  return true;
}

/** Find legacy weekly entries whose active Outlook mapping still needs recovery. */
export async function unresolvedOutlookWeekStarts(db: TenantDb, entries: TenantEntryWithPattern[]): Promise<Map<string, Set<string>>> {
  const candidates = entries.filter(legacyWeeklyPattern);
  const unresolved = new Map<string, Set<string>>();
  // Read schedule entries and mappings separately. Some Citus deployments have
  // colocated schedule rows and coordinator-local calendar tables.
  const pageSize = 500;
  for (let offset = 0; offset < candidates.length; offset += pageSize) {
    const keys = candidates.slice(offset, offset + pageSize).map(({ tenant, entry_id }) => [tenant, entry_id]);
    const mappings = db.unscoped('calendar_event_mappings as mapping', 'look up Outlook mappings for selected tenant and entry pairs');
    db.tenantJoin(mappings, 'calendar_providers as outlook', 'outlook.id', 'mapping.calendar_provider_id');
    const rows = await mappings.where('outlook.provider_type', 'microsoft')
      .where('outlook.is_active', true)
      .whereIn(['mapping.tenant', 'mapping.schedule_entry_id'], keys)
      .distinct('mapping.tenant', 'mapping.schedule_entry_id');
    for (const { tenant, schedule_entry_id } of rows) {
      const entriesForTenant = unresolved.get(tenant) ?? new Set<string>();
      entriesForTenant.add(schedule_entry_id);
      unresolved.set(tenant, entriesForTenant);
    }
  }
  return unresolved;
}

export async function resolveScheduleWeekStarts<T extends EntryWithPattern>(
  db: Knex,
  tenant: string,
  entries: T[],
  options?: ResolveScheduleWeekStartsOptions,
): Promise<T[]> {
  const resolve = registry[key];
  if (!resolve) return entries;

  const legacy = new Map<string, IRecurrencePattern>();
  for (const entry of entries) {
    const pattern = legacyWeeklyPattern(entry);
    if (pattern) legacy.set(entry.entry_id, pattern);
  }
  if (!legacy.size) return entries;

  const keepUnresolved = options?.onUnresolved === 'keep';
  const weekStarts = await runWithTenant(tenant, () => resolve(db, tenant, [...legacy.keys()], options?.signal));
  const resolved: T[] = [];
  for (const entry of entries) {
    const pattern = legacy.get(entry.entry_id);
    const raw = weekStarts.get(entry.entry_id);
    if (raw === null) {
      if (keepUnresolved) resolved.push(entry);
      continue;
    }
    if (!pattern || raw === undefined) {
      resolved.push(entry);
      continue;
    }

    const resolution: ResolvedScheduleWeekStart = typeof raw === 'number' ? { weekStartsOn: raw } : raw;
    const recurrence_pattern = { ...pattern, weekStartsOn: resolution.weekStartsOn };
    // The recovery task persists the rule. In-transaction callers only need
    // the effective pattern for the operation they already own.
    if (!db.isTransaction) {
      const applied = await withTransaction(db, async (trx) => {
        const locked = await tenantDb(trx, tenant).table('schedule_entries')
          .where({ entry_id: entry.entry_id, is_recurring: true })
          .whereRaw('recurrence_pattern = ?::jsonb', [JSON.stringify(pattern)])
          .forUpdate()
          .first('entry_id');
        if (!locked) return false;
        if (resolution.mapping && !await isMappingSnapshotCurrent(trx, tenant, resolution.mapping, resolution.skippedMappings)) {
          return false;
        }
        const updated = await tenantDb(trx, tenant).table('schedule_entries')
          .where({ entry_id: entry.entry_id, is_recurring: true })
          .whereRaw('recurrence_pattern = ?::jsonb', [JSON.stringify(pattern)])
          .update({ recurrence_pattern: JSON.stringify(recurrence_pattern) });
        return updated > 0;
      });
      if (!applied) {
        if (keepUnresolved) resolved.push(entry);
        continue;
      }
    } else if (resolution.mapping && !await isMappingSnapshotCurrent(db, tenant, resolution.mapping, resolution.skippedMappings)) {
      if (keepUnresolved) resolved.push(entry);
      continue;
    }
    resolved.push({ ...entry, recurrence_pattern });
  }
  return resolved;
}
