import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../test-utils/itilSqliteKnex';
import { TicketModel, ticketSchema } from '../ticketModel';
import { silentTicketCreation } from '../../lib/tickets/ticketLifecycleEvents';

vi.mock('../../lib/ticketActivity', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordTicketUpdateActivity: vi.fn(async () => null),
}));


vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<any>(),
  recordSeatTicketCreated: vi.fn(), recordTicketAssigneeChange: vi.fn(),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
}));
vi.mock('../../lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('../../services/numberingService', () => ({ SharedNumberingService: { getNextNumber: async () => '1' } }));
vi.mock('../../lib/ticketChecklists', () => ({ applyMatchingChecklistTemplates: vi.fn() }));
vi.mock('../../lib/tickets/boardDefaultWatchers', () => ({ applyBoardDefaultWatchers: async (_db: any, _tenant: any, _board: any, attributes: any) => attributes }));
vi.mock('../../lib/tickets/boardDefaultRouting', () => ({ resolveBoardDefaultRouting: async () => ({}), prepareBoardDefaultTeam: vi.fn() }));

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), board = randomUUID(), sourceBoard = randomUUID(), priority = randomUUID(), status = randomUUID();
const parent = randomUUID(), sourceParent = randomUUID(), child = randomUUID(), sourceChild = randomUUID(), custom = randomUUID();
beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE tickets (${Object.keys(ticketSchema.shape).map(key => `"${key}" text`).join(', ')});
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text, default_priority_id text);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, item_type text, is_from_itil_standard integer, itil_priority_level integer, order_number integer, color text);
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer);
    CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
    CREATE TABLE statuses (tenant text, status_id text, status_type text, board_id text);
  `);
  await fixture.db('boards').insert({ tenant, board_id: board, board_name: 'Second board', category_type: 'itil', priority_type: 'itil', default_priority_id: priority });
  await fixture.db('priorities').insert({ tenant, priority_id: priority, priority_name: 'Standard', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 3 });
  await fixture.db('statuses').insert({ tenant, status_id: status, status_type: 'ticket', board_id: board });
  for (const [id, boardId, parentId, standardId] of [
    [parent, board, null, 'hardware'], [sourceParent, sourceBoard, null, 'hardware'],
    [child, board, parent, 'server'], [sourceChild, sourceBoard, sourceParent, 'server'], [custom, sourceBoard, null, null],
  ]) await fixture.db('categories').insert({ tenant, category_id: id, category_name: 'Category', board_id: boardId, parent_category: parentId, standard_category_id: standardId });
});
afterEach(async () => fixture.close());
const input = () => ({ title: 'Normalization regression', client_id: randomUUID(), board_id: board, status_id: status, priority_id: priority });
const create = (fields: any, policy: 'refuse' | 'fallback') => TicketModel.createTicket(
  { ...input(), ...fields }, tenant, fixture.db as any, { boardFieldPolicy: policy }, silentTicketCreation('category normalization fixture')
);

it.each(['refuse', 'fallback'] as const)('create translates a cross-board child before checking its destination parent (%s)', async policy => {
  const created = await create({ category_id: parent, subcategory_id: sourceChild }, policy);
  expect(await fixture.db('tickets').where({ tenant, ticket_id: created.ticket_id }).first()).toMatchObject({ category_id: parent, subcategory_id: child });
});
it('fallback drops an incompatible category pair and still creates the ticket', async () => {
  const created = await create({ category_id: custom, subcategory_id: sourceChild }, 'fallback');
  expect(await fixture.db('tickets').where({ tenant, ticket_id: created.ticket_id }).first()).toMatchObject({ category_id: null, subcategory_id: null, priority_id: priority });
});
it('refuse still rejects an incompatible category pair', async () => {
  await expect(create({ category_id: custom, subcategory_id: sourceChild }, 'refuse')).rejects.toMatchObject({ code: 'BOARD_FIELD_RULE' });
  expect(await fixture.db('tickets')).toHaveLength(0);
});
it('update translates a supplied child against the retained destination parent', async () => {
  const created = await create({ category_id: parent }, 'refuse');
  await TicketModel.updateTicket(created.ticket_id, { subcategory_id: sourceChild }, tenant, fixture.db as any, TEST_ACTIVITY);
  expect(await fixture.db('tickets').where({ tenant, ticket_id: created.ticket_id }).first()).toMatchObject({ category_id: parent, subcategory_id: child });
});


const TEST_ACTIVITY = { actor: { actorType: 'system' as const }, source: 'system' as const };
