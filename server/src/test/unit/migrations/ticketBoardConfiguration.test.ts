import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TicketMigrationConfiguration } from '@/lib/migrations/types';
const mock = vi.hoisted(() => ({ knex: { fn: { now: () => 'now' } }, update: vi.fn(), scoped: vi.fn() }));
const rows: Record<string, Record<string, unknown>[]> = {
  boards: [{ board_id: 'a', priority_type: 'custom' }, { board_id: 'b', priority_type: 'itil' }],
  statuses: [{ status_id: 'sa', board_id: 'a', status_type: 'ticket' }, { status_id: 'sb', board_id: 'b', status_type: 'ticket' }],
  priorities: [
    { priority_id: 'pa', item_type: 'ticket', is_from_itil_standard: false },
    { priority_id: 'pb', item_type: 'ticket', is_from_itil_standard: true },
    { priority_id: 'project', item_type: 'project_task', is_from_itil_standard: false },
  ],
  categories: [{ category_id: 'ca', board_id: 'a', parent_category: null }, { category_id: 'cb', board_id: 'b', parent_category: null }, { category_id: 'child-b', board_id: 'b', parent_category: 'cb' }],
  migration_jobs: [{ migration_job_id: 'job', state: 'needs_configuration' }],
};
vi.mock('@alga-psa/db', () => ({ tenantDb: mock.scoped, createTenantKnex: async () => ({ knex: mock.knex }) }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ tenant: 'tenant-mc5', user_id: 'user' }) }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));
vi.mock('@/lib/migrations/MigrationReportService', () => ({ MigrationReportService: class {} }));
import { loadTicketBoardChoices } from '@/lib/migrations/ticketBoardConfiguration';
import { saveMigrationConfiguration } from '@/lib/migrations/migrationActions';
import { MigrationPlanner } from '@/lib/migrations/MigrationPlanner';

beforeEach(() => {
  vi.clearAllMocks();
  mock.scoped.mockImplementation((_knex, tenant) => {
    expect(tenant).toBe('tenant-mc5');
    return { table: (table: string) => {
      let values = [...(rows[table] ?? [])];
      const query: any = {
        where(filter: Record<string, unknown> | Function) { if (typeof filter === 'function') { values = values.filter((row) => !row.is_from_itil_standard); return query; } values = values.filter((row) => Object.entries(filter).every(([key, value]) => row[key] === value)); return query; },
        whereIn(column: string, allowed: unknown[]) { values = values.filter((row) => allowed.includes(row[column])); return query; },
        async distinct(column: string) {
          return Array.from(new Set(values.map((row) => row[column])), (value) => ({ [column]: value }));
        },
        whereRaw(sql: string) { if (/coalesce/i.test(sql)) values = values.filter((row) => !row.is_from_itil_standard); return query; },
        select() { return query; }, orderBy() { return query; },
        first() { return Promise.resolve(values[0]); }, update: mock.update,
        then(resolve: (data: unknown[]) => unknown) { return Promise.resolve(values).then(resolve); },
      };
      return query;
    } };
  });
});
const configuration = (boardId = 'b'): TicketMigrationConfiguration => ({ boardId, statusMapping: { Open: 'sb' }, priorityMapping: { Normal: 'pb' }, defaultRequesterClientId: 'client', categoryMapping: { Support: { categoryId: 'cb', subcategoryId: 'child-b' } } });

describe('board configuration server boundary', () => {
  it('uses board-owned statuses/categories and existing custom/ITIL ticket priority queries', async () => {
    const a = await loadTicketBoardChoices(mock.knex as never, 'tenant-mc5', 'a');
    const b = await loadTicketBoardChoices(mock.knex as never, 'tenant-mc5', 'b');
    expect(a.statuses.map((row) => row.id)).toEqual(['sa']);
    expect(b.statuses.map((row) => row.id)).toEqual(['sb']);
    expect(a.priorities.map((row) => row.id)).toEqual(['pa']);
    expect(b.priorities.map((row) => row.id)).toEqual(['pb']);
    expect(a.categories.map((row) => row.id)).toEqual(['ca']);
    expect(b.categories.map((row) => row.id)).toEqual(['cb', 'child-b']);
  });
  it('saves valid mappings and defaults without losing them', async () => {
    const tickets = { ...configuration(), defaultStatusId: 'sb', defaultPriorityId: 'pb' };
    await saveMigrationConfiguration('job', { tickets });
    expect(JSON.parse(mock.update.mock.calls[0][0].configuration)).toEqual({ tickets });
    expect(mock.update.mock.calls[0][0]).toMatchObject({ state: 'needs_configuration', preflighted_at: null });
  });
  it.each([
    { statusMapping: { Open: 'sa' } }, { priorityMapping: { Normal: 'pa' } },
    { defaultStatusId: 'sa' }, { defaultPriorityId: 'pa' }, { defaultCategoryId: 'ca' },
    { defaultSubcategoryId: 'child-b' }, { categoryMapping: { Support: { categoryId: 'ca' } } },
    { categoryMapping: { Support: { categoryId: 'cb', subcategoryId: 'ca' } } }, { boardId: 'missing' },
  ])('rejects stale/crafted choices before persistence: %j', async (patch) => {
    await expect(saveMigrationConfiguration('job', { tickets: { ...configuration(), ...patch } })).rejects.toThrow(/^BOARD_/);
    expect(mock.update).not.toHaveBeenCalled();
  });
  it('preflight blocks a saved cross-board selection even if it bypassed save', async () => {
    const planner = new MigrationPlanner(mock.knex as never, 'tenant-mc5');
    vi.spyOn(planner as any, 'checkNameMapping').mockResolvedValue([]);
    const issues = await (planner as any).checkTicketConfiguration('job', { tickets: configuration('a') });
    expect(issues).toContainEqual(expect.objectContaining({ code: 'CONFIG_TICKET_BOARD_MISMATCH', severity: 'blocking' }));
  });
});
