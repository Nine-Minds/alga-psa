import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

/**
 * The remembered board tab is resolved here, on the server, before first paint.
 *
 * It used to be a client effect that fired once the preference resolved: a
 * second list fetch, a board that visibly jumped a beat after the list had
 * rendered, and — the reported bug — a history.replaceState late enough to land
 * after a ticket click and bounce the user back to the list on a different
 * board. The precedence rules it carried have to survive the move:
 *
 *   URL board  >  remembered board  >  All tickets
 *   URL filter intent  >  the board's stored default view
 *
 * plus "a stored board that no longer exists is ignored", which is what stops a
 * deleted board rendering a tab that cannot be there.
 */

const BOARD_ID = 'b1111111-1111-4111-8111-111111111111';

const loadAccessibleReportsMock = vi.fn();
const getCurrentUserMock = vi.fn();
const getCurrentUserPermissionsMock = vi.fn();
const getUserPreferenceMock = vi.fn();
const getCurrentTenantProductMock = vi.fn();
const getConsolidatedTicketListDataMock = vi.fn();
const getTicketingDisplaySettingsMock = vi.fn();
const getTeamsMock = vi.fn();
const findBoardByIdMock = vi.fn();
const getBoardListStatsMock = vi.fn();
const getBoardIdentitiesMock = vi.fn();
const listTicketFilterLocationsMock = vi.fn();
const listListViewsMock = vi.fn();
const getAllTagsMock = vi.fn();
const checkTagPermissionsMock = vi.fn();
const checkCurrentUserPermissionsMock = vi.fn();

function MspTicketsPageClientMock() {
  return null;
}

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: getCurrentUserMock,
  getCurrentUserPermissions: getCurrentUserPermissionsMock,
  getUserPreference: getUserPreferenceMock,
}));

vi.mock('@/lib/reportsHubAccess', () => ({ loadAccessibleReports: loadAccessibleReportsMock }));

vi.mock('@/lib/productAccess', () => ({
  getCurrentTenantProduct: getCurrentTenantProductMock,
}));

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getConsolidatedTicketListData: getConsolidatedTicketListDataMock,
}));

vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: getTicketingDisplaySettingsMock,
}));

vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({
  findBoardById: findBoardByIdMock,
  getBoardListStats: getBoardListStatsMock,
  getBoardIdentities: getBoardIdentitiesMock,
}));

vi.mock('@alga-psa/tickets/actions/clientLookupActions', () => ({
  listTicketFilterLocations: listTicketFilterLocationsMock,
  listTicketFilterContactGroups: async () => [],
}));

vi.mock('@alga-psa/list-views/actions/listViewActions', () => ({
  listListViews: listListViewsMock,
}));

vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  getAllTags: getAllTagsMock,
  checkTagPermissions: checkTagPermissionsMock,
}));

vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: checkCurrentUserPermissionsMock,
}));

vi.mock('@alga-psa/teams/actions', () => ({
  getTeams: getTeamsMock,
  isTeamActionError: (value: unknown) => Boolean(value && typeof value === 'object' && 'error' in value),
}));

vi.mock('@alga-psa/msp-composition/tickets/MspTicketsPageClient', () => ({
  default: MspTicketsPageClientMock,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_key: string, fallback: string) => fallback }),
}));

const { contactGroupTicketsHref } = await import('../../../../../../../packages/clients/src/lib/contactGroupTicketsHref');
const { default: TicketsPage } = await import('server/src/app/msp/tickets/page');

const renderProps = async (search: Record<string, string>) => {
  const result = await TicketsPage({ searchParams: Promise.resolve(search) });
  const pageContainer = result as React.ReactElement<{ children: React.ReactElement }>;
  return pageContainer.props.children.props as Record<string, unknown>;
};

const initialFiltersOf = (props: Record<string, unknown>) =>
  props.initialFilters as Record<string, unknown>;

