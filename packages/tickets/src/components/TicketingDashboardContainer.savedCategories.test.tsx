/* @vitest-environment jsdom */
import React from 'react';
import { randomUUID } from 'node:crypto';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import { ticketFiltersToPredicates } from '../lib/ticketFilterPredicates';
import type { ITicketListFilters } from '@alga-psa/types';

// Exercise the real option action -> container -> useListViews -> adapter -> SQL predicate.
// Only unrelated auth/people/transport boundaries and the table presentation are replaced.
const ref = vi.hoisted(() => ({ db: null as any, tenant: '', filters: {} as ITicketListFilters, onFilterChange: null as any }));
const listViewActions = vi.hoisted(() => ({
  listListViews: vi.fn(), getListView: vi.fn(), createListView: vi.fn(), updateListView: vi.fn(),
  deleteListView: vi.fn(), setMyDefaultListView: vi.fn(),
}));
const fetchTickets = vi.hoisted(() => vi.fn(async () => ({ tickets: [], totalCount: 0 })));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname: () => '/msp/tickets' }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast }));
vi.mock('./TicketingDashboard', () => ({ default: (props: any) => { ref.filters = props.filterValues; ref.onFilterChange = props.onFilterChange; return null; } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({
  t: (key: string, fallback: any) => typeof fallback === 'string' ? fallback : key,
}) }));
vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: () => ({
  value: null, setValue: vi.fn(), isLoading: false, hasLoadedInitial: true,
}) }));
vi.mock('../hooks/useTicketFormOptions', () => ({ useTicketFormOptions: (options: any) => ({ options }) }));
vi.mock('@alga-psa/list-views/actions/listViewActions', () => listViewActions);
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(),
  createTenantKnex: async () => ({ knex: ref.db, tenant: ref.tenant }),
  withTransaction: (_db: any, work: any) => work(ref.db),
}));
vi.mock('@alga-psa/auth', async original => ({
  ...await original<any>(),
  withAuth: (action: any) => (...args: any[]) => action({ user_id: 'viewer', user_type: 'internal', tenant: ref.tenant }, { tenant: ref.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async original => ({ ...await original<any>(), hasPermission: async () => true }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', async original => ({
  ...await original<any>(), resolveSeatAssigneeAudience: async () => null,
}));
vi.mock('@alga-psa/user-composition/lib/seatPeople', async original => ({
  ...await original<any>(), projectedPeopleForCaller: async () => [],
}));
vi.mock('@alga-psa/authorization/ticketScopeAuthorization', async original => ({
  ...await original<any>(), createTicketReadScope: async () => ({ narrowed: false }),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async original => ({
  ...await original<any>(), createClientScopeContext: async () => ({
    narrowing: async () => ({ narrowed: false }),
  }),
}));
// This viewer may read every board (as hasPermission above says), so the options are not narrowed:
// null is "no board narrowing", which keeps the fixture to the category tables these cases are about.
vi.mock('@alga-psa/authorization/operationScope', async original => ({
  ...await original<any>(), resolveOperationBoardIds: async () => null,
}));
vi.mock('../actions/optimizedTicketActions', async original => ({
  ...await original<any>(), fetchTicketsWithPagination: fetchTickets,
}));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/core/config/deletion', () => ({
  countBoardChecklistApplyRules: async () => 0, countCoManagedBoardScopes: async () => 0,
  countLiveCoManagedEscalationsForBoard: async () => 0,
  describeBoardDependencies: async () => ({}),
}));
vi.mock('@alga-psa/event-bus/publishers', async original => ({ ...await original<any>(), publishEvent: vi.fn() }));
vi.mock('../actions/board-actions/boardTicketStatusActions', () => ({ saveBoardTicketStatusesForBoard: vi.fn() }));
vi.mock('../services/itilStandardsService', () => ({ ItilStandardsService: { cleanupUnusedItilStandards: vi.fn() } }));

import TicketingDashboardContainer from './TicketingDashboardContainer';
import { getTicketFormOptions } from '../actions/optimizedTicketActions';
import { deleteBoardCore } from '../services/boardLifecycle';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), foreignTenant = randomUUID();
const first = '10000000-0000-4000-8000-000000000001', second = '20000000-0000-4000-8000-000000000001';
const hardware1 = randomUUID(), hardware2 = randomUUID(), laptop1 = randomUUID(), laptop2 = randomUUID();
const custom = randomUUID(), retainedCustom = randomUUID(), foreignOnly = randomUUID(), deletedCustom = randomUUID();
const viewId = randomUUID();

beforeEach(async () => {
  vi.clearAllMocks();
  ref.filters = {} as ITicketListFilters;
  ref.onFilterChange = null;
  listViewActions.listListViews.mockResolvedValue({ views: [], defaultViewId: null, canShare: false });
  window.history.replaceState(null, '', '/msp/tickets');
  fixture = itilSqliteKnex();
  ref.db = fixture.db;
  ref.tenant = tenant;
  // SQLite lacks DISTINCT ON; tags are empty and unrelated to these category regressions.
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (connection: any, query: any) => execute(connection, {
    ...query, sql: query.sql.replace(/distinct on \([^)]+\)/i, 'distinct'),
  });
  fixture.sqlite.exec(`
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text,
      parent_category text, standard_category_id text, display_order integer, is_from_itil_standard boolean);
    CREATE TABLE itil_category_remap (tenant text, remap_id text, kind text, board_id text,
      old_category_id text, standard_category_id text);
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text,
      is_default boolean, is_inactive boolean);
    CREATE TABLE statuses (tenant text, status_id text, status_type text, order_number integer, name text, board_id text);
    CREATE TABLE priorities (tenant text, priority_id text, item_type text, order_number integer, priority_name text);
    CREATE TABLE tickets (tenant text, ticket_id text, board_id text, category_id text, subcategory_id text);
    CREATE TABLE tag_definitions (tenant text, tag_id text, tag_text text, tagged_type text,
      background_color text, text_color text, created_at text, board_id text);
    CREATE TABLE tag_mappings (tenant text, tag_id text, tagged_id text, tagged_type text);
    CREATE TABLE tag_references (tenant text, tag_id text);
    CREATE TABLE email_sender_routes (tenant text, board_id text, route_type text);
    CREATE TABLE recurring_ticket_definitions (tenant text, board_id text, archived_at text);
  `);
  for (const table of ['inbound_ticket_defaults', 'ticket_templates', 'canned_responses',
    'board_auto_close_rules', 'board_notification_rules', 'client_portal_visibility_group_boards']) {
    fixture.sqlite.exec(`CREATE TABLE ${table} (tenant text, board_id text)`);
  }
  await fixture.db('boards').insert([first, second].map(board_id => ({
    tenant, board_id, board_name: board_id, category_type: 'itil', priority_type: 'itil', is_default: false, is_inactive: false,
  })));
  await fixture.db('categories').insert([
    { category_id: hardware1, board_id: first, category_name: 'Hardware', standard_category_id: 'hardware', parent_category: null },
    { category_id: hardware2, board_id: second, category_name: 'Hardware', standard_category_id: 'hardware', parent_category: null },
    { category_id: laptop1, board_id: first, category_name: 'Laptop', standard_category_id: 'laptop', parent_category: hardware1 },
    { category_id: laptop2, board_id: second, category_name: 'Laptop', standard_category_id: 'laptop', parent_category: hardware2 },
    { category_id: custom, board_id: second, category_name: 'Custom', standard_category_id: null, parent_category: null },
    { category_id: retainedCustom, board_id: null, category_name: 'Original custom', standard_category_id: null, parent_category: null },
  ].map(row => ({ ...row, tenant, is_from_itil_standard: Boolean(row.standard_category_id) })));
  await fixture.db('itil_category_remap').insert([
    { tenant, old_category_id: retainedCustom, standard_category_id: 'hardware' },
    { tenant: foreignTenant, old_category_id: foreignOnly, standard_category_id: 'hardware' },
  ]);
  await fixture.db('tickets').insert([
    { tenant, ticket_id: 'standard', board_id: second, category_id: hardware2, subcategory_id: laptop2 },
    { tenant, ticket_id: 'custom', board_id: second, category_id: custom, subcategory_id: null },
    { tenant, ticket_id: 'original', board_id: null, category_id: retainedCustom, subcategory_id: null },
    { tenant: foreignTenant, ticket_id: 'foreign', board_id: second, category_id: hardware2, subcategory_id: laptop2 },
  ]);
});
afterEach(async () => { cleanup(); await fixture.close(); });

