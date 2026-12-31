import { expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ masters: [] as any[], assignments: [] as any[], requestedLimit: 0, requestedTechnicians: [] as any[], queries: 0, limits: [] as number[] }));
vi.mock('@alga-psa/db', () => {
  function table(name: string) {
    let limit = 10000, eligibility = false;
    const q: any = {
      where(key: any) { if (typeof key === 'function') key.call(q); return q; },
      whereNull: () => q, whereNotNull: () => q, whereBetween: () => q, orWhereBetween: () => q,
      whereIn(_key: any, values: any[]) { if (name.includes('calendar_assignee') && values?.length) state.requestedTechnicians.push(...values); return q; },
      whereExists: () => { eligibility = true; return q; }, whereRaw: () => q, orWhere: () => q, whereNotExists: () => q,
      andWhere: () => q, orderBy: () => q, limit(value: number) { limit = value; state.requestedLimit = value; state.limits.push(value); return q; },
      select() { return q; },
      then(resolve: any, reject: any) {
        state.queries++;
        const rows = name === 'holidays' ? [] : name.startsWith('schedule_entry_assignees') ? state.assignments
          : name === 'schedule_entries' ? state.masters.filter(master => !eligibility || state.assignments.some(assignment =>
            assignment.entry_id === master.entry_id && state.requestedTechnicians.includes(assignment.user_id))) : [];
        return Promise.resolve(rows.slice(0, limit)).then(resolve, reject);
      },
    };
    return q;
  }
  return { tenantDb: () => ({table, subquery: table, tenantJoin: (q: any) => q, tenantWhereColumn: () => {}}), createTenantKnex: async () => ({knex:{}}), withTransaction: async (_db: any, work: any) => work({ raw: () => ({}) }), };
});
// These tests are about bounds and continuation; viewer projection is covered by the DB-backed suites.
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('../src/lib/scheduleReadPipeline', () => ({
  projectScheduleEntriesForViewer: async (_trx: unknown, _tenant: string, _viewer: unknown, entries: unknown[]) => entries,
}));
import {getScheduleActivityEntriesForUser, getScheduleActivityEntriesPageForUser} from '../src/actions/scheduleActivityCore';
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
it('rejects an oversized activity range before querying', async () => {
  state.queries = 0;
  await expect(getScheduleActivityEntriesForUser('tenant-1','user-1',new Date('1970-01-01'),new Date('9999-01-01'))).rejects.toThrow();
  expect(state.queries).toBe(0);
  state.masters = []; state.assignments = [];
  await expect(getScheduleActivityEntriesForUser('tenant-1','user-1',new Date('2025-01-01'),new Date('2026-01-01'))).resolves.toEqual([]);
  expect(state.queries).toBeGreaterThan(0);
});
it('bounds the shared model range before it issues database queries', async () => {
  state.queries = 0; state.masters = [];
  await expect(ScheduleEntry.getAll({}, 'tenant-1', new Date('1970-01-01'), new Date('9999-01-01'))).rejects.toThrow(/366 days/);
  expect(state.queries).toBe(0);
  await expect(ScheduleEntry.getAll({}, 'tenant-1', new Date('2025-01-01'), new Date('2026-01-02'))).resolves.toEqual([]);
  expect(state.queries).toBeGreaterThan(0);
});
it('caps legacy model recurrence work across masters and fails instead of returning a truncated success', async () => {
  state.masters = Array.from({length:400}, (_, i) => ({tenant:'tenant-1',entry_id:`model-${i}`,title:'Visit',
    scheduled_start:new Date('2025-01-01T09:00:00Z'),scheduled_end:new Date('2025-01-01T10:00:00Z'),is_recurring:true,
    recurrence_pattern:{frequency:'daily',interval:1,startDate:'2025-01-01T00:00:00Z'}}));
  state.assignments = state.masters.map(master => ({entry_id:master.entry_id,user_id:'user-1'}));
  state.limits = [];
  await expect(ScheduleEntry.getAll({}, 'tenant-1', new Date('2025-01-01T00:00:00Z'), new Date('2025-02-01T00:00:00Z')))
    .rejects.toThrow(/recurrence exceeds|recurrence work limit/i);
  expect(state.limits).toContain(501);
});
it('filters technicians before expanding recurrence and reports incomplete output', async () => {
  state.requestedLimit = 0; state.requestedTechnicians = [];
  const makeMaster = (i: number) => ({tenant:'tenant-1',entry_id:`master-${i}`,title:'Visit', scheduled_start:new Date('2025-01-01T09:00:00Z'),scheduled_end:new Date('2025-01-01T10:00:00Z'),is_recurring:true,recurrence_pattern:{frequency:'daily',interval:1,startDate:'2025-01-01T00:00:00Z'}});
  state.masters = [...Array.from({length:10}, (_,i) => makeMaster(i)), ...Array.from({length:400}, (_,i) => makeMaster(i + 10))];
  state.assignments = state.masters.slice(0, 10).map(m => ({entry_id:m.entry_id,user_id:'user-1'}));
  const result = await getScheduleActivityEntriesForUser('tenant-1','user-1',new Date('2025-01-01T00:00:00Z'),new Date('2025-02-01T00:00:00Z'));
  expect(result).toHaveLength(310);
  expect(state.requestedLimit).toBe(501);
  expect(state.requestedTechnicians).toContain('user-1');
});

