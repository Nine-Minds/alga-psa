import { describe, expect, it, vi } from 'vitest';
import { GroupMembershipResolver } from '@ee/lib/integrations/entra/settingsService';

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
});
