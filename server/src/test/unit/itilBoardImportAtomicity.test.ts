import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex, PRIORITY_REFERRER_TABLES_SQL } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), otherTenant = randomUUID(), userId = randomUUID();
const published = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: 'internal' }, { tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(), createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: published }));
vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({ saveBoardTicketStatusesForBoard: vi.fn() }));

import { importReferenceData } from '@alga-psa/reference-data/actions/referenceDataActions';
import { clearBoardCreatorForTest } from '@alga-psa/reference-data/lib/boardCreator';
import { registerBoardLifecycle } from '@alga-psa/tickets/services/registerBoardLifecycle';
import { clearSlaIntegrationHooksForTest, registerItilSlaConfigurationHook } from '@alga-psa/tickets/lib/slaIntegrationHooks';

beforeEach(async () => {
  fixture = itilSqliteKnex();
  published.mockReset();
  clearSlaIntegrationHooksForTest();
  registerBoardLifecycle();
  fixture.sqlite.exec(`
    CREATE TABLE standard_boards (id text, board_name text, display_order integer, category_type text, priority_type text);
    CREATE TABLE boards (tenant text, board_id text DEFAULT (lower(hex(randomblob(16)))), board_name text,
      description text, display_order integer, is_default integer, is_inactive integer,
      category_type text, priority_type text, default_priority_id text, default_assigned_to text,
      default_assigned_team_id text, manager_user_id text, sla_policy_id text,
      inbound_reply_reopen_enabled integer, inbound_reply_reopen_cutoff_hours integer,
      inbound_reply_reopen_status_id text, inbound_reply_ai_ack_suppression_enabled integer,
      client_portal_visible integer, use_client_default_contact_group integer, is_pinned integer, enable_live_ticket_timer integer);
    CREATE TABLE standard_priorities (priority_id text, priority_name text, item_type text, itil_priority_level integer,
      is_itil_standard integer, order_number integer, color text);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, item_type text,
      is_from_itil_standard integer, itil_priority_level integer, order_number integer,
      color text, created_by text, created_at text, updated_at text);
    CREATE TABLE standard_categories (id text, category_name text, parent_category_uuid text, display_order integer, is_itil_standard integer);
    CREATE TABLE standard_statuses (item_type text, display_order integer, name text);
    CREATE TABLE statuses (tenant text, board_id text, status_id text, status_type text);
    CREATE TABLE categories (tenant text, board_id text, category_id text);
    CREATE TABLE tenants (tenant text, product_code text);
    CREATE TABLE sla_policies (tenant text, sla_policy_id text);
  `);
  fixture.sqlite.exec(PRIORITY_REFERRER_TABLES_SQL);
  await fixture.db('tenants').insert({ tenant, product_code: 'psa' });
  await fixture.db('boards').insert({ tenant: otherTenant, board_id: 'foreign-board', board_name: 'Existing' });
  await fixture.db('standard_boards').insert([
    { id: 'custom', board_name: 'Custom import', display_order: 1, category_type: 'custom', priority_type: 'custom' },
    { id: 'itil', board_name: 'ITIL import', display_order: 2, category_type: 'itil', priority_type: 'itil' },
  ]);
  await fixture.db('standard_priorities').insert([
    { priority_id: 'std-routine', priority_name: 'Routine', item_type: 'ticket', itil_priority_level: 3, is_itil_standard: true, order_number: 3, color: '#00ff00' },
    { priority_id: 'std-critical', priority_name: 'Critical', item_type: 'ticket', itil_priority_level: 1, is_itil_standard: true, order_number: 1, color: '#ff0000' },
  ]);
  await fixture.db('priorities').insert({ tenant, priority_id: 'custom-priority', priority_name: 'Critical', item_type: 'ticket', is_from_itil_standard: false, order_number: 1 });
});

afterEach(async () => {
  clearBoardCreatorForTest();
  clearSlaIntegrationHooksForTest();
  await fixture.close();
});

async function expectRollback() {
  expect(await fixture.db('boards').where({ tenant })).toEqual([]);
  expect(await fixture.db('boards').where({ tenant: otherTenant }).pluck('board_id')).toEqual(['foreign-board']);
  expect(await fixture.db('priorities').where({ tenant }).select('priority_id', 'priority_name', 'is_from_itil_standard'))
    .toEqual([{ priority_id: 'custom-priority', priority_name: 'Critical', is_from_itil_standard: false }]);
  for (const table of ['categories', 'statuses', 'sla_policies']) {
    expect(await fixture.db(table).where({ tenant })).toEqual([]);
  }
  expect(published).not.toHaveBeenCalled();
}

