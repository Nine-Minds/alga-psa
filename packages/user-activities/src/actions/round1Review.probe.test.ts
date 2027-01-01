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

function queryReturning(rows: Record<string, unknown>[]) {
  let rowLimit = Number.MAX_SAFE_INTEGER;
  const excludedEntryIds = new Set<string>();
  const predicates: Array<(row: Record<string, unknown>) => boolean> = [];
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
    then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(rows.filter(row => !excludedEntryIds.has(row.entry_id as string) && predicates.every(predicate => predicate(row))).slice(0, rowLimit)).then(resolve, reject),
  };
  const chainMaybeCallback = (value: unknown) => {
    if (typeof value === 'function') value.call(query);
    return query;
  };
  query.where.mockImplementation(chainMaybeCallback);
  query.andWhere.mockImplementation((...args: any[]) => {
    if (typeof args[0] === 'function') args[0].call(query);
    else if (args[0] === 'se.status' && args[1] === '<>') predicates.push(row => row.status !== args[2]);
    else if (args[0] === 'se.entry_id' && args[1] === '>') predicates.push(row => String(row.entry_id) > args[2]);
    else if (args[0] === 'se.work_item_type') predicates.push(row => row.work_item_type === args[1]);
    return query;
  });
  query.orWhere.mockReturnValue(query);
  query.orWhereExists.mockReturnValue(query);
  query.whereExists.mockReturnValue(query);
  query.whereRaw.mockReturnValue(query);
  query.modify.mockImplementation((callback: (query: any) => void) => { callback(query); return query; });
  query.whereIn.mockReturnValue(query);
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
  query.whereNotNull.mockReturnValue(query);
  query.whereNull.mockReturnValue(query);
  query.orWhereNull.mockReturnValue(query);
  query.orderBy.mockReturnValue(query);
  query.limit.mockImplementation((limit: number) => {
    rowLimit = limit;
    return query;
  });
  query.select.mockReturnValue(query);
  return query;
}

describe('opportunity activity aggregation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getScheduleActivityEntriesPageForUser.mockImplementation(async (...args: any[]) => ({
      entries: (await mocks.getScheduleActivityEntriesForUser(...args)) ?? [], hasMore: false, nextCursor: null,
    }));
  });

  it('maps a step assigned to the user to an overdue feed activity with a direct link', async () => {
    const query = queryReturning([{
      step_id: 'step-1',
      step_title: 'Call the decision maker',
      step_status: 'current',
      due_at: '2000-01-01T12:00:00.000Z',
      opportunity_id: 'opportunity-1',
      opportunity_number: 'OPP-0001',
      opportunity_title: 'Managed services expansion',
      client_id: 'client-1',
      client_name: 'Acme',
      created_at: '1999-12-01T12:00:00.000Z',
      updated_at: '1999-12-02T12:00:00.000Z',
    }]);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn() };
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    mocks.tenantDb.mockReturnValue(facade);

    const result = await fetchOpportunityActivities('owner-1', 'tenant-1', {});

    expect(query.where).toHaveBeenCalledWith('o.status', 'open');
    expect(query.where).toHaveBeenCalledWith('s.assigned_to', 'owner-1');
    expect(result).toEqual([expect.objectContaining({
      id: 'step-1',
      type: ActivityType.SCHEDULE,
      sourceType: ActivityType.SCHEDULE,
      workItemType: 'opportunity_step',
      status: 'overdue',
      priority: ActivityPriority.HIGH,
      link: '/msp/opportunities/opportunity-1',
    })]);
    // The drawer needs the deal behind the step (the activity id is the
    // step_id): it travels as an 'opportunity' related entity.
    expect(result[0].relatedEntities).toEqual([expect.objectContaining({
      id: 'opportunity-1',
      type: 'opportunity',
    })]);
  });

  it('scopes to owned deals when the feed asks for them, keeping the step assignee', async () => {
    const query = queryReturning([{
      step_id: 'step-2',
      step_title: 'Walk the findings',
      step_status: 'planned',
      due_at: '2999-01-01T12:00:00.000Z',
      assigned_to: 'colleague-9',
      opportunity_id: 'opportunity-2',
      opportunity_number: 'OPP-0002',
      opportunity_title: 'Server refresh',
      client_id: 'client-1',
      client_name: 'Acme',
      created_at: '1999-12-01T12:00:00.000Z',
      updated_at: '1999-12-02T12:00:00.000Z',
    }]);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn() };
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    mocks.tenantDb.mockReturnValue(facade);

    const result = await fetchOpportunityActivities('owner-1', 'tenant-1', { opportunityScope: 'owned' });

    expect(query.where).toHaveBeenCalledWith('o.owner_id', 'owner-1');
    expect(query.where).not.toHaveBeenCalledWith('s.assigned_to', 'owner-1');
    expect(result[0].assignedTo).toEqual(['colleague-9']);
  });

  it("widens to assigned-or-owned for the 'all' scope", async () => {
    const query = queryReturning([{
      step_id: 'step-3',
      step_title: 'Send the proposal',
      step_status: 'current',
      due_at: '2999-01-01T12:00:00.000Z',
      assigned_to: 'owner-1',
      opportunity_id: 'opportunity-3',
      opportunity_number: 'OPP-0003',
      opportunity_title: 'Backup overhaul',
      client_id: 'client-1',
      client_name: 'Acme',
      created_at: '1999-12-01T12:00:00.000Z',
      updated_at: '1999-12-02T12:00:00.000Z',
    }]);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn() };
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    mocks.tenantDb.mockReturnValue(facade);

    const result = await fetchOpportunityActivities('owner-1', 'tenant-1', { opportunityScope: 'all' });

    expect(query.where).toHaveBeenCalledWith('s.assigned_to', 'owner-1');
    expect(query.orWhere).toHaveBeenCalledWith('o.owner_id', 'owner-1');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('step-3');
  });
});

