/**
 * Ticket alga-2026-0003292: the user-management actions must put every change
 * that can empty a role set, or take the tenant's last admin, through the
 * shared guard. The guard itself is covered in packages/db
 * (userRoleFloor.test.ts); here the wiring is pinned — the guard is called with
 * the right change, the write does not happen on a refusal, and the refusal
 * comes back in the action's own result shape with its i18n key.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnexMock = vi.hoisted(() => vi.fn(async () => ({ knex: {} as any })));
const withTransactionMock = vi.hoisted(() => vi.fn());
const hasPermissionMock = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<boolean> => true));
const assertUserRoleFloorMock = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true })));
const publishWorkflowEventMock = vi.hoisted(() => vi.fn(async () => undefined));
const deleteEntityWithValidationMock = vi.hoisted(() => vi.fn());
const getUserWithRolesMock = vi.hoisted(() => vi.fn(async () => ({ user_id: 'target-1' })));
// contacts.is_client_admin is re-derived from the roles by this shared helper;
// its own decision table is covered in packages/db (clientPortalAdminFlag.test.ts).
const syncContactClientAdminFlagMock = vi.hoisted(() => vi.fn(async (..._args: any[]) => undefined));

vi.mock('@alga-psa/core', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: deleteEntityWithValidationMock,
}));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (...args: any[]) => any) =>
    (...args: any[]) =>
      fn({ user_id: 'actor-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => any) => fn,
}));

class UserRoleFloorErrorStub extends Error {
  readonly name = 'UserRoleFloorError';
  constructor(message: string, readonly violation: string) {
    super(message);
  }
}

vi.mock('@alga-psa/db', () => ({
  lockClientPortalMutations: vi.fn(async () => undefined),
  createTenantKnex: createTenantKnexMock,
  withTransaction: withTransactionMock,
  withAdminTransaction: vi.fn(),
  recordTicketAssigneeChange: vi.fn(),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    unscoped: (t: string, _reason?: string) => conn(t),
    tenantJoin: (query: any) => query,
  }),
  assertUserRoleFloor: (...args: any[]) => assertUserRoleFloorMock(...args),
  isUserRoleFloorRejected: (result: any) => result?.ok === false,
  isUserRoleFloorError: (error: any) => error?.name === 'UserRoleFloorError',
  UserRoleFloorError: UserRoleFloorErrorStub,
  syncContactClientAdminFlag: (...args: any[]) => syncContactClientAdminFlagMock(...args),
  // Stand-ins for the shared role writes: the same statements against the
  // caller's transaction followed by the flag sync, so this suite keeps
  // asserting the writer's own sequence (guard, then delete/insert, then the
  // re-derived flag). The helpers themselves are covered by
  // packages/db/src/lib/userRoleWrites.test.ts.
  setUserRoles: async (trx: any, tenant: string, userId: string, roleIds: string[]) => {
    await trx('user_roles').where({ user_id: userId }).del();
    if (roleIds.length > 0) {
      await trx('user_roles').insert(roleIds.map((role_id) => ({ tenant, user_id: userId, role_id })));
    }
    await syncContactClientAdminFlagMock(trx, tenant, userId);
  },
  addUserRoles: async (trx: any, tenant: string, userId: string, roleIds: string[]) => {
    const rows = roleIds.map((role_id) => ({ tenant, user_id: userId, role_id }));
    if (rows.length > 0) {
      await trx('user_roles').insert(rows);
    }
    await syncContactClientAdminFlagMock(trx, tenant, userId);
    return rows;
  },
  // The seat-technician guard has its own suite; these tests pin the writer's own behaviour.
  assertSeatTechnicianWrite: async () => undefined,
  isSeatTechnicianGuardError: () => false,
}));

vi.mock('../../../../db/src/lib/tenantDb', () => ({ tenantDb: (conn: any) => ({ table: conn }) }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn() }));
vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    update: vi.fn(),
    getUserWithRoles: getUserWithRolesMock,
    getUserRoles: vi.fn(async () => []),
    getUserRolesWithPermissions: vi.fn(async () => []),
    isInReportsToChain: vi.fn(async () => false),
  },
}));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { upsert: vi.fn() } }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishNonCatalogWorkflowEvent: publishWorkflowEventMock,
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/user-composition/lib/permissions', () => ({
  hasPermission: hasPermissionMock,
  throwPermissionError: (what: string) => {
    throw new Error(`Permission denied: ${what}`);
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const INTERNAL_TARGET = { user_id: 'target-1', user_type: 'internal' };

/** users.first() for assertInteractiveUserTarget, plus user_roles write spies. */
function buildRolesTrx(spies: { del: () => Promise<number>; insert: (rows: unknown) => Promise<unknown> }) {
  const trx: any = (table: string) => {
    if (table === 'users') return { where: () => ({ first: async () => INTERNAL_TARGET }) };
    if (table === 'user_roles') {
      return {
        where: () => ({ del: spies.del, pluck: async () => ['role-admin'] }),
        insert: spies.insert,
      };
    }
    if (table === 'roles') {
      return { whereIn: (_column: string, ids: string[]) => ({
        select: async () => ids.filter(id => id === 'role-tech').map(role_id => ({ role_id, msp: true })),
      }) };
    }
    if (table === 'role_permissions as rp') {
      return { whereIn: () => ({ where: () => ({ select: async () => [] }) }) };
    }
    throw new Error(`Unexpected table ${table}`);
  };
  trx.isTransaction = true;
  return trx;
}

