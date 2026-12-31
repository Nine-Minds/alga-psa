import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ canSearchTicketOrigins: vi.fn(), canSearchProjectLinks: vi.fn() }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => mocks);
vi.mock('@alga-psa/authorization/projectSearchAuthorization', () => mocks);
vi.mock('@alga-psa/db/models/user', () => ({ default: {
  getUserRolesWithPermissions: async () => [{ role_name: 'Technician', msp: true, client: true,
    permissions: [{ resource: 'ticket', action: 'read', msp: true, client: true }] }],
} }));
vi.mock('@alga-psa/shared/lib/commentAudience', async (original) => ({
  ...await original<typeof import('@alga-psa/shared/lib/commentAudience')>(),
  admitCommentAudienceReader: async () => undefined,
}));

import { resolveSearchAclPrincipal } from '@alga-psa/search/acl';

beforeEach(() => { mocks.canSearchTicketOrigins.mockReset(); mocks.canSearchProjectLinks.mockReset(); });

it.each(['internal', 'client'] as const)('resolves source-field access for %s search principals', async user_type => {
  const user = { user_id: 'reader', user_type, tenant: 'tenant-1' };
  for (const allowed of [false, true]) {
    mocks.canSearchTicketOrigins.mockResolvedValue(allowed);
    mocks.canSearchProjectLinks.mockResolvedValue(!allowed);
    const principal = await resolveSearchAclPrincipal({} as any, user, { mode: 'all' });
    expect(principal.permissions).toContain('ticket:read');
    expect(principal.canSearchTicketOrigins).toBe(allowed);
    expect(principal.canSearchProjectLinks).toBe(!allowed);
    expect(mocks.canSearchTicketOrigins).toHaveBeenLastCalledWith({}, 'tenant-1', user, expect.anything());
  }
});

it('does not permit indexed origin search when field-policy resolution fails', async () => {
  mocks.canSearchTicketOrigins.mockRejectedValue(new Error('policy unavailable'));
  await expect(resolveSearchAclPrincipal({} as any,
    { user_id: 'reader', user_type: 'internal', tenant: 'tenant-1' }, { mode: 'all' })).rejects.toThrow('policy unavailable');
});
