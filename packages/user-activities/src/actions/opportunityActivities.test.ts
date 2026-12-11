import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityPriority, ActivityType, type ScheduleActivity } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  withTransaction: vi.fn(),
  getScheduleActivityEntriesForUser: vi.fn(),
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
}));

import { fetchOpportunityActivities, fetchScheduleActivities } from './activityAggregationActions';

function queryReturning(rows: Record<string, unknown>[]) {
  const query: any = {
    where: vi.fn(),
    orWhere: vi.fn(),
    andWhere: vi.fn(),
    whereIn: vi.fn(),
    whereNotNull: vi.fn(),
    whereNull: vi.fn(),
    orWhereNull: vi.fn(),
    whereNotIn: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    select: vi.fn(),
    then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  const chainMaybeCallback = (value: unknown) => {
    if (typeof value === 'function') value.call(query);
    return query;
  };
  query.where.mockImplementation(chainMaybeCallback);
  query.andWhere.mockImplementation(chainMaybeCallback);
  query.orWhere.mockReturnValue(query);
  query.whereIn.mockReturnValue(query);
  query.whereNotIn.mockReturnValue(query);
  query.whereNotNull.mockReturnValue(query);
  query.whereNull.mockReturnValue(query);
  query.orWhereNull.mockReturnValue(query);
  query.orderBy.mockReturnValue(query);
  query.limit.mockReturnValue(query);
  query.select.mockReturnValue(query);
  return query;
}

describe('opportunity activity aggregation', () => {
  beforeEach(() => vi.clearAllMocks());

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
  it('propagates bounded schedule read incompleteness instead of returning an empty section', async () => {
    const { ScheduleActivityReadIncompleteError } = await import('@alga-psa/scheduling/actions/scheduleActivityCore');
    mocks.getScheduleActivityEntriesForUser.mockRejectedValueOnce(new ScheduleActivityReadIncompleteError('page incomplete'));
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

  it('fails explicitly when supplemental dateless schedules exceed the bounded page', async () => {
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue([]);
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      entry_id: `ad-hoc-${i.toString().padStart(4, '0')}`,
      work_item_type: 'ad_hoc', title: `Todo ${i}`, scheduled_start: null, scheduled_end: null,
      status: 'open', is_recurring: false,
    }));
    const query = queryReturning(rows);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn(() => query) };
    mocks.tenantDb.mockReturnValue(facade);

    await expect(fetchScheduleActivities('owner-1', 'tenant-1', {})).rejects.toThrow(/incomplete.*output limit/i);
    expect(query.limit).toHaveBeenCalledWith(2001);
    expect(query.select).not.toHaveBeenCalledWith('entry_id', 'user_id');
  });

  it('enforces one output budget across dated and supplemental schedules', async () => {
    mocks.getScheduleActivityEntriesForUser.mockResolvedValue(Array.from({ length: 1999 }, (_, i) => ({
      entry_id: `dated-${i}`, work_item_type: 'ticket', title: `Dated ${i}`, scheduled_start: new Date(),
      scheduled_end: new Date(), status: 'open', is_recurring: false,
    })));
    mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
    const query = queryReturning([
      { entry_id: 'ad-hoc-a', work_item_type: 'ad_hoc', title: 'Todo A', status: 'open', is_recurring: false },
      { entry_id: 'ad-hoc-b', work_item_type: 'ad_hoc', title: 'Todo B', status: 'open', is_recurring: false },
    ]);
    const facade = { table: vi.fn(() => query), tenantJoin: vi.fn(() => query) };
    mocks.tenantDb.mockReturnValue(facade);

    await expect(fetchScheduleActivities('owner-1', 'tenant-1', {})).rejects.toThrow(/incomplete.*output limit/i);
    expect(query.limit).toHaveBeenCalledWith(2);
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
