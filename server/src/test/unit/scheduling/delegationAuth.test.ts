import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth/rbac')>();
  return {
    ...actual,
    hasPermission: vi.fn(),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    User: {
      ...(actual as any).User,
      getReportsToSubordinateIds: vi.fn(async () => []),
    },
  };
});

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => []),
}));

import { hasPermission } from '@alga-psa/auth/rbac';
import { assertCanActOnBehalf } from '@alga-psa/scheduling/actions/timeEntryDelegationAuth';

describe('assertCanActOnBehalf', () => {
  beforeEach(() => {
    vi.mocked(hasPermission).mockReset();
  });

  it('allows self access', async () => {
    const actor = {
      tenant: 'tenant-1',
      user_id: 'actor-1',
      user_type: 'internal',
      username: 'actor',
      email: 'actor@example.com',
      is_inactive: false,
    };

    const db = vi.fn(() => {
      throw new Error('db should not be called for self access');
    }) as any;

    await expect(assertCanActOnBehalf(actor as any, actor.tenant, actor.user_id, db)).resolves.toBe('self');
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('allows tenant-wide access for approve + read_all', async () => {
    const actor = {
      tenant: 'tenant-1',
      user_id: 'admin-1',
      user_type: 'internal',
      username: 'admin',
      email: 'admin@example.com',
      is_inactive: false,
    };

    vi.mocked(hasPermission).mockImplementation(async (_user, resource, action) => {
      if (resource !== 'time_sheet') return false;
      return action === 'approve' || action === 'read_all';
    });

    const db = vi.fn(() => {
      throw new Error('db should not be called for tenant-wide access');
    }) as any;

    await expect(assertCanActOnBehalf(actor as any, actor.tenant, 'subject-1', db)).resolves.toBe('tenant-wide');
  });

  it('allows manager-of-subject access for approve + managed team membership', async () => {
    const actor = {
      tenant: 'tenant-1',
      user_id: 'manager-1',
      user_type: 'internal',
      username: 'manager',
      email: 'manager@example.com',
      is_inactive: false,
    };

    vi.mocked(hasPermission).mockImplementation(async (_user, resource, action) => {
      if (resource !== 'time_sheet') return false;
      return action === 'approve';
    });

    // resolveManagedSubjectUserIds(): db('teams').join().where().select() -> [{ user_id }]
    const qb: any = {
      join: () => qb,
      where: () => qb,
      // knex's .modify(fn) runs fn(builder) then returns the builder; the facade
      // uses it to attach the tenant-scoped team_members join.
      modify: (fn: (q: any) => void) => {
        fn(qb);
        return qb;
      },
      select: async () => [{ user_id: 'subject-1' }],
      first: async () => ({ team_id: 'team-1' }),
    };
    const db = vi.fn(() => qb) as any;

    await expect(assertCanActOnBehalf(actor as any, actor.tenant, 'subject-1', db)).resolves.toBe('manager');
  });

  it('rejects manager access for users outside managed teams', async () => {
    const actor = {
      tenant: 'tenant-1',
      user_id: 'manager-1',
      user_type: 'internal',
      username: 'manager',
      email: 'manager@example.com',
      is_inactive: false,
    };

    vi.mocked(hasPermission).mockImplementation(async (_user, resource, action) => {
      if (resource !== 'time_sheet') return false;
      return action === 'approve';
    });

    // No managed team membership: select() returns no subordinate users.
    const qb: any = {
      join: () => qb,
      where: () => qb,
      // knex's .modify(fn) runs fn(builder) then returns the builder; the facade
      // uses it to attach the tenant-scoped team_members join.
      modify: (fn: (q: any) => void) => {
        fn(qb);
        return qb;
      },
      select: async () => [],
      first: async () => null,
    };
    const db = vi.fn(() => qb) as any;

    await expect(assertCanActOnBehalf(actor as any, actor.tenant, 'outside-subject', db)).rejects.toThrow(
      /Permission denied/i
    );
  });

  it('rejects non-delegates trying to access another user', async () => {
    const actor = {
      tenant: 'tenant-1',
      user_id: 'user-1',
      user_type: 'internal',
      username: 'user',
      email: 'user@example.com',
      is_inactive: false,
    };

    vi.mocked(hasPermission).mockResolvedValue(false);

    const db = vi.fn(() => {
      throw new Error('db should not be called when approve is missing');
    }) as any;

    await expect(assertCanActOnBehalf(actor as any, actor.tenant, 'other-user', db)).rejects.toThrow(
      /Permission denied/i
    );
  });
});
