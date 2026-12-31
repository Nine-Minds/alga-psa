import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenantDbMock = vi.fn();
vi.mock('@alga-psa/db', () => ({
  tenantDb: (...args: unknown[]) => tenantDbMock(...args),
}));

const { canManageSchedule, isMspAdmin } = await import('./manageRights');

const TENANT = '11111111-1111-1111-1111-111111111111';

interface RoleRow {
  user_id: string;
  role_name: string;
  msp: boolean;
}

/**
 * The user_roles ⋈ roles read, in memory. `tenantJoin` is a no-op here because
 * the rows are already the joined shape; what the test cares about is which
 * predicates the query applies.
 */
function fakeTenantDb(roles: RoleRow[]) {
  return {
    table() {
      let rows = [...roles];
      const builder: any = {
        where(column: string, value: unknown) {
          const key = column.replace(/^[a-z]+\./, '');
          rows = rows.filter((row) => (row as never as Record<string, unknown>)[key] === value);
          return builder;
        },
        whereRaw(sql: string, bindings: unknown[]) {
          expect(sql).toContain('LOWER(r.role_name)');
          rows = rows.filter((row) => row.role_name.toLowerCase() === bindings[0]);
          return builder;
        },
        first() {
          return Promise.resolve(rows[0]);
        },
      };
      return builder;
    },
    tenantJoin: (query: unknown) => query,
  };
}

beforeEach(() => {
  tenantDbMock.mockReset();
});

describe('isMspAdmin', () => {
  it('accepts the MSP Admin role', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb([{ user_id: 'u-admin', role_name: 'Admin', msp: true }]));
    expect(await isMspAdmin({} as never, TENANT, 'u-admin')).toBe(true);
  });

  it('rejects the client-portal Admin role of the same name', async () => {
    // The trap documented on the password-reset flow: the portal has its own
    // role named 'Admin', and a name-only check would hand portal admins the
    // management rights over MSP staff schedules.
    tenantDbMock.mockReturnValue(fakeTenantDb([{ user_id: 'u-portal', role_name: 'Admin', msp: false }]));
    expect(await isMspAdmin({} as never, TENANT, 'u-portal')).toBe(false);
  });

  it('rejects any other MSP role', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb([{ user_id: 'u-tech', role_name: 'Technician', msp: true }]));
    expect(await isMspAdmin({} as never, TENANT, 'u-tech')).toBe(false);
  });
});

describe('canManageSchedule', () => {
  it('lets the owner manage their own schedule without a role lookup', async () => {
    const allowed = await canManageSchedule({} as never, TENANT, { owner_user_id: 'u-1' }, {
      user_id: 'u-1',
      user_type: 'internal',
    });
    expect(allowed).toBe(true);
    expect(tenantDbMock).not.toHaveBeenCalled();
  });

  it('lets an MSP Admin manage someone else’s schedule', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb([{ user_id: 'u-admin', role_name: 'admin', msp: true }]));
    const allowed = await canManageSchedule({} as never, TENANT, { owner_user_id: 'u-1' }, {
      user_id: 'u-admin',
      user_type: 'internal',
    });
    expect(allowed).toBe(true);
  });

  it('refuses a non-owner who is not an MSP Admin', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb([{ user_id: 'u-tech', role_name: 'Technician', msp: true }]));
    const allowed = await canManageSchedule({} as never, TENANT, { owner_user_id: 'u-1' }, {
      user_id: 'u-tech',
      user_type: 'internal',
    });
    expect(allowed).toBe(false);
  });

  it('refuses a client-portal user outright, owner match or not', async () => {
    const allowed = await canManageSchedule({} as never, TENANT, { owner_user_id: 'u-1' }, {
      user_id: 'u-1',
      user_type: 'client',
    });
    expect(allowed).toBe(false);
  });
});
