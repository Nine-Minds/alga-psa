import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: any;

const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
const hasPermissionMock = vi.fn();
const revalidatePathMock = vi.fn();
const scopePermitsMock = vi.fn();
const readContactGroupUsageMock = vi.fn();
const removeContactGroupMock = vi.fn();
const auditLogMock = vi.fn();
const tenantDbMock = vi.fn((conn: any, _tenant: string) => ({
  table: (table: string) => conn(table),
  unscoped: (table: string) => conn(table),
  tenantJoin: (query: any, _table?: string, _left?: string, _right?: string, options: any = {}) => {
    const join = options?.type === 'left' ? query.leftJoin : query.join;
    return typeof join === 'function' ? join.call(query) : query;
  },
}));
const actorContactId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const targetContactId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const preconfiguredContactId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const clientId = '11111111-1111-4111-8111-111111111111';
const otherClientId = '22222222-2222-4222-8222-222222222222';
const groupId = '33333333-3333-4333-8333-333333333333';
const secondGroupId = '44444444-4444-4444-8444-444444444444';
const boardIdOne = '55555555-5555-4555-8555-555555555555';
const boardIdTwo = '66666666-6666-4666-8666-666666666666';
const boardIdThree = '77777777-7777-4777-8777-777777777777';
const crossClientBoardId = '88888888-8888-4888-8888-888888888888';

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: (...args: any[]) => scopePermitsMock(...args) }),
}));