function seedServerLoadMocks() {
  loadAccessibleReportsMock.mockResolvedValue([]);
  getCurrentUserMock.mockResolvedValue({ user_id: 'user-1', tenant: 'tenant-1' });
  getCurrentUserPermissionsMock.mockResolvedValue(['ticket:update']);
  getCurrentTenantProductMock.mockResolvedValue('psa');
  getUserPreferenceMock.mockImplementation(async (_userId: string, setting: string) =>
    setting === 'tickets_last_active_board' ? BOARD_ID : null,
  );
  findBoardByIdMock.mockResolvedValue({ board_id: BOARD_ID, board_name: 'Support' });
  getConsolidatedTicketListDataMock.mockResolvedValue({
    tickets: [],
    totalCount: 0,
    options: {
      boardOptions: [],
      statusOptions: [],
      priorityOptions: [],
      categories: [],
      clients: [],
      users: [],
      tags: [],
    },
    metadata: { agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} },
  });
  getTicketingDisplaySettingsMock.mockResolvedValue({ responseStateTrackingEnabled: true });
  getTeamsMock.mockResolvedValue([]);
  // The toolbar/header lookups the page now makes on the server instead of
  // leaving them to the browser. None of them influences board resolution.
  getBoardListStatsMock.mockResolvedValue({});
  getBoardIdentitiesMock.mockResolvedValue([]);
  listTicketFilterLocationsMock.mockResolvedValue([]);
  listListViewsMock.mockResolvedValue({ views: [], defaultViewId: null, canShare: false });
  getAllTagsMock.mockResolvedValue([]);
  checkTagPermissionsMock.mockResolvedValue({ canAddExisting: true });
  checkCurrentUserPermissionsMock.mockImplementation(async (checks: Array<{ resource: string; action: string }>) =>
    checks.map(check => ({ ...check, granted: true })),
  );
}

describe('MSP tickets page initial board resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedServerLoadMocks();
  });

  it('seeds the remembered board into the first paint and the first fetch', async () => {
    const props = await renderProps({});

    expect(findBoardByIdMock).toHaveBeenCalledWith(BOARD_ID);
    expect(initialFiltersOf(props).boardIds).toEqual([BOARD_ID]);
    // The one list fetch this page makes is already scoped to the board: there
    // is no second, client-side fetch chasing it any more.
    expect(getConsolidatedTicketListDataMock.mock.calls[0][0]).toMatchObject({ boardIds: [BOARD_ID] });
  });

  it('lets a URL that names a board win outright', async () => {
    const props = await renderProps({ boardId: 'c2222222-2222-4222-8222-222222222222' });

    expect(getUserPreferenceMock).not.toHaveBeenCalledWith(expect.anything(), 'tickets_last_active_board');
    expect(findBoardByIdMock).not.toHaveBeenCalled();
    expect(initialFiltersOf(props).boardId).toBe('c2222222-2222-4222-8222-222222222222');
    expect(initialFiltersOf(props).boardIds).toBeUndefined();
  });

  it('opens a contact group\'s tickets on every board, whatever board or view the user last used', async () => {
    listListViewsMock.mockResolvedValue({
      views: [{ view_id: 'view-1', name: 'Mine', settings: { filters: { boardIds: [BOARD_ID] } } }],
      defaultViewId: 'view-1',
      canShare: false,
    });
    const groupId = 'e4444444-4444-4444-8444-444444444444';
    const link = new URL(contactGroupTicketsHref(groupId), 'https://alga.example');

    const props = await renderProps(Object.fromEntries(link.searchParams));

    const fetched = getConsolidatedTicketListDataMock.mock.calls[0][0];
    expect(fetched).toMatchObject({
      statusId: 'all',
      showOpenOnly: false,
      boardFilterState: 'all',
      bundleView: 'individual',
      where: { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'in', value: [groupId] }] },
    });
    expect(fetched.boardIds).toBeUndefined();
    expect(initialFiltersOf(props).boardIds).toBeUndefined();
  });

  it('ignores a remembered board that no longer exists', async () => {
    findBoardByIdMock.mockResolvedValue(undefined);

    const props = await renderProps({});

    expect(initialFiltersOf(props).boardIds).toBeUndefined();
  });

  it('ignores a remembered board the action refuses to return', async () => {
    findBoardByIdMock.mockResolvedValue({ permissionError: 'Permission denied' });

    const props = await renderProps({});

    expect(initialFiltersOf(props).boardIds).toBeUndefined();
  });

  it('ignores an empty preference without looking up a board', async () => {
    getUserPreferenceMock.mockResolvedValue('   ');

    const props = await renderProps({});

    expect(findBoardByIdMock).not.toHaveBeenCalled();
    expect(initialFiltersOf(props).boardIds).toBeUndefined();
  });

  it('applies the board default view when the URL has no filter opinion', async () => {
    findBoardByIdMock.mockResolvedValue({
      board_id: BOARD_ID,
      board_name: 'Support',
      list_view_settings: {
        filters: { priorityId: 'priority-high', sortBy: 'due_date', sortDirection: 'asc' },
      },
    });

    const props = await renderProps({});
    const filters = initialFiltersOf(props);

    expect(filters.boardIds).toEqual([BOARD_ID]);
    expect(filters.priorityId).toBe('priority-high');
    expect(filters.sortBy).toBe('due_date');
    expect(filters.sortDirection).toBe('asc');
  });

  it('falls through to the tenant view when the board stores none', async () => {
    getTicketingDisplaySettingsMock.mockResolvedValue({
      responseStateTrackingEnabled: true,
      list: { filters: { priorityId: 'tenant-priority' } },
    });

    const props = await renderProps({});

    expect(initialFiltersOf(props).priorityId).toBe('tenant-priority');
  });

  it('lets URL filter intent outrank the board default view', async () => {
    findBoardByIdMock.mockResolvedValue({
      board_id: BOARD_ID,
      board_name: 'Support',
      list_view_settings: { filters: { priorityId: 'priority-high' } },
    });

    const props = await renderProps({ priorityId: 'priority-from-link' });
    const filters = initialFiltersOf(props);

    // The board still selects the tab — `?boardId=` says which board, not what
    // to show on it — but the link's filters are the ones that apply.
    expect(filters.boardIds).toEqual([BOARD_ID]);
    expect(filters.priorityId).toBe('priority-from-link');
  });

  it('never lets a stored view scope the board somewhere else', async () => {
    findBoardByIdMock.mockResolvedValue({
      board_id: BOARD_ID,
      board_name: 'Support',
      list_view_settings: {
        filters: { boardIds: ['d3333333-3333-4333-8333-333333333333'], priorityId: 'priority-high' },
      },
    });

    const props = await renderProps({});

    expect(initialFiltersOf(props).boardIds).toEqual([BOARD_ID]);
  });

  it('drops an SLA filter from a stored view on tenants without SLA', async () => {
    getCurrentTenantProductMock.mockResolvedValue('algadesk');
    findBoardByIdMock.mockResolvedValue({
      board_id: BOARD_ID,
      board_name: 'Support',
      list_view_settings: { filters: { slaStatusFilter: 'breached' } },
    });

    const props = await renderProps({});

    expect(initialFiltersOf(props).slaStatusFilter).toBeUndefined();
  });
});