async function loadOptions() {
  const options = await getTicketFormOptions();
  expect(options).not.toHaveProperty('actionError');
  return options as Exclude<typeof options, { actionError: string } | { permissionError: string }>;
}

async function showView(options: Awaited<ReturnType<typeof loadOptions>>, filters: Partial<ITicketListFilters>, kind = 'named') {
  if (kind === 'named' || kind === 'personal') {
    listViewActions.listListViews.mockResolvedValue({
      views: [{ view_id: viewId, list_key: 'tickets', name: 'Saved categories', settings: { filters }, isOwner: true, visibility: 'private' }],
      defaultViewId: kind === 'personal' ? viewId : null, canShare: false,
    });
    if (kind === 'named') window.history.replaceState(null, '', `/msp/tickets?view=${viewId}`);
  }
  if (kind === 'board') {
    options = { ...options, boardOptions: options.boardOptions.map(board => ({
      ...board, list_view_settings: { filters },
    })) };
    window.history.replaceState(null, '', `/msp/tickets?boardId=${second}`);
  }
  render(<TicketingDashboardContainer
    currentUser={{ user_id: 'viewer', user_type: 'internal', tenant } as any}
    consolidatedData={{ tickets: [], totalCount: 0, options }}
    displaySettings={kind === 'tenant' ? { list: { filters } } as any : undefined}
  />);
  await waitFor(() => expect(listViewActions.listListViews).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
    if (kind === 'board' || kind === 'tenant') {
      ref.onFilterChange({ boardIds: kind === 'board' ? [second] : [] }, { activeBoardTab: kind === 'board' ? second : null });
    }
  });
}

