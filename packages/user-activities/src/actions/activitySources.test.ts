import knexFactory, { type Knex } from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityType, type ActivityFilters } from '@alga-psa/types';
import { createScheduleReadCursor } from '@alga-psa/shared/utils/scheduleReadCursor';

const mocks = vi.hoisted(() => ({ db: null as unknown, schedulePage: vi.fn() }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: mocks.db, tenant: TENANT }),
  withTransaction: async (_db: unknown, run: (trx: unknown) => unknown) => run(mocks.db),
}));
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/core')>(),
  isFeatureFlagEnabled: async () => true,
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/scheduling/actions/scheduleActivityCore', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/scheduling/actions/scheduleActivityCore')>(),
  getScheduleActivityEntriesPageForUser: mocks.schedulePage,
}));
// The viewer here is unrestricted: these tests are about paging and filtering, not record policy
// (that is covered by the DB-backed authorization suites).
vi.mock('@alga-psa/authorization/subject/tenantScope', () => ({
  probeTenantAuthorizationScope: async () => ({ publishedAssignments: false, resolverSubjects: false }),
}));
vi.mock('../../../scheduling/src/lib/scheduleReadPipeline', () => ({
  projectScheduleEntriesForViewer: async (_trx: unknown, _tenant: string, _viewer: unknown, entries: unknown[]) => entries,
}));

import {
  fetchMarketingActivities,
  fetchNotificationActivities,
  fetchNotificationActivitiesPagedInternal,
  fetchOpportunityActivities,
  fetchProjectActivities,
  fetchScheduleActivitiesPage,
  fetchTicketActivities,
  fetchTimeEntryActivities,
  fetchUserActivitiesForApi,
} from './activityAggregationActions';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const queries: Array<{ sql: string; bindings: unknown[] }> = [];
let rowsFor: (sql: string) => Record<string, unknown>[] = () => [];

/** The real query builder over a connection that records each query and answers from `rowsFor`. */
function recordingKnex(): Knex {
  const db = knexFactory({ client: 'pg' });
  Object.assign(db.client, {
    acquireConnection: async () => ({}),
    releaseConnection: async () => undefined,
    _query: async (_connection: unknown, query: any) => {
      queries.push({ sql: query.sql, bindings: query.bindings });
      const rows = rowsFor(query.sql);
      return { ...query, response: { command: 'SELECT', rows, rowCount: rows.length, fields: [] } };
    },
  });
  return db;
}

beforeEach(() => {
  queries.length = 0;
  rowsFor = () => [];
  mocks.db = recordingKnex();
  mocks.schedulePage.mockReset().mockResolvedValue({ entries: [], hasMore: false, nextCursor: null });
});

const two: ActivityFilters = { clientIds: ['c1', 'c2'] };
/** What a source asked the database under these filters. */
async function asked(run: (filters: ActivityFilters) => Promise<unknown>, filters: ActivityFilters) {
  queries.length = 0;
  await run(filters);
  return queries.map(({ sql, bindings }) => ({ sql, bindings: [...bindings] }));
}

describe('sources that know the client of an item', () => {
  const sources: Array<[string, (filters: ActivityFilters) => Promise<unknown>, string[]]> = [
    ['tickets', (filters) => fetchTicketActivities(USER, TENANT, filters), ['"tickets"."client_id"']],
    ['project tasks', (filters) => fetchProjectActivities(USER, TENANT, filters), ['"projects"."client_id"']],
    ['time entries', (filters) => fetchTimeEntryActivities(USER, TENANT, filters), ['"tickets"."client_id"', '"projects"."client_id"']],
    ['deal steps', (filters) => fetchOpportunityActivities(USER, TENANT, filters), ['"o"."client_id"']],
  ];

  it.each(sources)('%s: any of the clients matches', async (_name, run, columns) => {
    const [query] = await asked(run, two);
    for (const column of columns) expect(query.sql).toMatch(new RegExp(`${column.replace(/[."]/g, '\\$&')} in \\(\\$\\d+, \\$\\d+\\)`));
    expect(query.bindings.filter((value) => value === 'c1' || value === 'c2')).toEqual(columns.flatMap(() => ['c1', 'c2']));
  });

  it.each(sources)('%s: the older single client is a set of one', async (_name, run, columns) => {
    const single = await asked(run, { clientId: 'c1' });
    expect(single).toEqual(await asked(run, { clientIds: ['c1'] }));
    expect(single[0].bindings.filter((value) => value === 'c1')).toHaveLength(columns.length);
  });

  it.each(sources)('%s: no client means every client', async (_name, run, columns) => {
    const [query] = await asked(run, {});
    for (const column of columns) expect(query.sql).not.toContain(`${column} in`);
  });
});

