import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityPriority, ActivityType, type ScheduleActivity } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  withTransaction: vi.fn(),
  getScheduleActivityEntriesForUser: vi.fn(),
  getScheduleActivityEntriesPageForUser: vi.fn(),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: mocks.createTenantKnex,
  tenantDb: mocks.tenantDb,
  withTransaction: mocks.withTransaction,
}));

vi.mock('@alga-psa/scheduling/actions/scheduleActivityCore', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/scheduling/actions/scheduleActivityCore')>(),
  getScheduleActivityEntriesForUser: mocks.getScheduleActivityEntriesForUser,
  getScheduleActivityEntriesPageForUser: (...args: any[]) => mocks.getScheduleActivityEntriesPageForUser(...args),
  projectActivityEntriesForViewer: async (_tenant: string, _target: string, entries: unknown[]) => entries,
}));
// The viewer here is unrestricted: these tests are about paging and filtering, not record policy
// (that is covered by the DB-backed authorization suites).
vi.mock('@alga-psa/authorization/subject/tenantScope', () => ({
  probeTenantAuthorizationScope: async () => ({ publishedAssignments: false, resolverSubjects: false }),
}));
vi.mock('../../../scheduling/src/lib/scheduleReadPipeline', () => ({
  projectScheduleEntriesForViewer: async (_trx: unknown, _tenant: string, _viewer: unknown, entries: unknown[]) => entries,
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({
    narrowing: async () => ({ narrowed: false, apply: (q: any) => q }),
    permits: async () => true,
  })),
}));

import { fetchOpportunityActivities, fetchScheduleActivities, fetchScheduleActivitiesPage, fetchUserActivitiesForApi } from './activityAggregationActions';