async function matched(filters: Partial<ITicketListFilters>) {
  // The default status/board filters are tested elsewhere; evaluate the category constraints
  // actually delivered to the list, including the scalar, inclusion and exclusion variants.
  const predicate = ticketFiltersToPredicates({
    categoryId: filters.categoryId, categoryIds: filters.categoryIds, excludeCategoryIds: filters.excludeCategoryIds,
    statusId: 'all', showOpenOnly: false, boardFilterState: 'all',
  }, { nowIso: new Date().toISOString(), timeZone: 'UTC', userId: 'viewer', assignedToMeBypass: false, ticketTagIdsByText: {} });
  const fragment = compilePredicateFragment(createTicketQuerySchema(), predicate, { rootAlias: 't', tenant });
  return (await fixture.db('tickets as t').where('t.tenant', tenant).whereRaw(fragment.sql, fragment.bindings).pluck('ticket_id')).sort();
}

it.each(['categoryId', 'categoryIds', 'excludeCategoryIds'] as const)(
  'T114: named views keep another live board copy in %s through the actual application path', async field => {
    const options = await loadOptions();
    expect(options.categories.map(row => row.category_id)).not.toContain(hardware2);
    await showView(options, { [field]: field === 'categoryId' ? hardware2 : [hardware2] });
    await waitFor(() => expect(ref.filters[field]).toEqual(field === 'categoryId' ? hardware1 : [hardware1]));
    expect(await matched(ref.filters)).toEqual(field === 'excludeCategoryIds' ? ['custom', 'original'] : ['standard']);
    expect(toast).not.toHaveBeenCalled();
    expect(fetchTickets).toHaveBeenCalledWith(expect.objectContaining({ [field]: ref.filters[field] }), 1, 10);
  }
);

it.each(['named', 'personal', 'board', 'tenant'])('retains saved parent/child inclusions and exclusions after representative deletion (%s)', async kind => {
  // No identity existed for these new board copies before runtime deletion.
  await fixture.db.transaction(async trx => {
    expect(await deleteBoardCore({ db: fixture.db, trx }, tenant, { userId: 'viewer' }, first,
      { force: true, confirmLastItilBoard: true })).toMatchObject({ success: true });
  });
  const options = await loadOptions();
  expect(options.retainedCategoryIds).toEqual(expect.arrayContaining([hardware1, laptop1]));
  expect(options.retainedCategoryIds).not.toContain(foreignOnly);
  expect(options.categories.map(row => row.category_id)).not.toContain(hardware1);
  // Excluding Laptop from Hardware must still exclude the ticket on the surviving board.
  await showView(options, { categoryIds: [hardware1], excludeCategoryIds: [laptop1] }, kind);
  await waitFor(() => {
    expect(ref.filters.categoryIds).toEqual([hardware1]);
    expect(ref.filters.excludeCategoryIds).toEqual([laptop1]);
  });
  expect(await matched(ref.filters)).toEqual([]);
  expect(await matched({ categoryIds: ref.filters.categoryIds })).toEqual(['standard']);
  expect(await matched({ excludeCategoryIds: ref.filters.excludeCategoryIds })).toEqual(['custom', 'original']);
  expect(toast).not.toHaveBeenCalled();
});

it('retained custom selections keep exact custom matches as well as standard copies without changing labels', async () => {
  const options = await loadOptions();
  expect(options.categoryAliases).not.toHaveProperty(retainedCustom);
  expect(options.categories.find(row => row.category_id === retainedCustom)?.category_name).toBe('Original custom');
  await showView(options, { categoryIds: [retainedCustom] });
  await waitFor(() => expect(ref.filters.categoryIds).toEqual([retainedCustom]));
  expect(await matched(ref.filters)).toEqual(['original', 'standard']);
});

it('T115: unknown, deleted custom and foreign retained selections still drop', async () => {
  await fixture.db('categories').insert({ tenant, category_id: deletedCustom, category_name: 'Removed custom', board_id: second });
  await fixture.db('categories').where({ tenant, category_id: deletedCustom }).delete();
  await showView(await loadOptions(), { categoryIds: [hardware2, deletedCustom, randomUUID()], excludeCategoryIds: [foreignOnly] });
  await waitFor(() => expect(ref.filters.categoryIds).toEqual([hardware1]));
  expect(ref.filters.excludeCategoryIds).toBeUndefined();
  expect(toast).toHaveBeenCalledOnce();
});