describe('schedule activity aggregation', () => {
  beforeEach(() => {
    mocks.getScheduleActivityEntriesPageForUser.mockImplementation(async (...args: any[]) => ({
      entries: await mocks.getScheduleActivityEntriesForUser(...args), hasMore: false, nextCursor: null,
    }));
  });
  it('propagates bounded schedule read incompleteness instead of returning an empty section', async () => {
    const { ScheduleActivityReadIncompleteError } = await import('@alga-psa/scheduling/actions/scheduleActivityCore');
    mocks.getScheduleActivityEntriesPageForUser.mockRejectedValueOnce(new ScheduleActivityReadIncompleteError('page incomplete'));
    await expect(fetchScheduleActivities('owner-1', 'tenant-1', {})).rejects.toThrow('page incomplete');
  });
  beforeEach(() => vi.clearAllMocks());

  it('drops opportunity_step schedule entries so timed steps are not duplicated in the feed', async () => {
    // A timed step exists both as a schedule entry and as the canonical step
    // activity from fetchOpportunityActivities; only the latter may reach the feed.
    const stepEntry = {
      entry_id: 'entry-step',
      work_item_id: 'step-1',
      work_item_type: 'opportunity_step',
      title: 'Call the decision maker',
      status: 'scheduled',
      scheduled_start: new Date('2999-01-01T12:00:00.000Z'),
      scheduled_end: new Date('2999-01-01T13:00:00.000Z'),
      assigned_user_ids: ['owner-1'],
      is_recurring: false,
      tenant: 'tenant-1',
      created_at: new Date('1999-12-01T12:00:00.000Z'),
      updated_at: new Date('1999-12-02T12:00:00.000Z'),
    };
    const plainEntry = {
      ...stepEntry,
      entry_id: 'entry-plain',
      work_item_id: 'ticket-1',
      work_item_type: 'ticket',
      title: 'On-site visit',
    };
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([stepEntry, plainEntry]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    // Ad-hoc lookup inside fetchScheduleActivities finds nothing.
    const adHocQuery = queryReturning([]);
    const facade = { table: vi.fn(() => adHocQuery), tenantJoin: vi.fn(() => adHocQuery) };
    mocks.tenantDb.mockReturnValue(facade);

    const result = await fetchScheduleActivities('owner-1', 'tenant-1', {});

    expect(result.map((activity) => activity.id)).toEqual(['entry-plain']);
    // fetchScheduleActivities is typed Activity[]; only the schedule member of
    // that union carries workItemType, so narrow before reading it.
    expect((result[0] as ScheduleActivity).workItemType).toBe('ticket');
  });

  it('continues through bounded supplemental ad-hoc pages', async () => {
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      entry_id: `00000000-0000-4000-8000-${(i + 1).toString().padStart(12, '0')}`,
      work_item_type: 'ad_hoc', title: `Todo ${i}`, scheduled_start: null, scheduled_end: null,
      status: 'open', is_recurring: false, created_at: new Date(), updated_at: new Date(),
    }));
    const query = queryReturning(rows);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn(() => query) };
    mocks.tenantDb.mockReturnValue(facade);

    const first = await fetchScheduleActivitiesPage('owner-1', 'tenant-1', {});
    expect(first.activities).toHaveLength(2000);
    expect(first.adHocContinuation).toBeTruthy();
    const second = await fetchScheduleActivitiesPage('owner-1', 'tenant-1', { adHocContinuation: first.adHocContinuation! });
    expect(second.activities).toHaveLength(1000);
    expect(second.adHocContinuation).toBeNull();
    expect(new Set([...first.activities, ...second.activities].map(item => item.id)).size).toBe(3000);
    expect(query.limit).toHaveBeenCalledWith(2001);
  });

  it('filters historical closed supplemental rows before the eligible output page', async () => {
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const id = (i: number) => `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`;
    const rows = [...Array.from({ length: 2001 }, (_, i) => ({ entry_id: id(i + 1), work_item_type: 'ad_hoc', title: `Closed ${i}`,
      scheduled_start: null, scheduled_end: null, status: 'closed', is_recurring: false, created_at: new Date(), updated_at: new Date() })),
      { entry_id: id(3000), work_item_type: 'ad_hoc', title: 'Matching open', scheduled_start: null, scheduled_end: null,
        status: 'open', is_recurring: false, created_at: new Date(), updated_at: new Date() }];
    const query = queryReturning(rows);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn(() => query) };
    mocks.tenantDb.mockReturnValue(facade);
    const result = await fetchScheduleActivities('owner-1', 'tenant-1', { isClosed: false });
    expect(result.map(item => item.title)).toEqual(['Matching open']);
  });

  it('keeps other activity types available when a schedule page has a continuation', async () => {
    const scheduleEntry = {
      entry_id: '00000000-0000-4000-8000-000000000101', work_item_type: 'ticket', work_item_id: 'ticket-2',
      title: 'Visit', status: 'open', is_recurring: false, scheduled_start: new Date('2025-01-02T09:00:00Z'),
      scheduled_end: new Date('2025-01-02T10:00:00Z'), assigned_user_ids: ['owner-1'], created_at: new Date(), updated_at: new Date(),
    };
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValueOnce({ entries: [scheduleEntry], hasMore: true, nextCursor: 'schedule-next' });
    mocks.createTenantKnex.mockResolvedValue({ knex: { raw: () => ({}) }, tenant: 'tenant-1' });
    mocks.withTransaction.mockImplementation(async (_knex: unknown, callback: (trx: any) => unknown) => callback({ raw: () => ({}) }));
    const emptyQuery = queryReturning([]);
    const ticketQuery = queryReturning([{
      ticket_id: 'ticket-2', title: 'Printer issue', status_name: 'Open', is_closed: false, priority_name: 'Medium',
      entered_at: '2025-01-01T12:00:00.000Z', assigned_to: 'owner-1', ticket_number: 'T-2', tenant: 'tenant-1',
    }]);
    const facade = {
      table: vi.fn((name: string) => name === 'tickets' ? ticketQuery : emptyQuery),
      tenantJoin: vi.fn((_query: unknown) => emptyQuery),
    };
    mocks.tenantDb.mockReturnValue(facade);

    const result = await fetchUserActivitiesForApi({ user_id: 'owner-1' }, 'tenant-1', {
      types: [ActivityType.SCHEDULE, ActivityType.TICKET],
    }, 1, 20);

    expect(result.scheduleContinuation).toBe('schedule-next');
    expect(result.activities.map(activity => activity.type)).toContain(ActivityType.TICKET);
  });

  it('enforces one output budget across dated and supplemental schedules', async () => {
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue(Array.from({ length: 1999 }, (_, i) => ({
      entry_id: `dated-${i}`, work_item_type: 'ticket', title: `Dated ${i}`, scheduled_start: new Date(),
      scheduled_end: new Date(), status: 'open', is_recurring: false, created_at: new Date(), updated_at: new Date(),
    })));
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const query = queryReturning([
      { entry_id: '00000000-0000-4000-8000-000000000001', work_item_type: 'ad_hoc', title: 'Todo A', status: 'open', is_recurring: false, created_at: new Date(), updated_at: new Date() },
      { entry_id: '00000000-0000-4000-8000-000000000002', work_item_type: 'ad_hoc', title: 'Todo B', status: 'open', is_recurring: false, created_at: new Date(), updated_at: new Date() },
    ]);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn(() => query) };
    mocks.tenantDb.mockReturnValue(facade);

    const result = await fetchScheduleActivitiesPage('owner-1', 'tenant-1', {});
    expect(result.activities).toHaveLength(2000);
    expect(result.adHocContinuation).toBeTruthy();
    expect(query.limit).toHaveBeenCalledWith(2);
  });

  it('preserves recurring activities while excluding only duplicate stored ad-hoc entries', async () => {
    const masterId = '00000000-0000-4000-8000-000000000123';
    const datedId = '00000000-0000-4000-8000-000000000456';
    const todoId = '00000000-0000-4000-8000-000000000789';
    const start = new Date('2025-01-01T09:00:00.000Z');
    const base = {
      tenant: 'tenant-1', title: 'Visit', status: 'scheduled', work_item_type: 'ad_hoc', work_item_id: null,
      scheduled_start: start, scheduled_end: new Date(start.getTime() + 3600000),
      assigned_user_ids: ['owner-1'], created_at: start, updated_at: start, is_recurring: false,
    };
    const occurrence = { ...base, entry_id: `${masterId}_${start.getTime()}`, original_entry_id: masterId, is_recurring: true };
    const dated = { ...base, entry_id: datedId };
    const ticket = { ...base, entry_id: '00000000-0000-4000-8000-000000000987', work_item_type: 'ticket' };
    const todo = { ...base, entry_id: todoId, scheduled_start: null, scheduled_end: null };
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([occurrence, dated, ticket]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const schedules = queryReturning([dated, todo]);
    const assignments = queryReturning([{ entry_id: todoId, user_id: 'owner-1' }]);
    mocks.tenantDb.mockReturnValue({
      table: (name: string) => name === 'schedule_entries as se' ? schedules : assignments,
      tenantJoin: (query: unknown) => query,
    });

    const result = await fetchScheduleActivities('owner-1', 'tenant-1', {});

    expect(result.map(activity => activity.id)).toEqual([occurrence.entry_id, datedId, ticket.entry_id, todoId]);
    expect((result[0] as ScheduleActivity).isRecurring).toBe(true);
    expect(result[3].dueDate).toBeUndefined();
  });

  it('does not count an already returned ad-hoc entry twice when the shared budget is full', async () => {
    const start = new Date('2025-01-01T09:00:00.000Z');
    const dated = {
      tenant: 'tenant-1', entry_id: '00000000-0000-4000-8000-000000000456', title: 'Visit',
      status: 'scheduled', work_item_type: 'ad_hoc', work_item_id: null, is_recurring: false,
      scheduled_start: start, scheduled_end: new Date(start.getTime() + 3600000),
      assigned_user_ids: ['owner-1'], created_at: start, updated_at: start,
    };
    const masterId = '00000000-0000-4000-8000-000000000123';
    const occurrence = { ...dated, entry_id: `${masterId}_${start.getTime()}`, original_entry_id: masterId, is_recurring: true };
    const tickets = Array.from({ length: 1998 }, (_, i) => ({
      ...dated, entry_id: `00000000-0000-4000-8000-${String(10000 + i).padStart(12, '0')}`, work_item_type: 'ticket',
    }));
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([dated, occurrence, ...tickets]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const schedules = queryReturning([dated]);
    mocks.tenantDb.mockReturnValue({ table: () => schedules, tenantJoin: (query: unknown) => query });

    const result = await fetchScheduleActivities('owner-1', 'tenant-1', {});

    expect(result).toHaveLength(2000);
    expect(new Set(result.map(activity => activity.id)).size).toBe(2000);
    expect(result.some(activity => activity.id === occurrence.entry_id)).toBe(true);
  });

  it('propagates supplemental assignee overflow as an incomplete read', async () => {
    const entryId = '00000000-0000-4000-8000-000000000456';
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const schedules = queryReturning([{ entry_id: entryId, work_item_type: 'ad_hoc', is_recurring: false }]);
    const assignments = queryReturning(Array.from({ length: 101 }, (_, i) => ({ entry_id: entryId, user_id: `user-${i}` })));
    mocks.tenantDb.mockReturnValue({
      table: (name: string) => name === 'schedule_entries as se' ? schedules : assignments,
      tenantJoin: (query: unknown) => query,
    });

    await expect(fetchScheduleActivities('owner-1', 'tenant-1', {})).rejects.toThrow(/assignee.*work limit/i);
  });

  it('propagates a real model candidate assignee-limit failure through the aggregation boundary', async () => {
    const { getScheduleActivityEntriesForUser: realScheduleRead } = await vi.importActual<typeof import('@alga-psa/scheduling/actions/scheduleActivityCore')>('@alga-psa/scheduling/actions/scheduleActivityCore');
    mocks.getScheduleActivityEntriesForUser.mockImplementation(realScheduleRead);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    mocks.withTransaction.mockImplementation(async (_knex: unknown, callback: (trx: any) => unknown) => callback({ raw: () => ({}) }));

    const builder = (tableName: string): any => {
      const q: any = {
        then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(
          tableName.startsWith('schedule_entries') ? [{
            entry_id: 'entry-over-assigned', tenant: 'tenant-1', scheduled_start: new Date('2025-01-01T00:00:00Z'),
            scheduled_end: new Date('2025-01-01T01:00:00Z'), is_recurring: false, recurrence_pattern: null,
          }] : tableName.startsWith('schedule_entry_assignees') ? Array.from({ length: 101 }, (_, i) => ({
            entry_id: 'entry-over-assigned', user_id: `user-${i}`,
          })) : []
        ).then(resolve, reject),
      };
      const chain = (...args: unknown[]) => {
        const callback = args.find(value => typeof value === 'function');
        if (callback) (callback as Function).call(q);
        return q;
      };
      for (const name of ['where', 'andWhere', 'orWhere', 'whereNull', 'orWhereNull', 'whereNotNull', 'whereRaw', 'orWhereRaw', 'whereIn', 'whereNotIn', 'whereExists', 'orWhereExists', 'whereNotExists', 'orWhereIn', 'orderBy', 'limit', 'select']) q[name] = chain;
      return q;
    };
    const facade = {
      table: (name: string) => builder(name),
      subquery: (name: string) => builder(name),
    };
    mocks.tenantDb.mockReturnValue(facade);

    await expect(fetchScheduleActivities('owner-1', 'tenant-1', {
      dateRangeStart: '2025-01-01T00:00:00.000Z', dateRangeEnd: '2025-01-02T00:00:00.000Z',
    })).rejects.toThrow(/assignee limit/i);
  });
});


