import { describe, expect, it, vi } from 'vitest';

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
  getConsolidatedTicketListData: async () => ({ options: {}, tickets: [], totalCount: 0 }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => serverUser,
  getCurrentUserPermissions: async () => ['ticket:update'],
  getUserPreference: async () => null,
}));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({ getTicketingDisplaySettings: async () => ({}) }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeams: async () => [hydratedTeam], isTeamActionError: () => false }));
vi.mock('@enterprise/lib/actions/smartSearchActions', () => ({ getSmartSearchAvailability: async () => ({ available: false }) }));
vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({ findBoardById: async () => undefined }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async () => ({ t: () => 'error' }) }));
vi.mock('@/lib/productAccess', () => ({ getCurrentTenantProduct: async () => 'psa' }));
vi.mock('@alga-psa/msp-composition/tickets/MspTicketsPageClient', () => ({ default: () => null }));

describe('Tickets page user serialization boundary', () => {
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
  });
});
