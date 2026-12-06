import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
let permitted = true;
const tenant = randomUUID(), otherTenant = randomUUID(), userId = randomUUID();
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: 'internal' }, { tenant }, ...args), hasPermission: async () => permitted }));
// Category reads are board-scoped for restricted callers only; a plain MSP caller is unrestricted.
vi.mock('@alga-psa/shared/lib/boardOptionAccess', () => ({
  readableBoardIdsForOptions: vi.fn().mockResolvedValue(null),
  mayReadBoardOptions: vi.fn().mockResolvedValue(true),
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: fixture.db }) }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('../../lib/api/middleware/apiMiddleware', async () => await import('../../lib/api/middleware/apiErrors'));
import { createCategory, updateCategory, createTicketCategory, updateTicketCategory, deleteCategory, validateCategoryDeletion } from '@alga-psa/tickets/actions/ticketCategoryActions';
import { findBoardFieldProblems, prepareTicketFieldPatch } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { CategoryService } from '../../lib/api/services/CategoryService';
import { deleteEntityWithValidation } from '@alga-psa/core/server';

let service: CategoryService;
const context = { tenant, userId } as any;
beforeEach(async () => {
  vi.clearAllMocks();
  permitted = true;
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text, default_priority_id text);
    CREATE TABLE categories (tenant text, category_id text DEFAULT (lower(hex(randomblob(16)))), category_name text, display_order integer, board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer, created_by text, created_at text);
    CREATE TABLE itil_category_remap (tenant text, kind text, old_category_id text, standard_category_id text);
  `);
  await fixture.db('boards').insert([
    { tenant, board_id: 'custom', category_type: 'custom' },
    { tenant, board_id: 'other', category_type: 'custom' },
    { tenant, board_id: 'itil', category_type: 'itil' },
  ]);
  await fixture.db('categories').insert([
    { tenant, category_id: 'own', category_name: 'Own', board_id: 'custom', standard_category_id: null },
    { tenant, category_id: 'parent', category_name: 'Parent', board_id: 'custom', standard_category_id: null },
    { tenant, category_id: 'standard', category_name: 'Hardware', board_id: 'itil', standard_category_id: 'hardware' },
    { tenant: otherTenant, category_id: 'foreign', category_name: 'Foreign', board_id: 'custom', standard_category_id: null },
  ]);
  service = new CategoryService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
});

it('T300: denied deletion supplies a locale key and leaves categories untouched', async () => {
  permitted = false;
  const before = await fixture.db('categories').select('*');
  expect(await deleteCategory('own')).toMatchObject({
    success: false, canDelete: false, code: 'PERMISSION_DENIED',
    messageKey: 'features/tickets:errors.category.deleteDenied', dependencies: [], alternatives: [],
  });
  expect(deleteEntityWithValidation).not.toHaveBeenCalled();
  expect(await fixture.db('categories').select('*')).toEqual(before);
});

it.each(['standard', 'standard-child'])('T300: standard %s refusals are keyed at preflight and deletion', async categoryId => {
  await fixture.db('categories').insert({ tenant, category_id: 'standard-child', category_name: 'Printer',
    board_id: 'itil', parent_category: 'standard', standard_category_id: 'printer' });
  const before = await fixture.db('categories').select('*');
  const refusal = { canDelete: false, code: 'VALIDATION_FAILED',
    messageKey: 'features/tickets:errors.category.standardLocked', dependencies: [], alternatives: [] };
  expect(await validateCategoryDeletion(categoryId)).toMatchObject(refusal);
  expect(await deleteCategory(categoryId)).toMatchObject({ ...refusal, success: false });
  expect(await deleteCategory(categoryId, true)).toMatchObject({ ...refusal, success: false });
  expect(deleteEntityWithValidation).not.toHaveBeenCalled();
  expect(await fixture.db('categories').select('*')).toEqual(before);
});
afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

it.each(['standard', 'foreign', 'missing'])('web create and reparent refuse parent %s without writing', async parent => {
  expect(await createCategory({ category_name: 'Child', board_id: 'custom', parent_category: parent })).toMatchObject({ messageKey: 'features/tickets:errors.category.referenceInvalid' });
  expect(await createTicketCategory('Child', 'custom', parent)).toMatchObject({ messageKey: 'features/tickets:errors.category.referenceInvalid' });
  expect(await updateTicketCategory('own', { parent_category: parent })).toMatchObject({ messageKey: 'features/tickets:errors.category.referenceInvalid' });
  expect(await fixture.db('categories').where({ tenant, category_id: 'own' }).first()).toMatchObject({ parent_category: null });
  expect(await fixture.db('categories').where({ tenant, category_name: 'Child' })).toEqual([]);
});

it.each(['standard', 'foreign', 'missing'])('REST create, update and move refuse parent %s', async parent => {
  await expect(service.createTicketCategory({ category_name: 'Child', board_id: 'custom', parent_category: parent }, context)).rejects.toThrow(/parent category/);
  await expect(service.updateTicketCategory('own', { parent_category: parent }, context)).rejects.toThrow(/parent category/);
  await expect(service.moveCategory('own', parent, context)).rejects.toThrow(/parent category/);
  expect(await fixture.db('categories').where({ tenant, category_id: 'own' }).first()).toMatchObject({ parent_category: null });
});

it('web and REST accept same-board parents, and REST rejects separating a parent and child on a board move', async () => {
  expect(await createTicketCategory('Web child', 'custom', 'parent')).toMatchObject({ parent_category: 'parent', board_id: 'custom' });
  expect(await updateTicketCategory('own', { parent_category: 'parent' })).toMatchObject({ parent_category: 'parent' });
  const created = await service.createTicketCategory({ category_name: 'REST child', board_id: 'custom', parent_category: 'parent' }, context);
  expect(created).toMatchObject({ parent_category: 'parent', board_id: 'custom' });
  expect(await service.moveCategory('own', null, context)).toMatchObject({ parent_category: null });
  expect(await service.moveCategory('own', 'parent', context)).toMatchObject({ parent_category: 'parent' });
  expect(await updateCategory('own', { board_id: 'other' })).toMatchObject({ messageKey: 'features/tickets:errors.category.referenceInvalid' });
  await expect(service.updateTicketCategory('own', { board_id: 'other' }, context)).rejects.toThrow(/parent category/);
  await expect(service.updateTicketCategory('parent', { board_id: 'other' }, context)).rejects.toThrow(/children/);
  expect(await service.updateTicketCategory('own', { board_id: 'other', parent_category: null }, context)).toMatchObject({ board_id: 'other', parent_category: null });
});

it.each(['custom', null])('ticket validation rejects a child on %s under the correct board parent, while unrelated legacy edits save', async board_id => {
  await fixture.db('categories').where({ tenant, category_id: 'own' }).update({ parent_category: 'standard', board_id });
  const problems = await findBoardFieldProblems(fixture.db, tenant, { boardId: 'itil', categoryId: 'standard', subcategoryId: 'own' });
  expect(problems).toEqual([expect.objectContaining({ field: 'subcategory_id', messageKey: expect.stringMatching(/category(WrongBoard|Boardless)/) })]);
  const current = { board_id: 'itil', category_id: 'standard', subcategory_id: 'own', priority_id: null };
  const patch = { title: 'Still editable' };
  expect(await prepareTicketFieldPatch(fixture.db, tenant, current, patch)).toEqual([]);
  expect(patch).toEqual({ title: 'Still editable' });
  await fixture.db('categories').where({ tenant, category_id: 'own' }).update({ board_id: 'itil' });
  expect(await findBoardFieldProblems(fixture.db, tenant, { boardId: 'itil', categoryId: 'standard', subcategoryId: 'own' })).toEqual([]);
});

it('a web parent move carries its own children but refuses a malformed foreign child', async () => {
  await fixture.db('categories').where({ tenant, category_id: 'own' }).update({ parent_category: 'parent' });
  expect(await updateCategory('parent', { board_id: 'other' })).toMatchObject({ board_id: 'other' });
  expect(await fixture.db('categories').where({ tenant, category_id: 'own' }).first()).toMatchObject({ board_id: 'other' });
  await fixture.db('categories').where({ tenant, category_id: 'own' }).update({ board_id: 'custom' });
  expect(await updateCategory('parent', { board_id: 'custom' })).toMatchObject({ messageKey: 'features/tickets:errors.category.referenceInvalid' });
  expect(await fixture.db('categories').where({ tenant, category_id: 'parent' }).first()).toMatchObject({ board_id: 'other' });
});

it('both web create actions require ticket_settings permission before inserting', async () => {
  permitted = false;
  for (const result of [
    await createTicketCategory('Denied', 'custom', 'parent'),
    await createCategory({ category_name: 'Denied', board_id: 'custom', parent_category: 'parent' }),
  ]) expect(result).toMatchObject({ permissionError: expect.stringContaining('Cannot update ticket settings') });
  expect(await fixture.db('categories').where({ tenant, category_name: 'Denied' })).toEqual([]);
});

it.each(['web', 'REST'])('T301: %s edits an existing custom category on ITIL with an unchanged board, but refuses adding one', async surface => {
  await fixture.db('categories').insert([
    { tenant, category_id: 'retained', category_name: 'Retained', board_id: 'itil', display_order: 1, parent_category: null },
    { tenant, category_id: 'retained-child', category_name: 'Child', board_id: 'itil', parent_category: 'retained', display_order: 1 },
    { tenant: otherTenant, category_id: 'retained', category_name: 'Foreign', board_id: 'custom', display_order: 1, parent_category: null },
  ]);
  const update = (id: string, data: any) => surface === 'web'
    ? updateCategory(id, data) : service.updateTicketCategory(id, data, context);
  expect(await update('retained', { category_name: 'Renamed', board_id: 'itil', ...(surface === 'web' ? { display_order: 3 } : {}) }))
    .toMatchObject({ category_name: 'Renamed', board_id: 'itil' });
  expect(await update('retained-child', { category_name: 'Renamed child', board_id: 'itil' }))
    .toMatchObject({ category_name: 'Renamed child', board_id: 'itil', parent_category: 'retained' });
  expect(await fixture.db('categories').where({ tenant: otherTenant, category_id: 'retained' }).first())
    .toMatchObject({ category_name: 'Foreign', board_id: 'custom', display_order: 1 });
  if (surface === 'web') {
    expect(await fixture.db('categories').where({ tenant, category_id: 'retained' }).first()).toHaveProperty('display_order', 3);
    expect(await update('own', { board_id: 'itil' })).toHaveProperty('messageKey', 'features/tickets:errors.category.itilBoardOwnsItsSet');
    expect(await update('standard', { category_name: 'Changed', board_id: 'itil' })).toHaveProperty('messageKey', 'features/tickets:errors.category.standardLocked');
    expect(await createCategory({ category_name: 'New', board_id: 'itil' })).toHaveProperty('messageKey', 'features/tickets:errors.category.itilBoardOwnsItsSet');
  } else {
    await expect(update('own', { board_id: 'itil' })).rejects.toThrow(/standard ITIL categories/);
    await expect(update('standard', { category_name: 'Changed', board_id: 'itil' })).rejects.toThrow(/Standard ITIL category/);
    await expect(service.createTicketCategory({ category_name: 'New', board_id: 'itil' }, context)).rejects.toThrow(/standard ITIL categories/);
  }
  expect(await fixture.db('categories').where({ tenant, category_id: 'own' }).first()).toHaveProperty('board_id', 'custom');
  expect(await fixture.db('categories').where({ tenant, category_id: 'standard' }).first()).toHaveProperty('category_name', 'Hardware');
});