beforeEach(() => {
  vi.clearAllMocks();
  hasPermissionMock.mockResolvedValue(true);
  assertUserRoleFloorMock.mockResolvedValue({ ok: true });
});

describe('updateUserRoles', () => {
  it('refuses an empty role list and writes nothing', async () => {
    assertUserRoleFloorMock.mockResolvedValue({
      ok: false,
      violation: 'last_role',
      message: 'A user must keep at least one role. Assign another role first, then remove this one.',
    });
    const spies = { del: vi.fn(async () => 1), insert: vi.fn(async () => []) };
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildRolesTrx(spies))
    );

    const { updateUserRoles } = await import('./userActions');

    await expect(updateUserRoles('target-1', [])).resolves.toEqual({
      success: false,
      error: 'A user must keep at least one role. Assign another role first, then remove this one.',
      messageKey: 'msp/settings:errors.roles.lastRole',
    });
    expect(spies.del).not.toHaveBeenCalled();
    expect(spies.insert).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(assertUserRoleFloorMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', {
      kind: 'set_roles',
      userId: 'target-1',
      roleIds: [],
    });
  });

  it('refuses a swap that drops the last admin', async () => {
    assertUserRoleFloorMock.mockResolvedValue({
      ok: false,
      violation: 'last_msp_admin',
      message: 'A tenant must keep at least one active MSP Admin user.',
    });
    const spies = { del: vi.fn(async () => 1), insert: vi.fn(async () => []) };
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildRolesTrx(spies))
    );

    const { updateUserRoles } = await import('./userActions');

    await expect(updateUserRoles('target-1', ['role-tech'])).resolves.toEqual({
      success: false,
      error: 'A tenant must keep at least one active MSP Admin user.',
      messageKey: 'msp/settings:errors.roles.lastMspAdmin',
    });
    expect(spies.del).not.toHaveBeenCalled();
  });

  it('replaces the role set when the floors allow it', async () => {
    const spies = { del: vi.fn(async () => 1), insert: vi.fn(async () => []) };
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildRolesTrx(spies))
    );

    const { updateUserRoles } = await import('./userActions');

    await expect(updateUserRoles('target-1', ['role-admin', 'role-tech'])).resolves.toBeUndefined();
    expect(spies.del).toHaveBeenCalledTimes(1);
    expect(spies.insert).toHaveBeenCalledTimes(1);
  });

  // alga-2026-0003317: contacts.is_client_admin is a mirror of the portal
  // 'Admin' role, so the set-replace path re-derives it in its own transaction.
  it('re-derives the portal admin flag in the same transaction as the role writes', async () => {
    const spies = { del: vi.fn(async () => 1), insert: vi.fn(async () => []) };
    let seenTrx: any;
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) => {
      seenTrx = buildRolesTrx(spies);
      return cb(seenTrx);
    });

    const { updateUserRoles } = await import('./userActions');

    await updateUserRoles('target-1', ['role-admin']);

    expect(syncContactClientAdminFlagMock).toHaveBeenCalledWith(seenTrx, 'tenant-1', 'target-1');
    expect(spies.insert.mock.invocationCallOrder[0]).toBeLessThan(
      syncContactClientAdminFlagMock.mock.invocationCallOrder[0]
    );
  });

  it('leaves the portal admin flag alone when the floors refuse the change', async () => {
    assertUserRoleFloorMock.mockResolvedValue({
      ok: false,
      violation: 'last_role',
      message: 'A user must keep at least one role. Assign another role first, then remove this one.',
    });
    const spies = { del: vi.fn(async () => 1), insert: vi.fn(async () => []) };
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildRolesTrx(spies))
    );

    const { updateUserRoles } = await import('./userActions');

    await updateUserRoles('target-1', []);

    expect(syncContactClientAdminFlagMock).not.toHaveBeenCalled();
  });
});

