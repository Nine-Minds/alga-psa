/**
 * Behaviour contract for the standard-reference-data importer.
 *
 * Four settings screens drive this action (boards, ticket categories, project
 * task statuses, project statuses). It copies rows out of the shared standard
 * library into the tenant's own tables, so a mis-resolved conflict here shows up
 * later as a duplicate status nobody can explain.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnexMock = vi.hoisted(() => vi.fn());
const withTransactionMock = vi.hoisted(() => vi.fn());
const publishEventMock = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal' as string, tenant: 'tenant-1' },
  hasPermission: vi.fn(async (..._args: any[]) => true),
}));

/** Rows each table should return, keyed by table name. */
const tables = vi.hoisted(() => new Map<string, any[]>());

/**
 * Chainable, awaitable query stub. Builder methods return the builder; awaiting
 * it yields the rows registered for its table, `.first()` yields the head, and
 * an insert echoes its payload back so `.returning()` behaves like Postgres.
 */
function queryFor(table: string): any {
  let pending: any[] | null = null;
  const rows = () => pending ?? tables.get(table) ?? [];

  const builder: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: any) => unknown) => resolve(rows());
        }
        if (prop === 'first') return async () => rows()[0];
        if (prop === 'insert') {
          return (payload: any) => {
            pending = Array.isArray(payload) ? payload : [payload];
            return builder;
          };
        }
        return () => builder;
      },
    },
  );
  return builder;
}

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn(authState.user, { tenant: 'tenant-1' }, ...args),
  hasPermission: (...args: any[]) => authState.hasPermission(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  tenantDb: () => ({ table: (name: string) => queryFor(name) }),
  withTransaction: withTransactionMock,
}));

vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: publishEventMock, publishWorkflowEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));

import { importReferenceData } from './referenceDataActions';

/** knex is callable — `db('standard_priorities')` — as well as an object. */
function makeKnex() {
  const knex: any = (table: string) => queryFor(table);
  knex.raw = () => queryFor('__raw__');
  knex.fn = { now: () => new Date().toISOString() };
  return knex;
}

beforeEach(() => {
  vi.clearAllMocks();
  authState.user = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' };
  authState.hasPermission.mockResolvedValue(true);
  tables.clear();
  const knex = makeKnex();
  createTenantKnexMock.mockResolvedValue({ knex, tenant: 'tenant-1' });
  withTransactionMock.mockImplementation(async (_db: unknown, cb: any) => cb(knex));
});

describe('board import authorization', () => {
  it('denies without ticket_settings:create before opening a database connection', async () => {
    authState.hasPermission.mockResolvedValue(false);

    const result = await importReferenceData('boards', ['board-1']);

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(authState.hasPermission).toHaveBeenCalledWith(
      authState.user,
      'ticket_settings',
      'create',
      undefined,
    );
    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(withTransactionMock).not.toHaveBeenCalled();
  });

  it('denies a client principal before opening a database connection', async () => {
    authState.user.user_type = 'client';

    const result = await importReferenceData('boards', ['board-1']);

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(authState.hasPermission).not.toHaveBeenCalled();
    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(withTransactionMock).not.toHaveBeenCalled();
  });
});

describe('required filters', () => {
  it('refuses to import categories without a board', async () => {
    // Categories live under a board; importing without one would strand them.
    await expect(importReferenceData('categories', undefined, {})).rejects.toThrow(/Board ID is required/i);
  });

  it('refuses to import ticket statuses without a board', async () => {
    await expect(
      importReferenceData('statuses', undefined, { item_type: 'ticket' }),
    ).rejects.toThrow(/Board ID is required/i);
  });

  it('allows non-ticket statuses without a board', async () => {
    tables.set('standard_statuses', []);
    await expect(
      importReferenceData('statuses', undefined, { item_type: 'project_task' }),
    ).resolves.toBeDefined();
  });

  it('validates before opening a database connection', async () => {
    await importReferenceData('categories', undefined, {}).catch(() => undefined);
    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });
});

