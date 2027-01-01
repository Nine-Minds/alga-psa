import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  productCode: 'psa',
  workspaceReadOnly: false,
  permissions: ['ticket:update'],
  pageSizePreference: null as number | null,
  lastBoardPreference: null as string | null,
  listViews: { views: [] as any[], defaultViewId: null as string | null, canShare: false },
  consolidatedRequest: null as { filters: any; page: number; pageSize: number } | null,
}));
const credential = 'synthetic-ticket-page-credential-canary';
const serverUser = {
  user_id: 'admin-1', username: 'admin', first_name: 'Ada', last_name: 'Example',
  email: 'ada@example.test', tenant: 'tenant-1', user_type: 'internal', is_inactive: false,
  hashed_password: credential, two_factor_secret: credential, recovery_codes: [credential],
};
const hydratedTeam = {
  team_id: 'team-1', team_name: 'Support', manager_id: 'admin-1', tenant: 'tenant-1',
  members: [{ ...serverUser, roles: [], role: 'lead' }],
};

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getConsolidatedTicketListData: async (filters: any, page: number, pageSize: number) => {
    state.consolidatedRequest = { filters, page, pageSize };
    return { options: {}, tickets: [], totalCount: 0 };
  },
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => serverUser,
  getCurrentUserPermissions: async () => state.permissions,
  getUserPreference: async (_userId: string, key: string) => key === 'tickets_list_page_size'
    ? state.pageSizePreference
    : state.lastBoardPreference,
}));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({ getTicketingDisplaySettings: async () => ({}) }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeams: async () => [hydratedTeam], isTeamActionError: () => false }));
vi.mock('@enterprise/lib/actions/smartSearchActions', () => ({ getSmartSearchAvailability: async () => ({ available: false }) }));
vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({
  findBoardById: async () => undefined,
  getBoardIdentities: async () => [],
  getBoardListStats: async () => null,
}));
vi.mock('@alga-psa/tickets/actions/clientLookupActions', () => ({
  listTicketFilterLocations: async () => [],
  listTicketFilterContactGroups: async () => [],
}));
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({ checkCurrentUserPermissions: async () => [] }));
vi.mock('@alga-psa/list-views/actions/listViewActions', () => ({ listListViews: async () => state.listViews }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ checkTagPermissions: async () => [], getAllTags: async () => [] }));
vi.mock('@/lib/co-managed/workspaceReadOnly', () => ({ getWorkspaceReadOnly: async () => state.workspaceReadOnly }));
vi.mock('@/components/co-managed/CoManagedCalloutStrip', () => ({ CoManagedCalloutStrip: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async () => ({ t: () => 'error' }) }));
vi.mock('@/lib/productAccess', () => ({ getCurrentTenantProduct: async () => state.productCode }));
vi.mock('@alga-psa/msp-composition/tickets/MspTicketsPageClient', () => ({ default: () => null }));

describe('Tickets page user serialization boundary', () => {
  beforeEach(() => {
    state.productCode = 'psa';
    state.workspaceReadOnly = false;
    state.permissions = ['ticket:update'];
    state.pageSizePreference = null;
    state.lastBoardPreference = null;
    state.listViews = { views: [], defaultViewId: null, canShare: false };
    state.consolidatedRequest = null;
  });

  it('passes only display fields for currentUser and safe hydrated team members', async () => {
    const { default: TicketsPage } = await import('./page');
    const tree = await TicketsPage({ searchParams: Promise.resolve({ boardId: 'board-1' }) });
    const clientProps = (tree as any).props.children.props;
    const serialized = JSON.stringify(clientProps);

    expect(serialized).not.toContain(credential);
    expect(clientProps.currentUser).toEqual({
      user_id: 'admin-1', first_name: 'Ada', last_name: 'Example', email: 'ada@example.test', tenant: 'tenant-1',
    });
    expect(clientProps.initialTeams[0].members[0]).toMatchObject({
      user_id: 'admin-1', first_name: 'Ada', email: 'ada@example.test', role: 'lead',
    });
    expect(clientProps.canUpdateTickets).toBe(true);
    expect(clientProps.listCallout).toBeDefined();
  });

  it('removes ticket write controls for a read-only co-managed workspace', async () => {
    state.productCode = 'co_managed';
    state.workspaceReadOnly = true;
    const { default: TicketsPage } = await import('./page');

    const tree = await TicketsPage({ searchParams: Promise.resolve({}) });
    const clientProps = (tree as any).props.children.props;

    expect(clientProps.workspaceReadOnly).toBe(true);
    expect(clientProps.canUpdateTickets).toBe(false);
  });

  it('resolves a named view before the initial ticket list fetch and seeds the picker', async () => {
    state.pageSizePreference = 50;
    state.lastBoardPreference = 'board-memory';
    const view = {
      view_id: 'view-1', list_key: 'tickets', name: 'Urgent queue', visibility: 'private',
      owner_user_id: 'admin-1', owner_name: 'Ada Example',
      settings: { filters: { boardIds: ['board-view'], priorityId: 'high' }, sort: { by: 'updated_at', direction: 'asc' }, pageSize: 25 },
      schema_version: 1, created_at: '', updated_at: '', isOwner: true, canEdit: true, isMyDefault: true,
    };
    state.listViews = { views: [view], defaultViewId: null, canShare: false };
    const { default: TicketsPage } = await import('./page');

    const tree = await TicketsPage({ searchParams: Promise.resolve({ view: 'view-1' }) });
    const clientProps = (tree as any).props.children.props;

    expect(state.consolidatedRequest).toMatchObject({
      filters: { boardIds: ['board-view'], priorityId: 'high', sortBy: 'updated_at', sortDirection: 'asc' },
      pageSize: 25,
    });
    expect(clientProps.initialListViewCollection.views).toEqual([view]);
    expect(clientProps.initialAppliedListView).toEqual(view);
    expect(clientProps.initialPageSize).toBe(25);
    expect(clientProps.initialPageSizePreference).toBe(50);
    expect(clientProps.initialLastActiveBoardPreference).toBe('board-memory');
    expect(clientProps.initialFilterLocations).toEqual([]);
    expect(clientProps.initialBoardStats).toBeNull();
    expect(clientProps.initialBoardIdentities).toEqual([]);
    expect(clientProps.initialTemplatePermissions.loaded).toBe(true);
  });
});