/**
 * The list's two presentation gates — the view panel's defaults items and the row
 * menu's ticket-template items — used to be two server actions fired from the
 * browser. They are read here instead, but through the same portal-aware check:
 * hasPermission/checkMultiplePermissions answer for the portal the caller is
 * in, which the flat list of every role's permissions cannot, so a lookup in
 * that list could offer a control the action behind it would refuse.
 */
describe('MSP tickets page presentation gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedServerLoadMocks();
  });

  it('reads both gates in one portal-aware batch', async () => {
    const props = await renderProps({});

    expect(checkCurrentUserPermissionsMock).toHaveBeenCalledTimes(1);
    expect(checkCurrentUserPermissionsMock).toHaveBeenCalledWith([
      { resource: 'ticket_settings', action: 'update' },
      { resource: 'ticket_template', action: 'read' },
      { resource: 'ticket_template', action: 'create' },
      { resource: 'ticket_template', action: 'update' },
      { resource: 'ticket_template', action: 'delete' },
    ]);
    expect(props.initialCanManageViewDefaults).toBe(true);
    expect(props.initialTemplatePermissions).toEqual({
      read: true,
      create: true,
      update: true,
      delete: true,
      loaded: true,
    });
  });

  it('offers nothing the check does not grant', async () => {
    checkCurrentUserPermissionsMock.mockImplementation(async (checks: Array<{ resource: string; action: string }>) =>
      checks.map(check => ({ ...check, granted: check.action === 'read' })),
    );

    const props = await renderProps({});

    expect(props.initialCanManageViewDefaults).toBe(false);
    expect(props.initialTemplatePermissions).toEqual({
      read: true,
      create: false,
      update: false,
      delete: false,
      loaded: true,
    });
  });

  it('offers nothing when the check itself fails', async () => {
    checkCurrentUserPermissionsMock.mockRejectedValue(new Error('rbac unavailable'));

    const props = await renderProps({});

    expect(props.initialCanManageViewDefaults).toBe(false);
    expect(props.initialTemplatePermissions).toMatchObject({ read: false, create: false, loaded: true });
  });
  it('loads a report population in individual mode without the default view, requested view or remembered board', async () => {
    const { ticketReportHref, openTicket } = await import('@alga-psa/shared/lib/ticketQuery/ticketPopulation');
    const href = ticketReportHref('client', [openTicket, { path: 'priority_id', operator: 'equals', value: BOARD_ID }]);
    const search = new URL(href, 'http://tickets.test').searchParams;
    const clientId = 'c1111111-1111-4111-8111-111111111111';
    search.set('where', `v1:client.id:in:${clientId}`);
    search.set('view', 'saved-view');
    listListViewsMock.mockResolvedValue({
      views: [{ view_id: 'saved-view', settings: { pageSize: 99, filters: { boardIds: [BOARD_ID] } } }],
      defaultViewId: 'saved-view', canShare: false,
    });

    const first = await renderProps(Object.fromEntries(search));
    const refreshed = await renderProps(Object.fromEntries(search));
    expect(first.initialAppliedListView).toBeNull();
    expect(initialFiltersOf(first)).toMatchObject({
      reportScope: 'client', statusId: 'all', boardFilterState: 'all', bundleView: 'individual',
      reportWhere: { join: 'and', clauses: [openTicket, { path: 'priority_id', operator: 'equals', value: BOARD_ID }] },
      where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [clientId] }] },
    });
    expect(getConsolidatedTicketListDataMock.mock.calls[0][0]).toMatchObject({
      reportWhere: initialFiltersOf(first).reportWhere,
      where: initialFiltersOf(first).where,
    });
    expect(initialFiltersOf(first).boardIds).toBeUndefined();
    expect(first.initialPage).toBe(1);
    expect(first.initialPageSize).toBe(10);
    expect(initialFiltersOf(refreshed)).toEqual(initialFiltersOf(first));
    expect(getUserPreferenceMock).not.toHaveBeenCalledWith(expect.anything(), 'tickets_last_active_board');
  });

  it.each([
    ['unknown version', { reportWhere: 'v9:status_closed:equals:false' }],
    ['missing filter', {}],
    ['partially invalid filter', { reportWhere: 'v1:status_closed:equals:false;priority_id:equals:invalid' }],
    ['unexpected clause fields', { reportWhere: 'v1:status_closed:equals:false:extra' }],
    ['invalid time entry day', { reportWhere: 'v1:time_entry_report_window:in:work_date,2026-02-30,2026-03-01' }],
    ['unsupported time entry preset', { reportWhere: 'v1:time_entry_report_window:in:start_time,2026-01-02T00%3A00%3A00.000Z,~15' }],
    ['unsupported email sample', { reportWhere: 'v1:email_processed_window:in:2026-01-01,,,unknown' }],
    ['unsupported scope', { reportScope: 'other', reportWhere: 'v1:status_closed:equals:false' }],
  ])('rejects a report link with %s before loading any tickets', async (_name, params) => {
    const result = await TicketsPage({ searchParams: Promise.resolve({ reportScope: 'client', ...params }) });
    expect(result).toMatchObject({ props: { role: 'alert', children: expect.stringContaining('This report link is invalid') } });
    expect(getConsolidatedTicketListDataMock).not.toHaveBeenCalled();
    expect(listListViewsMock).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'v1:priority_id:equals:invalid'])(
    'rejects a current report expression of %j even with a valid client refinement',
    async reportWhere => {
      const result = await TicketsPage({ searchParams: Promise.resolve({
        reportScope: 'client',
        reportVersion: '1',
        reportWhere,
        where: `v1:client.id:in:${BOARD_ID}`,
      }) });
      expect(result).toMatchObject({ props: { role: 'alert', children: expect.stringContaining('This report link is invalid') } });
      expect(getConsolidatedTicketListDataMock).not.toHaveBeenCalled();
      expect(listListViewsMock).not.toHaveBeenCalled();
    },
  );

  it('offers Reports only when the hub grants at least one report', async () => {
    expect((await renderProps({})).canOpenReports).toBe(false);
    loadAccessibleReportsMock.mockResolvedValue([{ id: 'ticket-workload' }]);
    expect((await renderProps({})).canOpenReports).toBe(true);
    loadAccessibleReportsMock.mockRejectedValue(new Error('access lookup failed'));
    expect((await renderProps({})).canOpenReports).toBe(false);
  });

});