describe('selection', () => {
  it('imports only the ids the caller selected', async () => {
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Low', order_number: 1, item_type: 'ticket' },
      { priority_id: 'p2', priority_name: 'High', order_number: 2, item_type: 'ticket' },
    ]);
    tables.set('priorities', []);

    const result: any = await importReferenceData('priorities', ['p2']);

    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].priority_name).toBe('High');
  });

  it('imports everything available when no ids are given', async () => {
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Low', order_number: 1, item_type: 'ticket' },
      { priority_id: 'p2', priority_name: 'High', order_number: 2, item_type: 'ticket' },
    ]);
    tables.set('priorities', []);

    const result: any = await importReferenceData('priorities');

    expect(result.imported).toHaveLength(2);
  });
});

describe('conflict resolutions', () => {
  const onePriority = () => {
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Urgent', order_number: 1, item_type: 'ticket' },
    ]);
    tables.set('priorities', []);
  };

  it('skips an item the operator chose to skip, and says why', async () => {
    onePriority();

    const result: any = await importReferenceData('priorities', ['p1'], undefined, {
      p1: { action: 'skip' },
    });

    expect(result.imported).toHaveLength(0);
    expect(result.skipped).toEqual([{ name: 'Urgent', reason: 'Skipped by user' }]);
  });

  it('applies a rename to the field that names this kind of item', async () => {
    onePriority();

    const result: any = await importReferenceData('priorities', ['p1'], undefined, {
      p1: { action: 'rename', newName: 'Critical' },
    });

    expect(result.imported[0].priority_name).toBe('Critical');
  });

  it('applies a rename to category_name for service categories', async () => {
    // Regression: the rename resolution used to write the generic `name` field,
    // an unknown column on service_categories, which aborted the whole import
    // transaction (Postgres poisons the tx on any error).
    tables.set('standard_service_categories', [
      { id: 'sc1', category_name: 'Consulting', description: 'Consulting services', display_order: 8 },
    ]);
    tables.set('service_categories', []);

    const result: any = await importReferenceData('service_categories', ['sc1'], undefined, {
      sc1: { action: 'rename', newName: 'Advisory' },
    });

    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].category_name).toBe('Advisory');
    expect(result.imported[0]).not.toHaveProperty('name');
  });

  it('applies a reorder to the order field this kind of item uses', async () => {
    onePriority();

    const result: any = await importReferenceData('priorities', ['p1'], undefined, {
      p1: { action: 'reorder', newOrder: 42 },
    });

    expect(result.imported[0].order_number).toBe(42);
  });

  it('skips an item whose name already exists in the tenant', async () => {
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Urgent', order_number: 1, item_type: 'ticket' },
    ]);
    // A row already present under that name makes conflictCheck report a clash.
    tables.set('priorities', [{ priority_name: 'Urgent', item_type: 'ticket' }]);

    const result: any = await importReferenceData('priorities', ['p1']);

    expect(result.imported).toHaveLength(0);
    expect(result.skipped).toEqual([{ name: 'Urgent', reason: 'Already exists' }]);
  });

  it('lets an explicit rename proceed past the duplicate check', async () => {
    // The operator has already been shown the clash and answered it; re-running
    // the name check would skip the row they just resolved.
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Urgent', order_number: 1, item_type: 'ticket' },
    ]);
    tables.set('priorities', [{ priority_name: 'Urgent', item_type: 'ticket' }]);

    const result: any = await importReferenceData('priorities', ['p1'], undefined, {
      p1: { action: 'rename', newName: 'Urgent (imported)' },
    });

    expect(result.imported).toHaveLength(1);
    expect(result.imported[0].priority_name).toBe('Urgent (imported)');
  });
});

describe('tenant scoping', () => {
  it('stamps the caller\'s tenant and user on every imported row', async () => {
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Urgent', order_number: 1, item_type: 'ticket' },
    ]);
    tables.set('priorities', []);

    const result: any = await importReferenceData('priorities', ['p1']);

    expect(result.imported[0]).toMatchObject({ tenant: 'tenant-1', created_by: 'user-1' });
  });
});