function queryReturningWithPredicates(rows: Record<string, unknown>[]) {
  let rowLimit = Number.MAX_SAFE_INTEGER;
  const excludedEntryIds = new Set<string>();
  const predicates: Array<(row: Record<string, unknown>) => boolean> = [];
  const value = (row: Record<string, unknown>, column: string) => row[column.split('.').pop()!];
  const predicateFor = (column: string, operator: string, expected?: unknown) => (row: Record<string, unknown>) => {
    const actual = value(row, column);
    if (operator === 'is null') return actual === null || actual === undefined;
    if (operator === 'is not null') return actual !== null && actual !== undefined;
    if (operator === '=') return actual === expected;
    if (operator === '<>') return actual !== expected;
    if (operator === '>') return String(actual) > String(expected);
    if (operator === '>=' || operator === '<=') {
      const actualTime = actual instanceof Date ? actual.getTime() : Date.parse(String(actual));
      const expectedTime = expected instanceof Date ? expected.getTime() : Date.parse(String(expected));
      if (Number.isFinite(actualTime) && Number.isFinite(expectedTime)) {
        return operator === '>=' ? actualTime >= expectedTime : actualTime <= expectedTime;
      }
      return operator === '>=' ? String(actual) >= String(expected) : String(actual) <= String(expected);
    }
    return true;
  };
  const add = (mode: 'and' | 'or', predicate: (row: Record<string, unknown>) => boolean) => {
    predicates.push((row) => mode === 'or' ? predicates.length === 0 || predicate(row) : predicate(row));
  };
  const makeGroup = (callback: (this: any) => void) => {
    const clauses: Array<{ mode: 'and' | 'or'; test: (row: Record<string, unknown>) => boolean }> = [];
    const groupBuilder: any = {};
    const append = (mode: 'and' | 'or', column: string, operator: string, expected?: unknown) => {
      clauses.push({ mode, test: predicateFor(column, operator, expected) });
      return groupBuilder;
    };
    groupBuilder.where = (column: string, operator?: string, expected?: unknown) =>
      typeof column === 'function' ? groupBuilder.andWhere(column) : append('and', column, expected === undefined ? '=' : operator!, expected === undefined ? operator : expected);
    groupBuilder.andWhere = (column: string | ((this: any) => void), operator?: string, expected?: unknown) => {
      if (typeof column === 'function') {
        const nested = makeGroup(column);
        clauses.push({ mode: 'and', test: nested });
        return groupBuilder;
      }
      return append('and', column, expected === undefined ? '=' : operator!, expected === undefined ? operator : expected);
    };
    groupBuilder.orWhere = (column: string | ((this: any) => void), operator?: string, expected?: unknown) => {
      if (typeof column === 'function') {
        const nested = makeGroup(column);
        clauses.push({ mode: 'or', test: nested });
        return groupBuilder;
      }
      return append('or', column, expected === undefined ? '=' : operator!, expected === undefined ? operator : expected);
    };
    groupBuilder.whereNull = (column: string) => append('and', column, 'is null');
    groupBuilder.orWhereNull = (column: string) => append('or', column, 'is null');
    groupBuilder.whereNotNull = (column: string) => append('and', column, 'is not null');
    callback.call(groupBuilder);
    return (row: Record<string, unknown>) => clauses.reduce((result, clause, index) =>
      index === 0 ? clause.test(row) : clause.mode === 'or' ? result || clause.test(row) : result && clause.test(row), true);
  };
  const filteredRows = () => rows.filter(row => !excludedEntryIds.has(String(row.entry_id)) && predicates.every(predicate => predicate(row)));
  const query: any = {
    where: vi.fn(),
    orWhere: vi.fn(),
    orWhereExists: vi.fn(),
    whereExists: vi.fn(),
    andWhere: vi.fn(),
    whereRaw: vi.fn(),
    orWhereRaw: vi.fn(),
    whereIn: vi.fn(),
    whereNotNull: vi.fn(),
    whereNull: vi.fn(),
    orWhereNull: vi.fn(),
    whereNotIn: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    select: vi.fn(),
    modify: vi.fn(),
    __filteredRows: filteredRows,
    then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(filteredRows().slice(0, rowLimit)).then(resolve, reject),
  };
  const chainMaybeCallback = (value: unknown) => {
    if (typeof value === 'function') value.call(query);
    return query;
  };
  query.where.mockImplementation(chainMaybeCallback);
  query.andWhere.mockImplementation((...args: any[]) => {
    if (typeof args[0] === 'function') predicates.push(makeGroup(args[0]));
    else predicates.push(predicateFor(args[0], args.length === 2 ? '=' : args[1], args.length === 2 ? args[1] : args[2]));
    return query;
  });
  query.orWhere.mockImplementation((...args: any[]) => {
    if (typeof args[0] === 'function') predicates.push(makeGroup(args[0]));
    else predicates.push(predicateFor(args[0], args.length === 2 ? '=' : args[1], args.length === 2 ? args[1] : args[2]));
    return query;
  });
  query.orWhereExists.mockReturnValue(query);
  query.whereExists.mockReturnValue(query);
  query.whereRaw.mockReturnValue(query);
  query.modify.mockImplementation((callback: (query: any) => void) => { callback(query); return query; });
  query.whereIn.mockImplementation((column: string, values: any) => {
    const selected = values?.__filteredRows ? values.__filteredRows().map((row: Record<string, unknown>) => row.entry_id) : values;
    if (Array.isArray(selected)) predicates.push(row => selected.includes(value(row, column)));
    return query;
  });
  query.whereNotIn.mockImplementation((column: string, values: string[]) => {
    if (column === 'se.entry_id') {
      for (const value of values) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
          throw new Error(`invalid input syntax for type uuid: "${value}"`);
        }
        excludedEntryIds.add(value);
      }
    }
    return query;
  });
  query.whereNotNull.mockImplementation((column: string) => { predicates.push(predicateFor(column, 'is not null')); return query; });
  query.whereNull.mockImplementation((column: string) => { predicates.push(predicateFor(column, 'is null')); return query; });
  query.orWhereNull.mockImplementation((column: string) => { predicates.push(predicateFor(column, 'is null')); return query; });
  query.orderBy.mockReturnValue(query);
  query.limit.mockImplementation((limit: number) => {
    rowLimit = limit;
    return query;
  });
  query.select.mockReturnValue(query);
  return query;
}