describe('independent repair review probes', () => {
  const id = (i: number) => `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`;
  const dated = (i: number) => ({entry_id:id(i),work_item_type:'ticket',title:`Dated ${i}`,scheduled_start:new Date('2025-01-02T09:00:00Z'),scheduled_end:new Date('2025-01-02T10:00:00Z'),status:'open',is_recurring:false,created_at:new Date(),updated_at:new Date()});
  const todo = (i: number) => ({...dated(i),work_item_type:'ad_hoc',scheduled_start:null,scheduled_end:null});
  const filters = {dateRangeStart:'2025-01-01T00:00:00.000Z',dateRangeEnd:'2025-02-01T00:00:00.000Z'} as any;
  function configure(rows: any[]) {
    vi.clearAllMocks();
    mocks.createTenantKnex.mockResolvedValue({knex:{},tenant:'tenant-1'});
    const q=queryReturning(rows), assignments=queryReturning([]);
    mocks.tenantDb.mockReturnValue({table:vi.fn((name: string)=>name==='schedule_entry_assignees'?assignments:q),tenantJoin:vi.fn(()=>q)});
  }
  it('review: full dated page does not double the combined output budget',async()=>{
    configure(Array.from({length:2001},(_,i)=>todo(i+10000)));
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValue({entries:Array.from({length:2000},(_,i)=>dated(i+1)),hasMore:true,nextCursor:'next'});
    const page=await fetchScheduleActivitiesPage('owner-1','tenant-1',filters);
    expect(page.activities.length).toBeLessThanOrEqual(2000);
  });
  it('review: supplemental continuation does not restart exhausted dated source',async()=>{
    configure(Array.from({length:2001},(_,i)=>todo(i+10000)));
    mocks.getScheduleActivityEntriesPageForUser.mockResolvedValue({entries:[dated(1)],hasMore:false,nextCursor:null});
    const first=await fetchScheduleActivitiesPage('owner-1','tenant-1',filters);
    const second=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,adHocContinuation:first.adHocContinuation!});
    const all=[...first.activities,...second.activities];
    expect(all.length).toBe(new Set(all.map(a=>a.id)).size);
  });
  it('review: propagates holiday read-limit errors instead of successful empty results',async()=>{
    configure([]);
    const {ScheduleReadLimitError}=await import('@alga-psa/shared/utils/recurrenceUtils');
    mocks.getScheduleActivityEntriesPageForUser.mockRejectedValue(new ScheduleReadLimitError('Schedule holiday results exceeded the work limit.'));
    await expect(fetchScheduleActivitiesPage('owner-1','tenant-1',filters)).rejects.toThrow(/holiday/);
  });

  it('review: real holiday selection overflow propagates through the schedule core and Activities aggregation',async()=>{
    vi.clearAllMocks();
    mocks.createTenantKnex.mockResolvedValue({knex:{},tenant:'tenant-1'});
    mocks.withTransaction.mockImplementation(async (_db:any, work:any) => work({}));
    const holidays=queryReturning(Array.from({length:501},(_,i)=>({tenant:'tenant-1',holiday_id:id(i+30000),schedule_id:null,
      holiday_date:'2025-01-02',is_recurring:false})));
    mocks.tenantDb.mockReturnValue({table:vi.fn(()=>holidays),tenantJoin:vi.fn()});
    const {default:ScheduleEntry}=await import('@alga-psa/shared/models/scheduleEntry');
    vi.spyOn(ScheduleEntry,'getCalendarCandidates').mockResolvedValue({entries:[{
      tenant:'tenant-1',entry_id:id(29999),work_item_type:'ticket',title:'Recurring',status:'open',is_recurring:true,
      scheduled_start:new Date('2025-01-02T09:00:00Z'),scheduled_end:new Date('2025-01-02T10:00:00Z'),
      recurrence_pattern:{frequency:'daily',interval:1,startDate:'2025-01-02T00:00:00Z'},
    }],hasMore:false} as any);
    const actual=await vi.importActual<typeof import('@alga-psa/scheduling/actions/scheduleActivityCore')>('@alga-psa/scheduling/actions/scheduleActivityCore');
    mocks.getScheduleActivityEntriesPageForUser.mockImplementation(actual.getScheduleActivityEntriesPageForUser);
    await expect(fetchScheduleActivitiesPage('owner-1','tenant-1',filters)).rejects.toThrow(/holiday.*work limit/i);
  });
});