it('projects a final January 1 occurrence into January 3 only while its duration overlaps', async () => {
  const master = (entry_id: string, end: string) => ({
    tenant: 'tenant-1', entry_id, title: 'Final occurrence', scheduled_start: new Date('2025-01-01T09:00:00Z'),
    scheduled_end: new Date(end), is_recurring: true,
    recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00.000Z', endDate: '2025-01-01T23:59:59.000Z' },
    assigned_user_ids: ['user-1'],
  });
  const reader = vi.spyOn(ScheduleEntry, 'getCalendarCandidates').mockResolvedValue({
    entries: [master('overlapping-final', '2025-01-04T09:00:00Z'), master('ended-final', '2025-01-02T09:00:00Z')] as any,
    hasMore: false,
  });
  try {
    const page = await getScheduleActivityEntriesPageForUser('tenant-1', 'user-1', new Date('2025-01-03T00:00:00Z'), new Date('2025-01-04T00:00:00Z'));
    expect(page.entries.map(entry => entry.original_entry_id)).toContain('overlapping-final');
    expect(page.entries.map(entry => entry.original_entry_id)).not.toContain('ended-final');
    expect(reader).toHaveBeenCalledWith(expect.anything(), 'tenant-1', expect.objectContaining({ start: new Date('2025-01-03T00:00:00Z') }));
  } finally { reader.mockRestore(); }
});

it('retrieves 100 daily series across bounded Activities pages without losing or repeating occurrence identities', async () => {
  const rangeStart = new Date('2025-01-01T00:00:00Z'), rangeEnd = new Date('2025-02-01T00:00:00Z');
  const masters = Array.from({ length: 100 }, (_, index) => ({
    tenant: 'tenant-1', entry_id: `00000000-0000-4000-8000-${(index + 1).toString().padStart(12, '0')}`,
    title: `Daily ${index}`, scheduled_start: new Date('2025-01-01T09:00:00Z'), scheduled_end: new Date('2025-01-01T10:00:00Z'),
    is_recurring: true, recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00Z' },
    assigned_user_ids: ['user-1'], work_item_type: 'ticket', work_item_id: 'ticket-1', status: 'open',
  }));
  const candidateReader = vi.spyOn(ScheduleEntry, 'getCalendarCandidates').mockImplementation(async (_trx: any, _tenant: string, options: any) => {
    let selected = masters;
    if (options.afterEntryId) selected = selected.filter(row => row.entry_id > options.afterEntryId);
    if (options.resumeEntryId) selected = selected.filter(row => row.entry_id >= options.resumeEntryId);
    const page = selected.slice(0, options.limit);
    return { entries: page, hasMore: selected.length > page.length };
  });
  try {
    const all = [] as any[];
    let cursor: string | undefined;
    do {
      const page = await getScheduleActivityEntriesPageForUser('tenant-1', 'user-1', rangeStart, rangeEnd, cursor);
      expect(page.entries.length).toBeLessThanOrEqual(2000);
      all.push(...page.entries);
      cursor = page.nextCursor ?? undefined;
      expect(page.hasMore).toBe(Boolean(cursor));
    } while (cursor);
    const identities = all.map(entry => entry.entry_id);
    expect(all).toHaveLength(3100);
    expect(new Set(identities).size).toBe(3100);
    expect(identities.every(identity => /_[0-9]+$/.test(identity))).toBe(true);
    expect(candidateReader).toHaveBeenCalledTimes(2);
  } finally {
    candidateReader.mockRestore();
  }
});

it('advances the Activities candidate cursor when recurrence rules produce no eligible activities', async () => {
  const rangeStart = new Date('2025-01-01T00:00:00Z'), rangeEnd = new Date('2025-02-01T00:00:00Z');
  const entries = Array.from({ length: 500 }, (_, index) => ({
    tenant: 'tenant-1', entry_id: `00000000-0000-4000-8000-${(index + 1).toString().padStart(12, '0')}`,
    title: 'Excluded daily', scheduled_start: new Date('2025-01-01T09:00:00Z'), scheduled_end: new Date('2025-01-01T10:00:00Z'),
    is_recurring: true, recurrence_pattern: { frequency: 'daily', interval: 1, startDate: '2025-01-01T00:00:00Z',
      count: 1, exceptions: ['2025-01-01T09:00:00.000Z'] }, assigned_user_ids: ['user-1'],
  }));
  const candidateReader = vi.spyOn(ScheduleEntry, 'getCalendarCandidates').mockResolvedValue({ entries, hasMore: true });
  try {
    const page = await getScheduleActivityEntriesPageForUser('tenant-1', 'user-1', rangeStart, rangeEnd);
    expect(page.entries).toEqual([]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBeTruthy();
    const { readScheduleReadCursor } = await import('@alga-psa/shared/utils/scheduleReadCursor');
    expect(readScheduleReadCursor(page.nextCursor!, ['activities', 'tenant-1', 'user-1', rangeStart.toISOString(), rangeEnd.toISOString()]))
      .toEqual({ entryId: entries[entries.length - 1].entry_id });
  } finally {
    candidateReader.mockRestore();
  }
});