it('T294: adopts an unused unflagged matching priority during ITIL board import', async () => {
  // Pre-fix tenants may already have an unflagged priority named Critical that nothing uses.
  // Importing an ITIL board adopts it in place instead of throwing a name collision.
  const ids = ['itil'];
  registerItilSlaConfigurationHook(async () => ({ created: false }));
  const result: any = await importReferenceData('boards', ids);
  expect(result.skipped).toEqual([]);
  expect(result.imported).toHaveLength(ids.length);

  const itilBoard = await fixture.db('boards').where({ tenant, priority_type: 'itil' }).first();
  expect(itilBoard).toBeTruthy();
  const priorities = await fixture.db('priorities')
    .where({ tenant, item_type: 'ticket' })
    .orderBy('itil_priority_level', 'asc');
  expect(priorities.map((row: any) => ({
    priority_name: row.priority_name,
    is_from_itil_standard: Boolean(row.is_from_itil_standard),
    itil_priority_level: row.itil_priority_level,
  }))).toEqual([
    { priority_name: 'Critical', is_from_itil_standard: true, itil_priority_level: 1 },
    { priority_name: 'Routine', is_from_itil_standard: true, itil_priority_level: 3 },
  ]);
  expect(priorities.find((row: any) => row.priority_name === 'Critical')?.priority_id).toBe('custom-priority');
  expect(itilBoard.default_priority_id).toBe(priorities.find((row: any) => row.itil_priority_level === 3)?.priority_id);
});

it.each([['itil'], ['custom', 'itil']])('T294: rolls back the import on an in-use ITIL priority-name collision (%j)', async (...ids) => {
  // The actual importer, registered lifecycle, transaction wrapper and ITIL seeder run here.
  // Routine is seeded before Critical collides; the batch also exercises a preceding board
  // whose complete lifecycle already queued BOARD_CREATED before the failing item starts.
  await fixture.db('tickets').insert({ tenant, priority_id: 'custom-priority' });
  await expect(importReferenceData('boards', ids)).rejects.toMatchObject({
    code: 'BOARD_LIFECYCLE_REFUSED',
    messageKey: 'features/tickets:errors.board.itilPriorityNameCollision',
    messageParams: { priority: 'Critical' },
  });
  await expectRollback();
  expect(await fixture.db('priorities').where({ tenant, priority_id: 'custom-priority' }).first())
    .toMatchObject({ is_from_itil_standard: false, itil_priority_level: null });
});

it('T294: a custom board imported first takes the priority as its default, so the ITIL board reports it', async () => {
  // No ticket uses it, but the custom board's default does: another board's default counts.
  await expect(importReferenceData('boards', ['custom', 'itil'])).rejects.toMatchObject({
    messageKey: 'features/tickets:errors.board.itilPriorityNameCollision',
    messageParams: { priority: 'Critical' },
  });
  await expectRollback();
});

it('onboarding sequence: importing standard priorities then ITIL standard boards succeeds with valid ITIL priorities', async () => {
  await fixture.db('priorities').where({ tenant }).delete();
  registerItilSlaConfigurationHook(async () => ({ created: false }));

  const priorityResult: any = await importReferenceData('priorities', undefined, { item_type: 'ticket' });
  expect(priorityResult.skipped).toEqual([]);
  expect(priorityResult.imported).toHaveLength(2);
  expect(priorityResult.imported.every((row: any) => Boolean(row.is_from_itil_standard))).toBe(true);

  const boardResult: any = await importReferenceData('boards', ['itil']);
  expect(boardResult.skipped).toEqual([]);
  expect(boardResult.imported).toHaveLength(1);

  const itilBoard = await fixture.db('boards').where({ tenant, priority_type: 'itil' }).first();
  const mediumPriority = await fixture.db('priorities').where({ tenant, itil_priority_level: 3 }).first();
  expect(itilBoard.default_priority_id).toBe(mediumPriority.priority_id);
});

it('T294: rolls back board, seeded priorities and partial SLA setup on a later failure', async () => {
  await fixture.db('standard_priorities').where({ priority_name: 'Critical' }).delete();
  registerItilSlaConfigurationHook(async (trx, scope, boardId) => {
    await trx('sla_policies').insert({ tenant: scope, sla_policy_id: 'partial-policy' });
    await trx('boards').where({ tenant: scope, board_id: boardId }).update({ sla_policy_id: 'partial-policy' });
    throw new Error('SLA setup failed');
  });
  await expect(importReferenceData('boards', ['custom', 'itil'])).rejects.toThrow('SLA setup failed');
  await expectRollback();
});

it('T294: still commits successful board imports and publishes the final row once', async () => {
  const result = await importReferenceData('boards', ['custom']);
  expect(result.skipped).toEqual([]);
  expect(result.imported).toHaveLength(1);
  const board = await fixture.db('boards').where({ tenant }).first();
  expect(board.default_priority_id).toBe('custom-priority');
  expect(published).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    eventType: 'BOARD_CREATED', payload: expect.objectContaining({ changes: { after: board } }),
  }));
});

it('T194: refuses an unregistered creator without inserting a board', async () => {
  clearBoardCreatorForTest();
  await expect(importReferenceData('boards', ['itil'])).rejects.toThrow('No board create is registered');
  await expectRollback();
});
