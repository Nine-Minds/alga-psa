import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BoardService } from '../../../lib/api/services/BoardService';
import { deleteBoardCore } from '@alga-psa/tickets/services/boardLifecycle';
import { itilSqliteKnex } from '../../../../test-utils/itilSqliteKnex';

const cleanup = vi.hoisted(() => vi.fn(async () => ({ prioritiesDeleted: 2, prioritiesSkippedReason: 'still used' })));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/core/config/deletion', () => ({
  countBoardChecklistApplyRules: async () => 0,
  countCoManagedBoardScopes: async () => 0,
  countLiveCoManagedEscalationsForBoard: async () => 0,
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
    CREATE TABLE categories (tenant text, category_id text, board_id text, parent_category text);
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