describe('independent default Activities range review',()=>{
  it('review: retrieves a complete month from 100 daily recurring series through Activities continuation',async()=>{
    const actual=await vi.importActual<typeof import('@alga-psa/scheduling/actions/scheduleActivityCore')>('@alga-psa/scheduling/actions/scheduleActivityCore');
    const {default:ScheduleEntry}=await import('@alga-psa/shared/models/scheduleEntry');
    const series=Array.from({length:100},(_,i)=>({
      tenant:'tenant-1',entry_id:`00000000-0000-4000-8000-${(i+1).toString().padStart(12,'0')}`,work_item_type:'ticket',
      title:`Daily visit ${i}`,status:'open',created_at:new Date(),updated_at:new Date(),is_recurring:true,
      scheduled_start:new Date('2025-01-01T09:00:00Z'),scheduled_end:new Date('2025-01-01T10:00:00Z'),
      recurrence_pattern:{frequency:'daily',interval:1,startDate:'2025-01-01T00:00:00.000Z'},
    }));
    const candidates=vi.spyOn(ScheduleEntry,'getCalendarCandidates').mockImplementation(async(_trx:any,_tenant:string,options:any)=>{
      let remaining=series;
      if(options.afterEntryId) remaining=remaining.filter(entry=>entry.entry_id>options.afterEntryId);
      if(options.resumeEntryId) remaining=remaining.filter(entry=>entry.entry_id>=options.resumeEntryId);
      return {entries:remaining.slice(0,options.limit),hasMore:remaining.length>options.limit} as any;
    });
    mocks.getScheduleActivityEntriesPageForUser.mockImplementation(actual.getScheduleActivityEntriesPageForUser);
    mocks.createTenantKnex.mockResolvedValue({knex:{},tenant:'tenant-1'});
    mocks.withTransaction.mockImplementation(async(_db:any,work:any)=>work({}));
    const q=queryReturning([]);
    mocks.tenantDb.mockReturnValue({table:()=>q,tenantJoin:()=>q});
    const filters={dateRangeStart:'2025-01-01T00:00:00.000Z',dateRangeEnd:'2025-02-01T00:00:00.000Z'} as any;
    const seen=new Set<string>();
    let continuation:string|undefined;
    let pages=0;
    try {
      do {
        const page=await fetchScheduleActivitiesPage('owner-1','tenant-1',{...filters,scheduleContinuation:continuation});
        for(const activity of page.activities) {
          expect(seen.has(activity.id), `duplicate occurrence identity: ${activity.id}`).toBe(false);
          seen.add(activity.id);
        }
        continuation=page.scheduleContinuation ?? undefined;
        pages++;
      } while(continuation);
      expect(pages).toBeGreaterThan(1);
      expect(seen.size).toBe(3100);
    } finally { candidates.mockRestore(); }
  });

  it('review: the default date range remains stable while following continuation',async()=>{
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    const actual=await vi.importActual<typeof import('@alga-psa/scheduling/actions/scheduleActivityCore')>('@alga-psa/scheduling/actions/scheduleActivityCore');
    const {default:ScheduleEntry}=await import('@alga-psa/shared/models/scheduleEntry');
    const candidates=vi.spyOn(ScheduleEntry,'getCalendarCandidates').mockResolvedValue({entries:Array.from({length:100},(_,i)=>({tenant:'tenant-1',entry_id:`00000000-0000-4000-8000-${(i+1).toString().padStart(12,'0')}`,work_item_type:'ticket',title:'Visit',status:'open',created_at:new Date(),updated_at:new Date(),is_recurring:true,scheduled_start:new Date('2025-01-01T09:00:00Z'),scheduled_end:new Date('2025-01-01T10:00:00Z'),recurrence_pattern:{frequency:'daily',interval:1,startDate:'2025-01-01T00:00:00.000Z'}})),hasMore:false} as any);
    mocks.getScheduleActivityEntriesPageForUser.mockImplementation(actual.getScheduleActivityEntriesPageForUser);
    mocks.createTenantKnex.mockResolvedValue({knex:{},tenant:'tenant-1'});
    mocks.withTransaction.mockImplementation(async(_db:any,work:any)=>work({}));
    const q=queryReturning([]);
    mocks.tenantDb.mockReturnValue({table:()=>q,tenantJoin:()=>q});
    try{
      const first=await fetchScheduleActivitiesPage('owner-1','tenant-1',{});
      expect(first.scheduleContinuation).toBeTruthy();
      vi.setSystemTime(new Date('2025-01-01T00:00:01.000Z'));
      await expect(fetchScheduleActivitiesPage('owner-1','tenant-1',{scheduleContinuation:first.scheduleContinuation!})).resolves.toHaveProperty('activities');
    }finally{candidates.mockRestore();vi.useRealTimers();}
  });
});