describe('deleteUser', () => {
  function buildPreCheckTrx() {
    const trx: any = (table: string) => {
      if (table === 'users') return { where: () => ({ first: async () => INTERNAL_TARGET }) };
      if (table === 'clients') return { where: () => ({ first: async () => undefined }) };
      throw new Error(`Unexpected table ${table}`);
    };
    trx.isTransaction = true;
    return trx;
  }

  it('refuses to delete the last active MSP admin', async () => {
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildPreCheckTrx())
    );
    // The real deleteEntityWithValidation runs the cleanup callback inside its
    // own transaction and lets a throw propagate; so does this stub.
    deleteEntityWithValidationMock.mockImplementation(
      async (_entity: string, _id: string, _db: any, tenant: string, perform: any) => {
        const trx: any = () => {
          throw new Error('no table access expected after the refusal');
        };
        trx.isTransaction = true;
        await perform(trx, tenant);
        return { canDelete: true, deleted: true, dependencies: [], alternatives: [] };
      }
    );
    assertUserRoleFloorMock.mockResolvedValue({
      ok: false,
      violation: 'last_msp_admin',
      message: 'A tenant must keep at least one active MSP Admin user.',
    });

    const { deleteUser } = await import('./userActions');

    await expect(deleteUser('target-1')).resolves.toEqual({
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: 'A tenant must keep at least one active MSP Admin user.',
      dependencies: [],
      alternatives: [],
    });
    expect(assertUserRoleFloorMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', {
      kind: 'delete_user',
      userId: 'target-1',
    });
  });

  it('still deletes a user who has roles', async () => {
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildPreCheckTrx())
    );
    const performed = vi.fn();
    deleteEntityWithValidationMock.mockImplementation(
      async (_entity: string, _id: string, _db: any, tenant: string, perform: any) => {
        const trx: any = () => ({
          where: () => ({ update: async () => 1, del: async () => 1, whereIn: () => ({ del: async () => 1 }) }),
          orWhere: () => ({ update: async () => 1 }),
        });
        trx.isTransaction = true;
        // The cleanup body itself is covered by userActions.test.ts; here only
        // the guard's verdict matters, so the callback is observed, not run.
        performed(trx, tenant);
        return { canDelete: true, deleted: true, dependencies: [], alternatives: [] };
      }
    );

    const { deleteUser } = await import('./userActions');

    await expect(deleteUser('target-1')).resolves.toMatchObject({ success: true, deleted: true });
    expect(performed).toHaveBeenCalledTimes(1);
  });
});

describe('updateUser', () => {
  /** users.first() for assertInteractiveUserTarget; boards only on an allow. */
  function buildUpdateTrx(boardsUpdate: ReturnType<typeof vi.fn>) {
    const trx: any = (table: string) => {
      if (table === 'users') {
        return {
          where: () => ({
            first: async () => INTERNAL_TARGET,
            select: () => ({ first: async () => ({ ...INTERNAL_TARGET, is_inactive: false }) }),
            update: async () => 1,
          }),
        };
      }
      if (table === 'boards') return { where: () => ({ update: boardsUpdate }) };
      throw new Error(`Unexpected table ${table}`);
    };
    trx.isTransaction = true;
    trx.schema = { hasTable: async () => false };
    return trx;
  }

  it('refuses to deactivate the last active MSP admin and leaves boards alone', async () => {
    assertUserRoleFloorMock.mockResolvedValue({
      ok: false,
      violation: 'last_msp_admin',
      message: 'A tenant must keep at least one active MSP Admin user.',
    });
    const boardsUpdate = vi.fn(async () => 1);
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildUpdateTrx(boardsUpdate))
    );

    const { updateUser } = await import('./userActions');

    await expect(updateUser('target-1', { is_inactive: true } as any)).resolves.toEqual({
      success: false,
      code: 'LAST_MSP_ADMIN',
      error: 'A tenant must keep at least one active MSP Admin user.',
      messageKey: 'msp/settings:errors.roles.lastMspAdmin',
    });
    expect(assertUserRoleFloorMock).toHaveBeenCalledWith(expect.anything(), 'tenant-1', {
      kind: 'deactivate_user',
      userId: 'target-1',
    });
    expect(boardsUpdate).not.toHaveBeenCalled();
  });

  it('does not consult the floor when the update leaves the user active', async () => {
    const boardsUpdate = vi.fn(async () => 1);
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
      cb(buildUpdateTrx(boardsUpdate))
    );

    const { updateUser } = await import('./userActions');

    await updateUser('target-1', { phone: '555-0100' } as any);
    expect(assertUserRoleFloorMock).not.toHaveBeenCalled();
  });
});

