import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientContactVisibilityContext } from '../../../../tickets/src/lib/clientPortalVisibility.server';

vi.mock('@alga-psa/authorization/recordMutationAuthorization', async (original) => ({
  ...(await original<typeof import('@alga-psa/authorization/recordMutationAuthorization')>()),
  authorizeRecordMutation: async (trx: any, { recordId }: { recordId: string }) =>
    trx('contacts').where({ contact_name_id: recordId }).first(),
}));

// Integration-style flow tests: comfortably sub-second locally, but loaded CI
// runners have blown the 5s default (run 29615580963).
vi.setConfig({ testTimeout: 20_000 });

const hasPermissionAsyncMock = vi.fn();
const createTenantKnexMock = vi.fn(async () => ({ knex: {} as any }));
const withTransactionMock = vi.fn();

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: () => createTenantKnexMock(),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
    tenantJoin: (query: any) => query.join?.() ?? query,
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'msp-user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'msp-user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('../../lib/authHelpers', () => ({
  hasPermissionAsync: (...args: any[]) => hasPermissionAsyncMock(...args),
  isMspUser: (user: any) => user?.user_type === 'internal',
  isClientPortalUser: (user: any) => user?.user_type === 'client',
  hasMspPermission: async (user: any, resource: string, action: string, db?: any) =>
    user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db),
  assertMspPermission: async (user: any, resource: string, action: string, message: string, db?: any) => {
    if (!(user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db))) {
      throw new Error(message);
    }
  },
  assertMspOrClientPortalOwnClientPermission: async (user: any, _tenant: string, _clientId: string, resource: string, action: string, message: string, db?: any) => {
    if (!(user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db))) {
      throw new Error(message);
    }
  },
}));

type VisibilityState = {
  contacts: Array<{
    tenant: string;
    contact_name_id: string;
    client_id: string;
    portal_visibility_group_id: string | null;
  }>;
  groups: Array<{
    ticket_scope: 'client' | 'contact';
    tenant: string;
    group_id: string;
    client_id: string;
  }>;
  boards: Array<{
    tenant: string;
    board_id: string;
    is_inactive?: boolean;
  }>;
  groupBoards: Array<{
    tenant: string;
    group_id: string;
    board_id: string;
  }>;
};

function pickFields<T extends Record<string, any>>(row: T | undefined, columns?: string[]) {
  if (!row) {
    return undefined;
  }

  if (!columns?.length) {
    return row;
  }

  return columns.reduce<Record<string, any>>((acc, column) => {
    const key = column.includes('.') ? column.split('.').pop()! : column;
    acc[key] = row[key];
    return acc;
  }, {});
}

function matchesFilters(row: Record<string, any>, filters: Record<string, any>) {
  return Object.entries(filters).every(([key, value]) => row[key] === value);
}

function createVisibilityTrx(state: VisibilityState) {
  return ((table: string) => {
    // Extract base table name and alias from table string (e.g., 'asset_associations as aa' -> 'asset_associations')
    const baseTable = table.split(' ')[0];

    if (baseTable === 'boards') {
      return { select: async () => [] };
    }

    if (baseTable === 'contacts') {
      return {
        where: (filters: Record<string, any>) => {
          const matches = state.contacts.filter((row) => matchesFilters(row, filters));
          return {
            first: async (...columns: string[]) => pickFields(matches[0], columns),
            update: async (updates: Record<string, any>) => {
              matches.forEach((row) => Object.assign(row, updates));
              return matches.length;
            },
            // Reports-to edges: this fixture has no manager hierarchy.
            whereNotNull: () => ({ select: async () => [] }),
          };
        },
      };
    }

    if (baseTable === 'client_portal_visibility_groups') {
      return {
        where: (filters: Record<string, any>) => {
          const matches = state.groups.filter((row) => matchesFilters(row, filters));
          return {
            first: async (...columns: string[]) => pickFields(matches[0], columns),
          };
        },
      };
    }

    if (table === 'client_portal_visibility_group_boards as cvgb') {
      return {
        join: () => ({
          where: (filters: Record<string, any>) => ({
            select: async () =>
              state.groupBoards
                .filter((row) => {
                  const board = state.boards.find((candidate) => candidate.board_id === row.board_id);
                  return (
                    (!filters['cvgb.tenant'] || row.tenant === filters['cvgb.tenant']) &&
                    row.group_id === filters['cvgb.group_id'] &&
                    (!filters['cvgb.tenant'] || board?.tenant === filters['cvgb.tenant'])
                  );
                })
                .map((row) => ({ board_id: row.board_id })),
          }),
        }),
      };
    }

    // No billing-profile ticket grants in this fixture: reassigning a
    // visibility group must not depend on them.
    if (baseTable === 'client_billing_profiles' || baseTable === 'billing_profile_contacts') {
      return {
        where: () => ({ select: async () => [] }),
      };
    }

    // Shared workspace tables are referenced but not needed for this fixture
    if (baseTable === 'asset_associations' || baseTable === 'asset_group_members' || baseTable === 'asset_groups' || baseTable === 'asset_group_contacts') {
      return {
        join: () => ({
          where: () => ({
            whereIn: () => ({
              distinct: async () => [],
            }),
          }),
        }),
      };
    }

    throw new Error(`Unexpected table: ${table}`);
  }) as any;
}