describe('schedule entries', () => {
  const entry = (id: string, work_item_type: string, work_item_id: string | null) => ({
    entry_id: id, title: id, work_item_type, work_item_id, status: 'scheduled', assigned_user_ids: [USER],
    scheduled_start: new Date('2026-12-30T09:00:00Z'), scheduled_end: new Date('2026-12-30T10:00:00Z'),
    created_at: new Date('2026-12-01T00:00:00Z'), updated_at: new Date('2026-12-01T00:00:00Z'), tenant: TENANT,
  });

  it('shows the entries whose ticket or project task belongs to one of the clients', async () => {
    mocks.schedulePage.mockResolvedValue({
      entries: [
        entry('of-ticket', 'ticket', 't1'), entry('of-other-ticket', 'ticket', 't9'),
        entry('of-task', 'project_task', 'p1'), entry('of-nothing', 'ad_hoc', null),
      ],
      hasMore: false, nextCursor: null,
    });
    rowsFor = (sql) => {
      if (sql.includes('from "tickets"')) return [{ ticket_id: 't1' }];
      return sql.includes('from "project_tasks"') ? [{ task_id: 'p1' }] : [];
    };
    const page = await fetchScheduleActivitiesPage(USER, TENANT, two);
    expect(page.activities.map((activity) => activity.id).sort()).toEqual(['of-task', 'of-ticket']);
    expect(queries.map((query) => query.sql).filter((sql) => /client_id" in \(\$\d+, \$\d+\)/.test(sql))).toHaveLength(2);
    for (const query of queries) expect(query.bindings).toEqual(expect.arrayContaining(['c1', 'c2']));
    // The items of the person's own list have no client and are not asked for.
    expect(queries.some((query) => query.sql.includes('schedule_entries'))).toBe(false);
  });

  const range = { dateRangeStart: '2026-12-01T00:00:00.000Z', dateRangeEnd: '2026-12-31T00:00:00.000Z' } as ActivityFilters;
  /** The scope of a "load more" as the version before several clients wrote it. */
  const cursorFor = (client: unknown) => createScheduleReadCursor(
    ['activities-ad-hoc', TENANT, USER, range.dateRangeStart, range.dateRangeEnd, null, null, null, [], '', client,
      null, null, null, [], null, [], null, null, null, null, [], []],
    { entryId: USER },
    { kind: 'activities-ad-hoc', scheduleSourceComplete: true, rangeStart: range.dateRangeStart, rangeEnd: range.dateRangeEnd },
  );

  it.each([
    ['no client', null, {}],
    ['one client', 'c1', { clientId: 'c1' }],
    ['one client in the new form', 'c1', { clientIds: ['c1'] }],
    ['two clients in either order', ['c1', 'c2'], { clientIds: ['c2', 'c1'] }],
  ])('goes on from a cursor for %s', async (_name, scope, clients) => {
    await expect(fetchScheduleActivitiesPage(USER, TENANT, { ...range, ...clients, adHocContinuation: cursorFor(scope) }))
      .resolves.toMatchObject({ activities: [], scheduleSourceComplete: true });
  });

  it('refuses a cursor from another set of clients', async () => {
    await expect(fetchScheduleActivitiesPage(USER, TENANT, { ...range, ...two, adHocContinuation: cursorFor('c1') })).rejects.toThrow();
  });
});

describe('sources whose items have no client', () => {
  const sources: Array<[string, (filters: ActivityFilters) => Promise<unknown>, unknown]> = [
    ['notifications', (filters) => fetchNotificationActivities(USER, TENANT, filters), []],
    ['a page of notifications', (filters) => fetchNotificationActivitiesPagedInternal(USER, TENANT, filters), { activities: [], total: 0 }],
    ['marketing posts', (filters) => fetchMarketingActivities(USER, TENANT, filters, { user_id: USER }), []],
  ];

  it.each(sources)('%s: nothing under a client filter, and nothing is asked', async (_name, run, nothing) => {
    for (const filters of [two, { clientId: 'c1' }]) {
      await expect(run(filters)).resolves.toEqual(nothing);
    }
    expect(queries).toEqual([]);
  });

  it.each(sources)('%s: asked for without one', async (_name, run) => {
    rowsFor = (sql) => (sql.includes('count(') ? [{ count: '0' }] : []);
    await run({ types: [ActivityType.NOTIFICATION] });
    expect(queries.length).toBeGreaterThan(0);
  });
});

describe('what the optional columns show', () => {
  const ticket = (id: string, assigned_to: string | null) => ({
    ticket_id: id, title: id, status_name: 'Open', assigned_to, client_id: 'c1', client_name: 'Emerald City', board_id: 'b1',
    board_name: 'Service desk', is_closed: false, entered_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', tenant: TENANT,
  });

  it('looks the assignees of the shown rows up once', async () => {
    rowsFor = (sql) => {
      if (sql.includes('from "tickets"')) return [ticket('t1', 'u1'), ticket('t2', 'u2'), ticket('t3', 'u1'), ticket('t4', null), ticket('t5', 'u9')];
      return sql.includes('from "users"') ? [{ user_id: 'u1', first_name: 'Dorothy', last_name: 'Gale' }, { user_id: 'u2', first_name: null, username: 'toto' }] : [];
    };
    const filters: ActivityFilters = { types: [ActivityType.TICKET], sortBy: 'title' };
    const page = await fetchUserActivitiesForApi({ user_id: USER }, TENANT, { ...filters, includeAssigneeNames: true }, 1, 4);
    expect(page.activities.map((activity) => activity.assignedToNames)).toEqual([['Dorothy Gale'], ['toto'], ['Dorothy Gale'], []]);
    expect(page.activities[0]).toMatchObject({ clientName: 'Emerald City', boardName: 'Service desk' });
    const lookups = queries.filter((query) => query.sql.includes('from "users"'));
    expect(lookups).toHaveLength(1);
    expect(lookups[0].bindings).toEqual(expect.arrayContaining(['u1', 'u2']));
    expect(lookups[0].bindings).not.toContain('u9');

    // The cards and the mobile app do not ask, and would show the names.
    queries.length = 0;
    const plain = await fetchUserActivitiesForApi({ user_id: USER }, TENANT, filters, 1, 4);
    expect(plain.activities).toHaveLength(4);
    for (const activity of plain.activities) expect(activity.assignedToNames).toBeUndefined();
    expect(queries.some((query) => query.sql.includes('from "users"'))).toBe(false);
  });

  it('keeps an item without a client or a board in the list', async () => {
    const [tickets] = await asked((filters) => fetchTicketActivities(USER, TENANT, filters), {});
    expect(tickets.sql).toMatch(/left join "boards"/);
    const [tasks] = await asked((filters) => fetchProjectActivities(USER, TENANT, filters), {});
    expect(tasks.sql).toMatch(/left join "clients"/);
  });

  it('names the client of a deal step', async () => {
    rowsFor = () => [{ step_id: 's1', step_title: 'Call', due_at: '2026-12-30T00:00:00Z', step_status: 'planned', assigned_to: USER,
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', opportunity_id: 'o1', client_id: 'c1', client_name: 'Emerald City' }];
    await expect(fetchOpportunityActivities(USER, TENANT, {})).resolves.toMatchObject([{ clientId: 'c1', clientName: 'Emerald City' }]);
  });
});
