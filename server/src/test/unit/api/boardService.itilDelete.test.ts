import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BoardService } from '../../../lib/api/services/BoardService';
import { deleteBoardCore } from '@alga-psa/tickets/services/boardLifecycle';
import { attachRetainedCategoryFilterIds, translateStandardCategoryPairForBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const cleanup = vi.hoisted(() => vi.fn(async () => ({ prioritiesDeleted: 2, prioritiesSkippedReason: 'still used' })));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/core/config/deletion', () => ({
  countBoardChecklistApplyRules: async () => 0,
  countCoManagedBoardScopes: async () => 0,
  countLiveCoManagedEscalationsForBoard: async () => 0,
  describeBoardDependencies: async () => ({}),
}));
vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({ saveBoardTicketStatusesForBoard: vi.fn() }));
vi.mock('@alga-psa/tickets/services/itilStandardsService', () => ({ ItilStandardsService: { cleanupUnusedItilStandards: cleanup } }));

const tenant = randomUUID(), foreignTenant = randomUUID(), userId = randomUUID();
let fixture: ReturnType<typeof itilSqliteKnex>;
let service: BoardService;
const context = { tenant, userId } as any;
beforeEach(async () => {
  cleanup.mockClear();
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, is_default integer, category_type text, priority_type text);
    CREATE TABLE categories (tenant text, category_id text, board_id text, parent_category text,
      category_name text, is_from_itil_standard boolean, standard_category_id text);
    CREATE TABLE itil_category_remap (tenant text, remap_id text, kind text, board_id text,
      old_category_id text, standard_category_id text);
    CREATE TABLE tickets (tenant text, ticket_id text, board_id text, category_id text, subcategory_id text);
    CREATE TABLE priorities (tenant text, priority_id text);
    CREATE TABLE statuses (tenant text, status_id text, board_id text, status_type text);
    CREATE TABLE email_sender_routes (tenant text, board_id text, route_type text);
    CREATE TABLE recurring_ticket_definitions (tenant text, board_id text, archived_at text);
  `);
  for (const table of ['inbound_ticket_defaults', 'ticket_templates', 'canned_responses',
    'board_auto_close_rules', 'board_notification_rules', 'client_portal_visibility_group_boards', 'tag_definitions']) {
    fixture.sqlite.exec(`CREATE TABLE ${table} (tenant text, board_id text)`);
  }
  await fixture.db('boards').insert([
    { tenant, board_id: 'last', category_type: 'itil', priority_type: 'itil', is_default: false },
    { tenant: foreignTenant, board_id: 'last', category_type: 'itil', priority_type: 'itil', is_default: false },
  ]);
  await fixture.db('categories').insert([
    { tenant, category_id: 'unused', board_id: 'last' },
    { tenant: foreignTenant, category_id: 'unused', board_id: 'last' },
  ]);
  await fixture.db('priorities').insert({ tenant, priority_id: 'standard' });
  service = new BoardService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
  vi.spyOn(service as any, 'mutationTransaction').mockImplementation((_context: any, work: any) =>
    fixture.db.transaction(trx => work(trx, tenant)));
});
afterEach(async () => fixture.close());
const coreDelete = (options: Parameters<typeof deleteBoardCore>[4]) => fixture.db.transaction(trx =>
  deleteBoardCore({ db: fixture.db, trx }, tenant, { userId }, 'last', options));

it('REST deletes the last unused ITIL board, preserves shared priorities and other tenants', async () => {
  await expect(service.delete('last', context)).resolves.toBeUndefined();
  expect(await fixture.db('boards').where({ tenant })).toEqual([]);
  expect(await fixture.db('categories').where({ tenant })).toEqual([]);
  expect(await fixture.db('priorities').where({ tenant })).toHaveLength(1);
  expect(await fixture.db('boards').where({ tenant: foreignTenant })).toHaveLength(1);
  expect(await fixture.db('categories').where({ tenant: foreignTenant })).toHaveLength(1);
  expect(cleanup).not.toHaveBeenCalled();
});

it('web confirmation can delete without opting into shared priority cleanup', async () => {
  expect(await coreDelete({ force: true })).toMatchObject({ success: false, code: 'LAST_ITIL_BOARD' });
  expect(await coreDelete({ force: true, confirmLastItilBoard: true })).toMatchObject({ success: true });
  expect(cleanup).not.toHaveBeenCalled();
});

it('preserves post-deployment parent/child identities for views, boardless rules and workflow selections after deletion', async () => {
  await fixture.db('boards').insert({ tenant, board_id: 'surviving', category_type: 'itil', priority_type: 'itil' });
  const lastHardware = randomUUID(), lastLaptop = randomUUID(), survivingHardware = randomUUID(), survivingLaptop = randomUUID(), foreignOnly = randomUUID();
  const copies = ['last', 'surviving'].flatMap(board => [
    { tenant, board_id: board, category_id: board === 'last' ? lastHardware : survivingHardware, category_name: 'Hardware', parent_category: null,
      standard_category_id: 'hardware', is_from_itil_standard: true },
    { tenant, board_id: board, category_id: board === 'last' ? lastLaptop : survivingLaptop, category_name: 'Laptop', parent_category: board === 'last' ? lastHardware : survivingHardware,
      standard_category_id: 'laptop', is_from_itil_standard: true },
  ]);
  await fixture.db('categories').insert(copies);
  await fixture.db('tickets').insert({ tenant, ticket_id: 'surviving-ticket', board_id: 'surviving',
    category_id: survivingHardware, subcategory_id: survivingLaptop });
  // These copies were seeded after deployment: there is deliberately no migration journal.
  const matched = async (path: string, id: string) => {
    const predicate = compilePredicateFragment(createTicketQuerySchema(), {
      join: 'and', clauses: [{ path, operator: 'equals', value: id }],
    }, { rootAlias: 't', tenant });
    return fixture.db('tickets as t').where('t.tenant', tenant).whereRaw(predicate.sql, predicate.bindings).pluck('ticket_id');
  };
  for (const [path, id] of [['category_id', lastHardware], ['subcategory_id', lastLaptop]]) {
    expect(await matched(path, id)).toEqual(['surviving-ticket']);
  }
  const ticketBefore = await fixture.db('tickets').where({ tenant }).first();
  // A foreign retained identity with the same source id must neither suppress journaling nor
  // supply a standard mapping in this tenant.
  await fixture.db('itil_category_remap').insert([
    { tenant: foreignTenant, old_category_id: lastHardware, standard_category_id: 'hardware' },
    { tenant: foreignTenant, old_category_id: foreignOnly, standard_category_id: 'hardware' },
  ]);
  await service.delete('last', context);
  expect(await fixture.db('categories').where({ tenant, board_id: 'last' })).toEqual([]);
  expect(await fixture.db('itil_category_remap').where({ tenant })).toHaveLength(2);
  expect(await fixture.db('tickets').where({ tenant }).first()).toEqual(ticketBefore);
  for (const [path, id] of [['category_id', lastHardware], ['subcategory_id', lastLaptop]]) {
    expect(await matched(path, id)).toEqual(['surviving-ticket']);
  }
  expect(await matched('category_id', foreignOnly)).toEqual([]);
  expect(await translateStandardCategoryPairForBoard(fixture.db, tenant, 'surviving', lastHardware, lastLaptop))
    .toEqual({ categoryId: survivingHardware, subcategoryId: survivingLaptop });
  expect(await translateStandardCategoryPairForBoard(fixture.db, tenant, 'surviving', foreignOnly))
    .toEqual({ categoryId: foreignOnly, subcategoryId: null });
  const options = await attachRetainedCategoryFilterIds(fixture.db, tenant, copies.filter(row => row.board_id === 'surviving'));
  expect(options.map(row => row.retained_filter_ids)).toEqual([[lastHardware], [lastLaptop]]);
});

it('rolls category identities back with a failed board deletion transaction', async () => {
  await fixture.db('categories').where({ tenant, category_id: 'unused' }).update({ standard_category_id: 'hardware' });
  await expect(fixture.db.transaction(async trx => {
    expect(await deleteBoardCore({ db: fixture.db, trx }, tenant, { userId }, 'last',
      { force: true, confirmLastItilBoard: true })).toMatchObject({ success: true });
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  expect(await fixture.db('itil_category_remap').where({ tenant })).toEqual([]);
  expect(await fixture.db('categories').where({ tenant, category_id: 'unused' }).first()).toBeDefined();
  expect(await fixture.db('boards').where({ tenant, board_id: 'last' }).first()).toBeDefined();
});

it.each(['default', 'tickets', 'inbound_ticket_defaults', 'ticket_templates', 'email_sender_routes'])
('REST confirmation still blocks %s dependencies', async dependency => {
  if (dependency === 'default') await fixture.db('boards').where({ tenant }).update({ is_default: true });
  else await fixture.db(dependency).insert({ tenant, board_id: 'last',
    ...(dependency === 'tickets' ? { ticket_id: 'used' } : {}),
    ...(dependency === 'email_sender_routes' ? { route_type: 'board' } : {}),
  });
  await expect(service.delete('last', context)).rejects.toMatchObject({ statusCode: 409 });
  expect(await fixture.db('boards').where({ tenant })).toHaveLength(1);
  expect(cleanup).not.toHaveBeenCalled();
});

it('returns translation counts for retained categories and optional cleanup, without English success text', async () => {
  await fixture.db('categories').insert({ tenant, category_id: 'used', board_id: 'last', parent_category: null });
  await fixture.db('tickets').insert({ tenant, ticket_id: 'elsewhere', board_id: 'other', category_id: 'used' });
  const result = await coreDelete({ force: true, cleanupItil: true });
  expect(result).toMatchObject({ success: true,
    messageKey: 'ticketing.boards.messages.success.deletedWithCategories',
    messageParams: { deletedCount: 1, retainedCount: 1 },
    itilCleanup: { prioritiesDeleted: 2, prioritiesRetained: true },
  });
  expect(result.message).toBeUndefined();
  expect(await fixture.db('categories').where({ tenant, category_id: 'used' }).first()).toMatchObject({ board_id: null });
  expect(await fixture.db('tickets').where({ tenant }).first()).toMatchObject({ category_id: 'used' });
  expect(cleanup).toHaveBeenCalledTimes(1);
});