describe('round two independent aggregation checks',()=>{
  const id=(i:number)=>`00000000-0000-4000-8000-${i.toString().padStart(12,'0')}`;
  const row=(i:number)=>({tenant:'tenant-1',entry_id:id(i),user_id:'owner-1',work_item_type:'ad_hoc',work_item_id:null,title:`Appointment ${i}`,status:'open',is_recurring:false,scheduled_start:new Date('2025-01-02T09:00:00Z'),scheduled_end:new Date('2025-01-02T10:00:00Z'),created_at:new Date('2025-01-01'),updated_at:new Date('2025-01-01'),assigned_user_ids:['owner-1','colleague-1']});
  const filters={dateRangeStart:'2025-01-01T00:00:00.000Z',dateRangeEnd:'2025-02-01T00:00:00.000Z',scheduleRangeStart:'2025-01-01T00:00:00.000Z',scheduleRangeEnd:'2025-02-01T00:00:00.000Z'} as any;
  function configure(rows:any[]){
    vi.clearAllMocks();
    mocks.getScheduleActivityEntriesPageForUser.mockReset();
    mocks.createTenantKnex.mockResolvedValue({knex:{},tenant:'tenant-1'});
    mocks.tenantDb.mockReturnValue({table:(name:string)=>{
      if(!name.startsWith('schedule_entry_assignees')) return queryReturningWithPredicates(rows);
      const assignments=rows.flatMap(r=>r.assigned_user_ids.map((user_id:string)=>({tenant:'tenant-1',entry_id:r.entry_id,user_id})));
      return queryReturningWithPredicates(assignments);
    },tenantJoin:(q:any)=>q});
  }
  it('round2: dated and supplemental sources do not overlap across pages',async()=>{
    const a=Array.from({length:500},(_,i)=>row(i+1)),b=row(501);configure([...a,b]);
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValueOnce({entries:a,hasMore:true,nextCursor:'dated-next'}).mockResolvedValueOnce({entries:[b],hasMore:false,nextCursor:null});
    const first=await fetchScheduleActivitiesPage('owner-1','tenant-1',filters);
    const next=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,scheduleContinuation:first.scheduleContinuation!,adHocContinuation:first.adHocContinuation??undefined,adHocSourceComplete:first.adHocSourceComplete,scheduleSourceComplete:first.scheduleSourceComplete});
    const all=[...first.activities,...next.activities];
    expect(all.length).toBe(new Set(all.map(a=>a.id)).size);
  });
  it('round2: due-date eligibility preserves matching historical supplemental appointments',async()=>{
    const r=row(3);configure([r]);
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValue({entries:[],hasMore:false,nextCursor:null});
    const result=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,dateRangeStart:'2026-01-01T00:00:00.000Z',dateRangeEnd:'2026-02-01T00:00:00.000Z',scheduleRangeStart:'2026-01-01T00:00:00.000Z',scheduleRangeEnd:'2026-02-01T00:00:00.000Z',dueDateStart:'2025-01-01T00:00:00.000Z',dueDateEnd:'2025-02-01T00:00:00.000Z'});
    expect(result.activities.map(a=>a.id)).toEqual([r.entry_id]);
  });
  it('round2: assigned-to eligibility preserves supplemental items shared with a colleague',async()=>{
    const r={...row(4),scheduled_start:null,scheduled_end:null};configure([r]);
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValue({entries:[],hasMore:false,nextCursor:null});
    const result=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,assignedTo:['colleague-1']});
    expect(result.activities.map(a=>a.id)).toEqual([r.entry_id]);
  });
  it('round2: ineligible due-date and assignee rows do not consume supplemental capacity',async()=>{
    const dueRows=Array.from({length:2001},(_,i)=>({...row(i+100),scheduled_start:new Date('2024-01-02T09:00:00Z'),scheduled_end:new Date('2024-01-02T10:00:00Z')}));
    const matchingDue={...row(2200),scheduled_start:new Date('2025-01-02T09:00:00Z'),scheduled_end:new Date('2025-01-02T10:00:00Z')};
    configure([...dueRows,matchingDue]);
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValue({entries:[],hasMore:false,nextCursor:null});
    const due=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,dateRangeStart:'2026-01-01T00:00:00.000Z',dateRangeEnd:'2026-02-01T00:00:00.000Z',scheduleRangeStart:'2026-01-01T00:00:00.000Z',scheduleRangeEnd:'2026-02-01T00:00:00.000Z',dueDateStart:'2025-01-01T00:00:00.000Z',dueDateEnd:'2025-02-01T00:00:00.000Z'});
    expect(due.activities.map(a=>a.id)).toEqual([matchingDue.entry_id]);

    const assignedRows=Array.from({length:2001},(_,i)=>({...row(i+3000),scheduled_start:null,scheduled_end:null,assigned_user_ids:['owner-1']}));
    const matchingAssignee={...row(5200),scheduled_start:null,scheduled_end:null};
    configure([...assignedRows,matchingAssignee]);
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValue({entries:[],hasMore:false,nextCursor:null});
    const assigned=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,assignedTo:['colleague-1']});
    expect(assigned.activities.map(a=>a.id)).toEqual([matchingAssignee.entry_id]);
  });
});
