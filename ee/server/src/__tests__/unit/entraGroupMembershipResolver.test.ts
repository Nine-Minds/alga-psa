import { describe, expect, it, vi } from 'vitest';
import {
  GroupMembershipResolver,
  resolveEntraUserFilterPolicy,
} from '@ee/lib/integrations/entra/settingsService';

vi.mock('@/lib/db', () => ({
  createTenantKnex: vi.fn(async () => ({
    knex: () => ({
      where: () => ({
        first: async () => undefined,
      }),
    }),
  })),
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => ({
      where: () => ({
        first: async () => undefined,
      }),
    }),
  }),
}));

describe('GroupMembershipResolver', () => {
  it('preserves direct and transitive results, caches by mode, and represents no group as null at the caller', async () => {
    const listSecurityGroupMemberIds = vi.fn(async ({ membershipMode }: { membershipMode: 'direct' | 'transitive' }) => membershipMode === 'direct' ? new Set(['direct-user']) : new Set(['direct-user', 'nested-user']));
    const resolver = new GroupMembershipResolver({ tenant: 'tenant', entraTenantId: 'entra-tenant', adapter: { listSecurityGroupMemberIds } as any });
    expect(await resolver.isMember('group', 'nested-user', 'direct')).toBe(false);
    expect(await resolver.isMember('group', 'nested-user', 'transitive')).toBe(true);
    expect(await resolver.isMember('group', 'direct-user', 'direct')).toBe(true);
    expect(listSecurityGroupMemberIds).toHaveBeenCalledTimes(2);
    const membershipFor = (groupId: string | null, userId: string) => groupId ? resolver.isMember(groupId, userId) : null;
    expect(await membershipFor(null, 'direct-user')).toBeNull();
  });

  it('F032: normalizes Entra IDs and keeps sibling entitlement groups isolated with zero cache bleed', async () => {
    const listSecurityGroupMemberIds = vi.fn(async ({ groupId }: { groupId: string }) => {
      const normalized = groupId.trim().toLowerCase();
      if (normalized === 'group-alpha') {
        return new Set(['USER-ALPHA-1']);
      }
      if (normalized === 'group-beta') {
        return new Set(['user-beta-2']);
      }
      return new Set<string>();
    });
    const resolver = new GroupMembershipResolver({
      tenant: 'tenant',
      entraTenantId: 'entra-tenant',
      adapter: { listSecurityGroupMemberIds } as any,
    });

    expect(await resolver.isMember('GROUP-ALPHA', 'user-alpha-1', 'transitive')).toBe(true);
    expect(await resolver.isMember('  group-alpha  ', 'USER-ALPHA-1', 'transitive')).toBe(true);
    expect(await resolver.isMember('group-alpha', 'user-beta-2', 'transitive')).toBe(false);
    expect(await resolver.isMember('GROUP-BETA', 'USER-BETA-2', 'transitive')).toBe(true);
    expect(await resolver.isMember('group-beta', 'user-alpha-1', 'transitive')).toBe(false);
    // Only 2 adapter calls despite mixed-case/whitespace repeated lookups across both sibling groups.
    expect(listSecurityGroupMemberIds).toHaveBeenCalledTimes(2);
  });

  it('S9: failed group read through members() or resolveEntraUserFilterPolicy rejects cleanly with zero unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const boom = new Error('Graph group read 503');
      const listSecurityGroupMemberIds = vi.fn(async () => {
        throw boom;
      });
      const resolver = new GroupMembershipResolver({
        tenant: 'tenant',
        entraTenantId: 'entra-tenant',
        adapter: { listSecurityGroupMemberIds } as any,
      });

      await expect(resolver.members('group-failing', 'transitive')).rejects.toThrow('Graph group read 503');

      await expect(
        resolveEntraUserFilterPolicy({
          tenant: 'tenant',
          managedTenantId: 'managed-1',
          entraTenantId: 'entra-tenant',
          adapter: { listSecurityGroupMemberIds } as any,
          sharedMailboxIds: null,
          configOverride: {
            version: 1,
            exclusionPatterns: [],
            memberUsersOnly: false,
            licensedUsersOnly: false,
            importSharedMailboxes: true,
            includeGroupIds: ['group-filter-failing'],
            excludeGroupIds: [],
            deactivateExcludedContacts: false,
          },
        })
      ).rejects.toThrow('Graph group read 503');

      // Give Node a full macrotask turn to surface any unawaited derived promise rejections.
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
