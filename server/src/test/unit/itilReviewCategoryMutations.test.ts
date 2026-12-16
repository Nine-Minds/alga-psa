import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), otherTenant = randomUUID(), userId = randomUUID();
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: 'internal' }, { tenant }, ...args), hasPermission: async () => true }));
// Category reads are board-scoped for restricted callers only; a plain MSP caller is unrestricted.
vi.mock('@alga-psa/shared/lib/boardOptionAccess', () => ({
  readableBoardIdsForOptions: vi.fn().mockResolvedValue(null),
  mayReadBoardOptions: vi.fn().mockResolvedValue(true),
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: fixture.db }) }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
import { getTicketCategories, updateCategory } from '@alga-psa/tickets/actions/ticketCategoryActions';
import { findTicketFieldReferenceProblems } from '@alga-psa/tickets/lib/ticketFieldReferences';

beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text, is_inactive integer, default_priority_id text);
    CREATE TABLE categories (tenant text, category_id text, category_name text, display_order integer, board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer);
    CREATE TABLE itil_category_remap (tenant text, kind text, old_category_id text, standard_category_id text);
  `);
});
afterEach(async () => fixture.close());

it('updateCategory writes only editable fields even when a runtime caller submits standard identity and tenant fields', async () => {
  await fixture.db('boards').insert({ tenant, board_id: 'custom', category_type: 'custom' });
  await fixture.db('categories').insert({ tenant, category_id: 'own', category_name: 'Own', board_id: 'custom', display_order: 1, is_from_itil_standard: false });
  const result = await updateCategory('own', { category_name: ' Renamed ', display_order: 2,
    standard_category_id: randomUUID(), is_from_itil_standard: true, tenant: otherTenant,
    category_id: 'forged', parent_category: 'forged',
  } as any);
  expect(result).toMatchObject({ category_id: 'own', category_name: 'Renamed', display_order: 2 });
  expect(await fixture.db('categories').first()).toMatchObject({ tenant, category_id: 'own', category_name: 'Renamed',
    standard_category_id: null, is_from_itil_standard: false, parent_category: null, board_id: 'custom' });
  await updateCategory('own', { standard_category_id: randomUUID(), is_from_itil_standard: true } as any);
  expect(await fixture.db('categories').first()).toMatchObject({ standard_category_id: null, is_from_itil_standard: false });
});

it('reference validation translates a standard parent and child to the effective destination, but refuses a foreign custom row', async () => {
  await fixture.db('boards').insert(['a', 'b'].map(board_id => ({ tenant, board_id, board_name: board_id, category_type: 'itil', priority_type: 'itil', is_inactive: false })));
  await fixture.db('categories').insert(['a', 'b'].flatMap(board_id => [
    { tenant, category_id: `${board_id}-parent`, category_name: 'Hardware', board_id, standard_category_id: 'standard', parent_category: null },
    { tenant, category_id: `${board_id}-child`, category_name: 'Server', board_id, standard_category_id: 'standard-child', parent_category: `${board_id}-parent` },
  ]));
  const fields = { board_id: 'b', priority_id: null, category_id: 'a-parent', subcategory_id: 'a-child' };
  expect(await findTicketFieldReferenceProblems(fixture.db, tenant, { fields })).toEqual([]);
  expect(fields.category_id).toBe('a-parent'); // validation does not rewrite stored template data
  await fixture.db('categories').where({ tenant, category_id: 'a-parent' }).update({ standard_category_id: null });
  expect(await findTicketFieldReferenceProblems(fixture.db, tenant, { fields })).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: 'category_id', message: expect.stringContaining('does not belong') }),
  ]));
});

vi.mock('@alga-psa/shared/services/tickets/createTicketWithSideEffects', () => ({
  createTicketWithSideEffects: async (trx: any, tenant: string, input: any) => {
    // Exercise the real create-field normalization at the persistence seam; delivery side effects
    // are outside this reference-validation regression. The Postgres T081 drives the full generator.
    const { prepareTicketCreateFieldsOrThrow } = await import('@alga-psa/shared/lib/tickets/boardFieldRules');
    const { problems: _problems, ...fields } = await prepareTicketCreateFieldsOrThrow(trx, tenant, {
      boardId: input.ticket.board_id, priorityId: input.ticket.priority_id,
      categoryId: input.ticket.category_id, subcategoryId: input.ticket.subcategory_id, policy: 'refuse',
    });
    const ticketId = randomUUID();
    await trx('tickets').insert({ tenant, ticket_id: ticketId, ...fields });
    return { ticketId, ticketNumber: '1' };
  },
}));

it('saves a modern recurring schedule and instantiates its template on the second board using standard category identities', async () => {
  fixture.sqlite.exec(`
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, item_type text, is_from_itil_standard integer, itil_priority_level integer, order_number integer, color text);
    CREATE TABLE ticket_templates (tenant text, template_id text, name text, title text, is_active integer, offer_for_manual_use integer, board_id text, priority_id text, category_id text, subcategory_id text);
    CREATE TABLE ticket_template_checklist_items (tenant text, template_id text, order_number integer, created_at text, item_name text, description text, is_required integer, checklist_template_id text);
    CREATE TABLE ticket_template_links (tenant text, template_id text, order_number integer, created_at text, system text, external_id text, realm text, url text, title text, metadata text);
    CREATE TABLE recurring_ticket_definitions (tenant text, definition_id text, name text, is_active integer, ticket_template_id text, overrides text, status_id text, assigned_to text, assigned_team_id text, additional_agent_ids text, recurrence text, start_date text, create_time text, due_time text, lead_days integer, non_business_day_policy text, open_previous_policy text, notify_client_on_create integer, asset_rule text, skip_when_no_matching_assets integer, created_by text, updated_by text, created_at text, updated_at text);
    CREATE TABLE tickets (tenant text, ticket_id text, priority_id text, category_id text, subcategory_id text, itil_impact integer, itil_urgency integer);
  `);
  const [a, b, templateId, priorityId] = Array.from({ length: 4 }, () => randomUUID());
  const categories = [a, b].flatMap(board_id => {
    const parentId = randomUUID();
    return [
      { tenant, category_id: parentId, category_name: 'Hardware', board_id, standard_category_id: 'standard', parent_category: null },
      { tenant, category_id: randomUUID(), category_name: 'Server', board_id, standard_category_id: 'standard-child', parent_category: parentId },
    ];
  });
  await fixture.db('boards').insert([a, b].map(board_id => ({ tenant, board_id, board_name: 'ITIL', category_type: 'itil', priority_type: 'itil', is_inactive: false })));
  await fixture.db('categories').insert(categories);
  await fixture.db('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 3 });
  await fixture.db('ticket_templates').insert({ tenant, template_id: templateId, name: 'Template', title: 'Review', board_id: a, priority_id: priorityId, category_id: categories[0].category_id, subcategory_id: categories[1].category_id });
  const { createRecurringTicketDefinition } = await import('@alga-psa/tickets/actions/recurringTicketActions');
  const overrides = { board: { board_id: b, status_id: null } };
  const result = await createRecurringTicketDefinition({ name: 'Schedule', ticket_template_id: templateId, overrides,
    recurrence: { frequency: 'monthly', interval: 1, on: { type: 'dayOfMonth', day: 1 }, end: { type: 'never' } }, start_date: '2026-01-01' });
  expect(result).toHaveProperty('definition_id');
  const saved = await fixture.db('recurring_ticket_definitions').where({ tenant }).first();
  expect(saved.ticket_template_id).toBe(templateId);
  const { instantiateTicketTemplate } = await import('@alga-psa/tickets/lib/instantiateTicketTemplate');
  const created = await instantiateTicketTemplate(fixture.db as any, tenant, {
    templateId, client: { client_id: randomUUID() }, overrides: [JSON.parse(saved.overrides)],
    dispatch: { status_id: null, assigned_to: null, assigned_team_id: null, additional_agent_ids: [] },
    actor: { type: 'user', userId }, titleContext: {},
    origin: { ticket_origin: 'recurring', source: 'recurring_schedule', recurrence: { definitionId: saved.definition_id, occurrenceId: randomUUID() } },
  });
  expect(await fixture.db('tickets').where({ tenant, ticket_id: created.ticketId }).first()).toMatchObject({
    category_id: categories[2].category_id, subcategory_id: categories[3].category_id,
  });
});


it('the authenticated category loader includes only its tenant retained filter identities', async () => {
  await fixture.db('categories').insert([
    { tenant, category_id: 'copy', category_name: 'Hardware', board_id: 'itil', standard_category_id: 'hardware' },
    { tenant, category_id: 'original', category_name: 'Original', board_id: 'custom', standard_category_id: null },
    { tenant: otherTenant, category_id: 'foreign', category_name: 'Foreign', board_id: 'foreign', standard_category_id: 'hardware' },
  ]);
  await fixture.db('itil_category_remap').insert([
    { tenant, kind: 'identity', old_category_id: 'original', standard_category_id: 'hardware' },
    { tenant: otherTenant, kind: 'identity', old_category_id: 'foreign-original', standard_category_id: 'hardware' },
  ]);
  const result = await getTicketCategories();
  expect(result).toHaveLength(2);
  expect(result).toEqual(expect.arrayContaining([
    expect.objectContaining({ category_id: 'copy', retained_filter_ids: ['original'] }),
    expect.objectContaining({ category_id: 'original', standard_category_id: null }),
  ]));
});
