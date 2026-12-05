import { beforeEach, describe, expect, it, vi } from 'vitest';

const { hasPermissionMock, findUserByIdForApiMock } = vi.hoisted(() => ({
  hasPermissionMock: vi.fn(async () => true),
  findUserByIdForApiMock: vi.fn(async () => null),
}));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (_tenant: string, callback: () => unknown) => callback(),
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: findUserByIdForApiMock,
}));
vi.mock('../../../lib/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

import { hasApiContextPermission } from '../../../lib/api/middleware/apiContextPermission';

describe('hasApiContextPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Regression: ClientService.create/update now project their response through this check. A caller
  // whose loaded user object lacks an id (as service-level callers may pass) must be denied without
  // issuing the roles query, which previously threw on an undefined `user_roles.user_id` binding
  // after the client write had already committed.
  it('denies a user object without an id without querying roles', async () => {
    await expect(
      hasApiContextPermission({ tenant: 'tenant', user: {} }, 'billing', 'read'),
    ).resolves.toBe(false);
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });

  it('denies an empty-string user id without querying roles', async () => {
    await expect(
      hasApiContextPermission({ tenant: 'tenant', user: { user_id: '' } }, 'billing', 'read'),
    ).resolves.toBe(false);
    expect(hasPermissionMock).not.toHaveBeenCalled();
  });

  it('evaluates roles for a user that has an id', async () => {
    await expect(
      hasApiContextPermission(
        { tenant: 'tenant', user: { user_id: 'user-1', user_type: 'internal' } },
        'billing',
        'read',
      ),
    ).resolves.toBe(true);
    expect(hasPermissionMock).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-1' }),
      'billing',
      'read',
      undefined,
    );
  });
});