describe('contactActions visibility group integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermissionAsyncMock.mockResolvedValue(true);
  });

  it('T031: MSP assignment replacement is immediately reflected in client portal visibility resolution', async () => {
    const state: VisibilityState = {
      contacts: [
        {
          tenant: 'tenant-1',
          contact_name_id: 'contact-1',
          client_id: 'client-a',
          portal_visibility_group_id: 'group-1',
        },
      ],
      groups: [
        { tenant: 'tenant-1', group_id: 'group-1', client_id: 'client-a', ticket_scope: 'client' },
        { tenant: 'tenant-1', group_id: 'group-2', client_id: 'client-a', ticket_scope: 'contact' },
      ],
      boards: [
        { tenant: 'tenant-1', board_id: 'board-1' },
        { tenant: 'tenant-1', board_id: 'board-2' },
      ],
      groupBoards: [
        { tenant: 'tenant-1', group_id: 'group-1', board_id: 'board-1' },
        { tenant: 'tenant-1', group_id: 'group-2', board_id: 'board-2' },
      ],
    };

    const trx = createVisibilityTrx(state);
    withTransactionMock.mockImplementation(async (_db: any, callback: (innerTrx: any) => Promise<unknown>) =>
      callback(trx)
    );

    const initialVisibility = await getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1');
    expect(initialVisibility.visibleBoardIds).toEqual(['board-1']);

    const { assignClientPortalVisibilityGroupToContact } = await import('./contactActions');
    await assignClientPortalVisibilityGroupToContact('contact-1', 'group-2');

    const updatedVisibility = await getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1');
    expect(updatedVisibility.visibilityGroupId).toBe('group-2');
    expect(updatedVisibility.visibleBoardIds).toEqual(['board-2']);
    expect(updatedVisibility.effectiveTicketScope).toBe('contact');
  }, 15_000);

  it('T001: MSP board loading returns active tenant boards without requiring board client ownership', async () => {
    const boardsSelectMock = vi.fn().mockResolvedValue([
      { board_id: 'board-1', board_name: 'General Support' },
      { board_id: 'board-2', board_name: 'Projects' },
    ]);
    const boardsAndWhereMock = vi.fn(() => ({ select: boardsSelectMock }));

    withTransactionMock.mockImplementation(async (_db: any, callback: (innerTrx: any) => Promise<unknown>) =>
      callback(
        ((table: string) => {
          if (table === 'contacts') {
            return {
              where: () => ({
                first: async () => ({ contact_name_id: 'contact-1', client_id: 'client-a' }),
              }),
            };
          }

          if (table === 'boards') {
            return {
              andWhere: boardsAndWhereMock,
            };
          }

          throw new Error(`Unexpected table: ${table}`);
        }) as any
      )
    );

    const { getClientPortalVisibilityBoardsByClient } = await import('./contactActions');
    const boards = await getClientPortalVisibilityBoardsByClient('contact-1');

    expect(boardsAndWhereMock).toHaveBeenCalledWith('is_inactive', false);
    expect(boards).toEqual([
      { board_id: 'board-1', board_name: 'General Support' },
      { board_id: 'board-2', board_name: 'Projects' },
    ]);
  });
});
