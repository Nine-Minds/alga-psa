import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { assertMspResourcePermission } from './rbac';

const roles = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/db/models/user', () => ({ default: { getUserRolesWithPermissions: roles } }));
vi.mock('@alga-psa/db', () => ({ runWithTenant: (_tenant: string, run: () => unknown) => run() }));

const user = { user_id: 'user', tenant: 'tenant', user_type: 'internal' } as IUser;
const transaction = {} as Knex.Transaction;
const assertUpdate = (principal: IUser) =>
  assertMspResourcePermission(principal, 'tenant', 'billing', 'update', 'Permission denied', transaction);

afterEach(() => {
  vi.unstubAllEnvs();
  roles.mockReset();
});

describe('T003 MSP resource authorization', () => {
  it('uses the transaction and requires the requested permission', async () => {
    vi.stubEnv('E2E_AUTH_BYPASS', 'false');
    roles.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { msp: true, permissions: [{ msp: true, resource: 'billing', action: 'update' }] },
    ]);
    await expect(assertUpdate(user)).rejects.toThrow('Permission denied');
    await expect(assertUpdate(user)).resolves.toBeUndefined();
    expect(roles).toHaveBeenCalledWith(transaction, user.user_id);
  });

  it('preserves principal and tenant isolation during test bypass', async () => {
    vi.stubEnv('E2E_AUTH_BYPASS', 'true');
    roles.mockResolvedValue([]);
    await expect(assertUpdate({ ...user, user_type: 'client' })).rejects.toThrow('Permission denied');
    await expect(assertUpdate({ ...user, tenant: 'different' })).rejects.toThrow('Permission denied');
    await expect(assertUpdate({ ...user, user_type: 'service' })).rejects.toThrow('Permission denied');
    await expect(assertUpdate(user)).resolves.toBeUndefined();
    expect(roles).toHaveBeenCalledTimes(1);
  });
});