vi.mock('@alga-psa/core/server', () => ({
  readContactGroupUsage: (...args: any[]) => readContactGroupUsageMock(...args),
  removeContactGroup: (...args: any[]) => removeContactGroupMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  auditLog: (...args: any[]) => auditLogMock(...args),
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  tenantDb: (...args: any[]) => tenantDbMock(...(args as [any, string])),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('next/cache', () => ({
  revalidatePath: (...args: any[]) => revalidatePathMock(...args),
}));

describe('client portal visibility group actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      user_id: 'client-user-1',
      user_type: 'client',
      contact_id: actorContactId,
      tenant: 'tenant-1',
    };
    createTenantKnexMock.mockResolvedValue({ knex: {} as any });
    hasPermissionMock.mockResolvedValue(true);
    scopePermitsMock.mockResolvedValue(true);
  });

  it('T018: client portal admin can list visibility groups for their own client', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
              whereIn: vi.fn(() => ({
                select: vi.fn(() => ({
                  count: vi.fn(() => ({
                    groupBy: vi.fn().mockResolvedValue([
                      {
                        portal_visibility_group_id: groupId,
                        assigned_contact_count: 3,
                      },
                    ]),
                  })),
                })),
              })),
            })),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                orderBy: vi.fn().mockResolvedValue([
                  {
                    group_id: groupId,
                    client_id: clientId,
                    name: 'Standard Employees',
                    description: 'Default support boards',
                  },
                ]),
              })),
            })),
          };
        }

        if (table === 'client_portal_visibility_group_boards') {
          return {
            whereIn: vi.fn(() => ({
              select: vi.fn(() => ({
                count: vi.fn(() => ({
                  groupBy: vi.fn().mockResolvedValue([
                    { group_id: groupId, board_count: 2 },
                  ]),
                })),
              })),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { getClientPortalVisibilityGroups } = await import('./visibilityGroupActions');
    const groups = await getClientPortalVisibilityGroups();

    expect(groups).toEqual([
      expect.objectContaining({
        group_id: groupId,
        board_count: 2,
        assigned_contact_count: 3,
      }),
    ]);
  });

  it('T019: non-admin client portal users are denied access to visibility group listing actions', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: false,
                }),
              })),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { getClientPortalVisibilityGroups } = await import('./visibilityGroupActions');
    const groups = await getClientPortalVisibilityGroups();

    expect(groups).toEqual({
      permissionError: 'Permission denied: Client portal admin access is required',
    });
  });

  it('T020: client portal admins cannot fetch visibility groups for a different client', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { getClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
    const group = await getClientPortalVisibilityGroup(groupId, undefined, otherClientId);

    expect(group).toEqual({
      permissionError: 'Permission denied: Cannot manage contact groups for another client',
      messageKey: 'client-portal:errors.visibilityGroups.otherClient',
    });
  });

  it('T002: client portal admin board loading returns active tenant boards without requiring board client ownership', async () => {
    const boardsWhereMock = vi.fn(() => ({
      select: vi.fn().mockResolvedValue([
        { board_id: boardIdOne, board_name: 'General Support' },
        { board_id: boardIdTwo, board_name: 'Projects' },
      ]),
    }));

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        if (table === 'boards') {
          return {
            where: boardsWhereMock,
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { getClientPortalVisibilityGroupBoards } = await import('./visibilityGroupActions');
    const boards = await getClientPortalVisibilityGroupBoards();

    // Tenant isolation is now enforced by the tenantDb facade (tenantDb(trx, tenant))
    // rather than an explicit .where({ tenant }) on the boards query. Verify the facade
    // received the active tenant and that the boards query still filters to active boards.
    expect(tenantDbMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
    expect(boardsWhereMock).toHaveBeenCalledWith('is_inactive', false);
    expect(boards).toEqual([
      { board_id: boardIdOne, board_name: 'General Support' },
      { board_id: boardIdTwo, board_name: 'Projects' },
    ]);
  });

  it('T021: client portal admin can create a visibility group with selected board membership', async () => {
    const insertGroupMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ group_id: 'group-new' }]),
    });
    const insertGroupBoardsMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        if (table === 'boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([
                  { board_id: boardIdOne },
                  { board_id: boardIdTwo },
                ]),
              })),
            })),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            insert: insertGroupMock,
          };
        }

        if (table === 'client_portal_visibility_group_boards') {
          return {
            insert: insertGroupBoardsMock,
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { createClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
    const result = await createClientPortalVisibilityGroup({
      clientId,
      name: 'HR Contacts',
      description: 'Restricted HR boards',
      ticketScope: 'contact',
      assetScope: 'contact',
      projectScope: 'client',
      boardIds: [boardIdOne, boardIdTwo],
    });

    expect(result).toEqual({ group_id: 'group-new' });
    expect(insertGroupMock).toHaveBeenCalledWith(
      expect.objectContaining({ ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'client' })
    );
    expect(insertGroupBoardsMock).toHaveBeenCalledWith([
      { tenant: 'tenant-1', group_id: 'group-new', board_id: boardIdOne },
      { tenant: 'tenant-1', group_id: 'group-new', board_id: boardIdTwo },
    ]);
    expect(revalidatePathMock).toHaveBeenCalledWith('/client-portal/client-settings?tab=visibility-groups');
  });

  it('T022: client portal admin can edit a group name and board membership', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const deleteBoardsMock = vi.fn().mockResolvedValue(undefined);
    const insertBoardsMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        if (table === 'boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([
                  { board_id: boardIdThree },
                ]),
              })),
            })),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            where: vi.fn((filters: Record<string, any>) => ({
              first: vi.fn().mockResolvedValue(
                filters.group_id === groupId ? { group_id: groupId } : undefined
              ),
              update: updateMock,
            })),
          };
        }

        if (table === 'client_portal_visibility_group_boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([]),
              })),
              delete: deleteBoardsMock,
            })),
            insert: insertBoardsMock,
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { updateClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
    await updateClientPortalVisibilityGroup(groupId, {
      name: 'Executives',
      description: 'Exec-only boards',
      ticketScope: 'contact',
      assetScope: 'contact',
      boardIds: [boardIdThree],
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Executives',
        description: 'Exec-only boards',
        ticket_scope: 'contact',
        asset_scope: 'contact',
      })
    );
    // A scope the caller did not send is left as stored, not reset to the schema default.
    expect(updateMock.mock.calls[0][0]).not.toHaveProperty('project_scope');
    expect(deleteBoardsMock).toHaveBeenCalled();
    expect(insertBoardsMock).toHaveBeenCalledWith([
      { tenant: 'tenant-1', group_id: groupId, board_id: boardIdThree },
    ]);
  });

  it('T023: client portal admin cannot add boards from another client or tenant to a visibility group', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        if (table === 'boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([{ board_id: boardIdOne }]),
              })),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { createClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
    const result = await createClientPortalVisibilityGroup({
      clientId,
      name: 'Invalid',
      description: null,
      boardIds: [boardIdOne, crossClientBoardId],
    });

    expect(result).toEqual({
      actionError: 'One or more selected boards are no longer available. Please refresh and try again.',
      messageKey: 'client-portal:errors.visibilityGroups.boardsUnavailable',
    });
  });

  it('T003: client portal admin cannot include inactive boards when creating a visibility group', async () => {
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        if (table === 'boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([{ board_id: boardIdOne }]),
              })),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { createClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
    const result = await createClientPortalVisibilityGroup({
      clientId,
      name: 'Inactive Board Rejection',
      description: null,
      boardIds: [boardIdOne, boardIdTwo],
    });

    expect(result).toEqual({
      actionError: 'One or more selected boards are no longer available. Please refresh and try again.',
      messageKey: 'client-portal:errors.visibilityGroups.boardsUnavailable',
    });
  });

  it('allows preserving inactive boards already assigned to a group during updates', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const deleteBoardsMock = vi.fn().mockResolvedValue(undefined);
    const insertBoardsMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn(() => ({
              select: vi.fn(() => ({
                first: vi.fn().mockResolvedValue({
                  client_id: clientId,
                  is_client_admin: true,
                }),
              })),
            })),
          };
        }

        if (table === 'boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([{ board_id: boardIdThree }]),
              })),
            })),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            where: vi.fn((filters: Record<string, any>) => ({
              first: vi.fn().mockResolvedValue(
                filters.group_id === groupId ? { group_id: groupId } : undefined
              ),
              update: updateMock,
            })),
          };
        }

        if (table === 'client_portal_visibility_group_boards') {
          return {
            where: vi.fn(() => ({
              whereIn: vi.fn(() => ({
                select: vi.fn().mockResolvedValue([{ board_id: boardIdTwo }]),
              })),
              delete: deleteBoardsMock,
            })),
            insert: insertBoardsMock,
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { updateClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
    await updateClientPortalVisibilityGroup(groupId, {
      name: 'Executives',
      description: 'Exec-only boards',
      boardIds: [boardIdTwo, boardIdThree],
    });

    expect(insertBoardsMock).toHaveBeenCalledWith([
      { tenant: 'tenant-1', group_id: groupId, board_id: boardIdTwo },
      { tenant: 'tenant-1', group_id: groupId, board_id: boardIdThree },
    ]);
  });

  it('T024: client portal admin can assign a visibility group to a contact in the same client', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn((filters: Record<string, any>) => {
              if (filters.contact_name_id === targetContactId) {
                return {
                  first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  select: vi.fn(() => ({
                    first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  })),
                  update: updateMock,
                };
              }

              return {
                select: vi.fn(() => ({
                  first: vi.fn().mockResolvedValue({
                    client_id: clientId,
                    is_client_admin: true,
                  }),
                })),
              };
            }),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            where: vi.fn(() => ({
              first: vi.fn().mockResolvedValue({ group_id: groupId }),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { assignClientPortalVisibilityGroupToContact } = await import('./visibilityGroupActions');
    await assignClientPortalVisibilityGroupToContact({
      contactId: targetContactId,
      groupId,
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ portal_visibility_group_id: groupId })
    );
  });

  it('T025: client portal admin can clear a contact assignment back to full access', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn((filters: Record<string, any>) => {
              if (filters.contact_name_id === targetContactId) {
                return {
                  first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  select: vi.fn(() => ({
                    first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  })),
                  update: updateMock,
                };
              }

              return {
                select: vi.fn(() => ({
                  first: vi.fn().mockResolvedValue({
                    client_id: clientId,
                    is_client_admin: true,
                  }),
                })),
              };
            }),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { assignClientPortalVisibilityGroupToContact } = await import('./visibilityGroupActions');
    await assignClientPortalVisibilityGroupToContact({
      contactId: targetContactId,
      groupId: null,
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ portal_visibility_group_id: null })
    );
  });

  it('T027: a contact without a portal user can receive a visibility group assignment before invitation', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn((filters: Record<string, any>) => {
              if (filters.contact_name_id === preconfiguredContactId) {
                return {
                  first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  select: vi.fn(() => ({
                    first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  })),
                  update: updateMock,
                };
              }

              return {
                select: vi.fn(() => ({
                  first: vi.fn().mockResolvedValue({
                    client_id: clientId,
                    is_client_admin: true,
                  }),
                })),
              };
            }),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            where: vi.fn(() => ({
              first: vi.fn().mockResolvedValue({ group_id: groupId }),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { assignClientPortalVisibilityGroupToContact } = await import('./visibilityGroupActions');
    await assignClientPortalVisibilityGroupToContact({
      contactId: preconfiguredContactId,
      groupId,
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ portal_visibility_group_id: groupId })
    );
  });

  describe('delete', () => {
    const usage = {
      limitsPortalVisibility: true,
      members: [{ contact_name_id: targetContactId, full_name: 'Dorothy Gale', email: 'dorothy@example.com' }],
      hiddenMemberCount: 0,
      serviceRequests: [{ definition_id: 'definition-1', name: 'New laptop', leftWithoutAudience: true }],
    };

    beforeEach(() => {
      removeContactGroupMock.mockResolvedValue({ contactIds: [targetContactId], serviceRequestDefinitionIds: ['definition-1'] });
      withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback((table: string) => {
        if (table === 'contacts') {
          return { where: () => ({ select: () => ({ first: async () => ({ client_id: clientId, is_client_admin: true }) }) }) };
        }
        if (table === 'client_portal_visibility_groups') {
          return {
            where: (filters: Record<string, any>) => ({
              first: async () => ({
                [groupId]: { client_id: clientId, name: 'Executives' },
                [secondGroupId]: { client_id: otherClientId, name: 'Foreign' },
              } as Record<string, any>)[filters.group_id],
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }));
    });

    it('T033: asks for confirmation with member names, and only a count of forms', async () => {
      readContactGroupUsageMock.mockResolvedValue(usage);
      const { deleteClientPortalVisibilityGroup } = await import('./visibilityGroupActions');

      const result = await deleteClientPortalVisibilityGroup(groupId);

      expect(result).toEqual({
        ok: false,
        code: 'CONFIRMATION_REQUIRED',
        impact: {
          limitsPortalVisibility: true,
          members: [{ contact_name_id: targetContactId, full_name: 'Dorothy Gale' }],
          hiddenMemberCount: 0,
          serviceRequestCount: 1,
        },
      });
      expect(JSON.stringify(result)).not.toContain('New laptop');
      expect(removeContactGroupMock).not.toHaveBeenCalled();
      expect(revalidatePathMock).not.toHaveBeenCalled();
    });

    it('T034: deletes and revalidates once confirmed, and records it', async () => {
      const { deleteClientPortalVisibilityGroup } = await import('./visibilityGroupActions');

      await expect(deleteClientPortalVisibilityGroup(groupId, { confirmed: true })).resolves.toEqual({ ok: true });

      expect(removeContactGroupMock).toHaveBeenCalledWith(expect.anything(), { tenant: 'tenant-1', groupId });
      expect(auditLogMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ operation: 'contact_group_deleted', recordId: groupId }));
      expect(revalidatePathMock).toHaveBeenCalledWith('/client-portal/client-settings?tab=visibility-groups');
    });

    it('reads another client\'s group, or a missing one, as not found', async () => {
      const { deleteClientPortalVisibilityGroup, getClientPortalVisibilityGroupDeleteImpact } = await import('./visibilityGroupActions');
      for (const id of [secondGroupId, crossClientBoardId]) {
        await expect(deleteClientPortalVisibilityGroup(id, { confirmed: true })).resolves.toEqual({ ok: false, code: 'NOT_FOUND' });
        await expect(getClientPortalVisibilityGroupDeleteImpact(id)).resolves.toBeNull();
      }
      expect(removeContactGroupMock).not.toHaveBeenCalled();
    });

    it('refuses staff whose client scope excludes the group\'s client', async () => {
      currentUser = { user_id: 'msp-1', user_type: 'internal', tenant: 'tenant-1' };
      scopePermitsMock.mockResolvedValue(false);
      const { deleteClientPortalVisibilityGroup } = await import('./visibilityGroupActions');

      await expect(deleteClientPortalVisibilityGroup(groupId, { confirmed: true })).resolves.toMatchObject({
        messageKey: 'client-portal:errors.visibilityGroups.otherClient',
      });
      expect(scopePermitsMock).toHaveBeenCalledWith('client', clientId);
      expect(removeContactGroupMock).not.toHaveBeenCalled();
    });
  });

  describe('limit on what members see', () => {
    const boardsDelete = vi.fn(async () => 1);
    const boardsInsert = vi.fn(async () => undefined);
    const groupInsert = vi.fn((_row: any) => ({ returning: async () => [{ group_id: groupId }] }));
    const groupUpdate = vi.fn(async (_row: any) => 1);
    let storedLimit = true;

    beforeEach(() => {
      storedLimit = true;
      withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => callback((table: string) => {
        if (table === 'contacts') {
          return { where: () => ({ select: () => ({ first: async () => ({ client_id: clientId, is_client_admin: true }) }) }) };
        }
        if (table === 'boards') return { where: () => ({ whereIn: () => ({ select: async () => [{ board_id: boardIdOne }] }) }) };
        if (table === 'client_portal_visibility_groups') {
          return {
            insert: groupInsert,
            where: () => ({ first: async () => ({ group_id: groupId, limits_portal_visibility: storedLimit }), update: groupUpdate }),
          };
        }
        if (table === 'client_portal_visibility_group_boards') {
          return { insert: boardsInsert, where: () => ({ delete: boardsDelete, whereIn: () => ({ select: async () => [] }) }) };
        }
        throw new Error(`Unexpected table: ${table}`);
      }));
    });

    it('a group a client admin creates limits by default, and can be created without a limit', async () => {
      const { createClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
      await createClientPortalVisibilityGroup({ name: 'Default', boardIds: [boardIdOne] });
      await createClientPortalVisibilityGroup({ name: 'Named', limitsPortalVisibility: false, boardIds: [boardIdOne] });

      expect(groupInsert.mock.calls.map(([row]) => row.limits_portal_visibility)).toEqual([true, false]);
      expect(boardsInsert).toHaveBeenCalledTimes(1);
    });

    it('switching the limit off keeps the stored boards and scopes', async () => {
      const { updateClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
      await updateClientPortalVisibilityGroup(groupId, { name: 'Named', limitsPortalVisibility: false, ticketScope: 'client' });

      expect(groupUpdate.mock.calls[0][0]).toMatchObject({ limits_portal_visibility: false });
      expect(groupUpdate.mock.calls[0][0]).not.toHaveProperty('ticket_scope');
      expect(boardsDelete).not.toHaveBeenCalled();
    });

    it('a caller that does not send the setting leaves it as stored', async () => {
      storedLimit = false;
      const { updateClientPortalVisibilityGroup } = await import('./visibilityGroupActions');
      await updateClientPortalVisibilityGroup(groupId, { name: 'Renamed', boardIds: [] });

      expect(groupUpdate.mock.calls[0][0]).not.toHaveProperty('limits_portal_visibility');
      expect(boardsDelete).not.toHaveBeenCalled();
    });
  });

  it('T032: the latest client portal admin assignment wins without lock semantics', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn((filters: Record<string, any>) => {
              if (filters.contact_name_id === targetContactId) {
                return {
                  first: vi.fn().mockResolvedValue({ client_id: clientId }),
                  select: vi.fn(() => ({
                    first: vi.fn().mockResolvedValue({
                      client_id: clientId,
                      portal_visibility_group_id: secondGroupId,
                    }),
                  })),
                  update: updateMock,
                };
              }

              return {
                select: vi.fn(() => ({
                  first: vi.fn().mockResolvedValue({
                    client_id: clientId,
                    is_client_admin: true,
                  }),
                })),
              };
            }),
          };
        }

        if (table === 'client_portal_visibility_groups') {
          return {
            where: vi.fn(() => ({
              first: vi.fn().mockResolvedValue({ group_id: groupId }),
            })),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    const { assignClientPortalVisibilityGroupToContact } = await import('./visibilityGroupActions');
    await assignClientPortalVisibilityGroupToContact({
      contactId: targetContactId,
      groupId,
    });

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ portal_visibility_group_id: groupId })
    );
  });
});