describe('deactivateUserWithDisposition', () => {
  it('refuses to deactivate the last active MSP admin, before any work is disposed', async () => {
    assertUserRoleFloorMock.mockResolvedValue({
      ok: false,
      violation: 'last_msp_admin',
      message: 'A tenant must keep at least one active MSP Admin user.',
    });
    withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) => {
      const trx: any = (table: string) => {
        if (table === 'users') return { where: () => ({ first: async () => INTERNAL_TARGET }) };
        throw new Error(`Unexpected table ${table}`);
      };
      trx.isTransaction = true;
      return cb(trx);
    });

    const { deactivateUserWithDisposition } = await import('./userActions');

    await expect(
      deactivateUserWithDisposition('target-1', {
        tickets: { action: 'unassign' },
        projectTasks: { action: 'unassign' },
      })
    ).resolves.toEqual({
      success: false,
      code: 'DEACTIVATION_FAILED',
      error: 'A tenant must keep at least one active MSP Admin user.',
      messageKey: 'msp/settings:errors.roles.lastMspAdmin',
    });
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });
});


describe('deactivation ticket disposition through the resource and team cores', () => {
  it.each(['unassign', 'archive', 'reassign'] as const)('%s preserves the ticket assignment invariant', async action => {
    const rows: Record<string, any[]> = {
      users: [INTERNAL_TARGET, { user_id: 'next-1', user_type: 'internal', is_inactive: false }],
      tickets: [{ ticket_id: 'ticket-1', board_id: 'board-1', assigned_to: 'target-1', assigned_team_id: 'team-1' }],
      ticket_resources: [
        { ticket_id: 'ticket-1', assigned_to: 'target-1', additional_user_id: 'member-1', role: 'team_member' },
        { ticket_id: 'ticket-1', assigned_to: 'target-1', additional_user_id: 'support-1', role: 'support' },
      ],
      statuses: [{ status_id: 'closed-1', board_id: 'board-1', status_type: 'ticket', is_closed: true }],
      ticket_audit_logs: [], project_tasks: [], project_status_mappings: [], boards: [],
    };
    const beforeResources = structuredClone(rows.ticket_resources);
    // Real helpers run against an immediate resource FK double: a raw principal
    // mutation fails if the old principal still has resources attached.
    const trx: any = (tableName: string) => {
      const table = tableName.split(' as ')[0];
      let selected = rows[table] ?? [];
      const builder: any = {
        where(criteria: any, value?: any) {
          const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
          selected = selected.filter(row => entries.every(([key, val]) => row[String(key).split('.').pop()!] === val));
          return builder;
        },
        andWhere: (key: string, value: any) => builder.where(key, value),
        whereExists: () => builder, whereRaw: () => builder, whereIn: () => builder, orderBy: () => builder,
        select: () => builder,
        first: async () => selected[0] ? { ...selected[0] } : undefined,
        then: (resolve: any) => Promise.resolve(selected.map(row => ({ ...row }))).then(resolve),
        delete: async () => { rows[table] = rows[table].filter(row => !selected.includes(row)); },
        insert: async (data: any) => { rows[table].push(...(Array.isArray(data) ? data : [data])); },
        forUpdate: () => builder,
        update: (data: any) => {
          const run = async () => {
          if (table === 'tickets' && 'assigned_to' in data) {
            for (const ticket of selected) {
              if (ticket.assigned_to !== data.assigned_to && rows.ticket_resources.some(resource => resource.ticket_id === ticket.ticket_id)) {
                throw new Error('ticket_resources composite foreign key violation');
              }
            }
          }
          selected.forEach(row => Object.assign(row, data));
          return selected.length;
          };
          const written = run();
          return {
            then: (resolve: any, reject: any) => written.then(resolve, reject),
            returning: async () => { await written; return selected.map(row => ({ ...row })); },
          };
        },
      };
      return builder;
    };
    trx.raw = () => 'status-clock';
    trx.fn = { now: () => 'db-now' };
    withTransactionMock.mockImplementation(async (_db: any, work: any) => work(trx));
    const { deactivateUserWithDisposition } = await import('./userActions');
    const result = await deactivateUserWithDisposition('target-1', {
      tickets: action === 'reassign' ? { action, assigneeId: 'next-1' } : { action },
      projectTasks: { action: 'unassign' },
    });
    expect(result).toMatchObject({ success: true });
    if (action === 'reassign') {
      expect(rows.tickets[0]).toMatchObject({ assigned_to: 'next-1', assigned_team_id: 'team-1' });
      expect(rows.ticket_resources).toEqual(beforeResources.map(row => ({ ...row, assigned_to: 'next-1' })));
    } else {
      expect(rows.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null, updated_by: 'actor-1' });
      expect(rows.ticket_resources).toEqual([]);
    }
    if (action === 'archive') expect(rows.tickets[0]).toMatchObject({ status_id: 'closed-1', is_closed: true });
    expect(rows.users[0].is_inactive).toBe(true);
    expect(publishWorkflowEventMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ eventType: 'USER_UPDATED' }));
  });
});
