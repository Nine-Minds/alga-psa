/** @vitest-environment node */
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  getTenantSecret: vi.fn(),
  getAppSecret: vi.fn(),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    unscoped: () => ({ where: () => ({ distinct: () => ({ limit: mocks.list }) }) }),
  }),
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => mocks }));
import {
  getLegacyStripeKeyring, invalidateLegacyStripeKeyring, refreshLegacyStripeKeyring,
} from '../../../../../ee/server/src/lib/payments/legacyStripeKeyring';

it('T013 refreshes a bounded snapshot single-flight and invalidates old keys before loading new ones', async () => {
  mocks.list.mockResolvedValue([{ tenant: 'fixture' }]);
  mocks.getTenantSecret.mockResolvedValueOnce('old-fixture').mockResolvedValueOnce('new-fixture');
  const first = refreshLegacyStripeKeyring();
  expect(refreshLegacyStripeKeyring()).toBe(first);
  await first;
  expect(mocks.list).toHaveBeenCalledTimes(1);
  expect(mocks.getTenantSecret).toHaveBeenCalledTimes(1);
  expect(getLegacyStripeKeyring()?.keys).toEqual([{ tenantId: 'fixture', source: 'tenant', secret: 'old-fixture' }]);
  const version = getLegacyStripeKeyring()!.version;

  invalidateLegacyStripeKeyring();
  expect(getLegacyStripeKeyring()).toBeUndefined();
  await refreshLegacyStripeKeyring();
  expect(getLegacyStripeKeyring()?.version).toBeGreaterThan(version);
  expect(getLegacyStripeKeyring()?.keys).toEqual([{ tenantId: 'fixture', source: 'tenant', secret: 'new-fixture' }]);

  invalidateLegacyStripeKeyring();
  mocks.getTenantSecret.mockClear();
  mocks.list.mockResolvedValue(Array.from({ length: 129 }, (_, tenant) => ({ tenant })));
  await refreshLegacyStripeKeyring();
  expect(getLegacyStripeKeyring()).toBeUndefined();
  expect(mocks.getTenantSecret).not.toHaveBeenCalled();
});
