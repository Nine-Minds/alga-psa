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
import {getScheduleActivityEntriesForUser} from '../src/actions/scheduleActivityCore';
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
it('rejects an oversized activity range before querying', async () => {
  state.queries = 0;
  await expect(getScheduleActivityEntriesForUser('tenant-1','user-1',new Date('1970-01-01'),new Date('9999-01-01'))).rejects.toThrow();
  expect(state.queries).toBe(0);
  await expect(getScheduleActivityEntriesForUser('tenant-1','user-1',new Date('2025-01-01'),new Date('2026-01-02'))).resolves.toEqual([]);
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
