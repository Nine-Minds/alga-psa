import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUser } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  assertMspBillingPermission,
  assertMspContractBillingPermission,
  mspBillingPermissionError,
} from '../contractAuthorization';

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn() }));

const tenant = 'tenant-1';
const principal = (user_type: string, userTenant = tenant) =>
  ({ user_id: 'caller', tenant: userTenant, user_type }) as IUser;

beforeEach(() => {
  vi.mocked(hasPermission).mockReset().mockResolvedValue(true);
  vi.stubEnv('E2E_AUTH_BYPASS', 'false');
});
afterEach(() => vi.unstubAllEnvs());

describe('MSP billing permission', () => {
  it.each(['false', 'true'])('rejects missing, client and mismatched principals with bypass=%s', async (bypass) => {
    vi.stubEnv('E2E_AUTH_BYPASS', bypass);
    for (const user of [null, principal('client'), principal('unknown'), principal('internal', 'other'), principal('service', 'other')]) {
      await expect(assertMspBillingPermission(user, tenant, 'billing', 'read', 'read rates'))
        .rejects.toThrow('Permission denied');
    }
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it.each(['internal', 'service'])('uses the requested permission for a tenant-matched %s', async (type) => {
    const user = principal(type);
    await expect(assertMspBillingPermission(user, tenant, 'billing_settings', 'update', 'edit templates'))
      .resolves.toBeUndefined();
    expect(hasPermission).toHaveBeenCalledWith(user, 'billing_settings', 'update', undefined);
    vi.mocked(hasPermission).mockResolvedValue(false);
    await expect(mspBillingPermissionError(user, tenant, 'billing_settings', 'update', 'Cannot edit templates'))
      .resolves.toMatchObject({ permissionError: 'Cannot edit templates' });
  });

  it('skips lookup for a matching MSP principal with bypass enabled', async () => {
    vi.stubEnv('E2E_AUTH_BYPASS', 'true');
    await expect(assertMspContractBillingPermission(principal('service'), tenant, 'read', 'read rates'))
      .resolves.toBeUndefined();
    expect(hasPermission).not.toHaveBeenCalled();
  });
});