describe('ITIL priority metadata propagation', () => {
  it('writes is_from_itil_standard and itil_priority_level for ITIL standard priorities', async () => {
    tables.set('standard_priorities', [
      { priority_id: 'p1', priority_name: 'Critical', order_number: 1, color: '#ef4444', item_type: 'ticket', is_itil_standard: true, itil_priority_level: 1 },
      { priority_id: 'p2', priority_name: 'High', order_number: 2, color: '#f97316', item_type: 'ticket', is_itil_standard: true, itil_priority_level: 2 },
      { priority_id: 'p3', priority_name: 'Medium', order_number: 3, color: '#eab308', item_type: 'ticket', is_itil_standard: true, itil_priority_level: 3 },
      { priority_id: 'p4', priority_name: 'Low', order_number: 4, color: '#22c55e', item_type: 'ticket', is_itil_standard: true, itil_priority_level: 4 },
      { priority_id: 'p5', priority_name: 'Planning', order_number: 5, color: '#3b82f6', item_type: 'ticket', is_itil_standard: true, itil_priority_level: 5 },
    ]);
    tables.set('priorities', []);

    const result: any = await importReferenceData('priorities');

    expect(result.imported).toHaveLength(5);
    expect(result.imported.map((row: any) => ({
      priority_name: row.priority_name,
      is_from_itil_standard: row.is_from_itil_standard,
      itil_priority_level: row.itil_priority_level,
    }))).toEqual([
      { priority_name: 'Critical', is_from_itil_standard: true, itil_priority_level: 1 },
      { priority_name: 'High', is_from_itil_standard: true, itil_priority_level: 2 },
      { priority_name: 'Medium', is_from_itil_standard: true, itil_priority_level: 3 },
      { priority_name: 'Low', is_from_itil_standard: true, itil_priority_level: 4 },
      { priority_name: 'Planning', is_from_itil_standard: true, itil_priority_level: 5 },
    ]);
  });

  it('writes is_from_itil_standard=false and itil_priority_level=null for non-ITIL standard priorities', async () => {
    tables.set('standard_priorities', [
      { priority_id: 'np1', priority_name: 'Normal', order_number: 1, color: '#64748b', item_type: 'project_task', is_itil_standard: false, itil_priority_level: 3 },
      { priority_id: 'np2', priority_name: 'Backlog', order_number: 2, color: '#94a3b8', item_type: 'project_task' },
    ]);
    tables.set('priorities', []);

    const result: any = await importReferenceData('priorities');

    expect(result.imported).toHaveLength(2);
    expect(result.imported.map((row: any) => ({
      priority_name: row.priority_name,
      is_from_itil_standard: row.is_from_itil_standard,
      itil_priority_level: row.itil_priority_level,
    }))).toEqual([
      { priority_name: 'Normal', is_from_itil_standard: false, itil_priority_level: null },
      { priority_name: 'Backlog', is_from_itil_standard: false, itil_priority_level: null },
    ]);
  });
});


describe('category import board rules (R2)', () => {
  it('refuses without ticket_settings:update before reading or writing persistence', async () => {
    authState.hasPermission.mockResolvedValue(false);
    tables.set('boards', [{ board_id: 'board-1', category_type: 'custom' }]);
    tables.set('standard_categories', [{ id: 'c1', category_name: 'Hardware' }]);

    const result = await importReferenceData('categories', ['c1'], { board_id: 'board-1' });

    expect(result).toMatchObject({
      permissionError: 'Permission denied: Cannot update ticket settings',
      messageKey: 'features/tickets:errors.settings.updateDenied',
    });
    expect(authState.hasPermission).toHaveBeenCalledWith(authState.user, 'ticket_settings', 'update');
    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(withTransactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('refuses an ITIL destination before inserting any category', async () => {
    tables.set('boards', [{ board_id: 'board-1', category_type: 'itil' }]);
    tables.set('standard_categories', [{ id: 'c1', category_name: 'Hardware' }]);
    await expect(importReferenceData('categories', ['c1'], { board_id: 'board-1' }))
      .rejects.toThrow('Cannot add categories');
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('imports into a custom destination with no standard link', async () => {
    tables.set('boards', [{ board_id: 'board-1', category_type: 'custom' }]);
    tables.set('standard_categories', [{ id: 'c1', category_name: 'Hardware' }]);
    const result: any = await importReferenceData('categories', ['c1'], { board_id: 'board-1' });
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0]).toMatchObject({ board_id: 'board-1', category_name: 'Hardware' });
    expect(result.imported[0].standard_category_id).toBeUndefined();
    expect(authState.hasPermission).toHaveBeenCalledWith(authState.user, 'ticket_settings', 'update');
  });

  it('refuses a deleted or foreign destination', async () => {
    await expect(importReferenceData('categories', [], { board_id: 'missing' }))
      .rejects.toThrow('selected board no longer exists');
  });
});
