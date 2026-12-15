import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getCurrentUser: vi.fn(), active: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock('../../lib/platformNotifications/platformNotificationService', () => ({
  PlatformNotificationService: class { getActiveNotificationsForUser = mocks.active; },
}));

beforeEach(() => { vi.resetModules(); vi.unstubAllEnvs(); mocks.getCurrentUser.mockReset(); mocks.active.mockReset(); });

it('does not look the user up when no platform notification service is configured', async () => {
  vi.stubEnv('MASTER_BILLING_TENANT_ID', '');
  const { getActivePlatformNotifications } = await import('../../lib/platformNotifications/actions');
  await expect(getActivePlatformNotifications()).resolves.toEqual([]);
  expect(mocks.getCurrentUser).not.toHaveBeenCalled();
});

it('still authenticates the caller before reading recipient notices when configured', async () => {
  vi.stubEnv('MASTER_BILLING_TENANT_ID', 'master');
  mocks.getCurrentUser.mockResolvedValue({ tenant: 't1', user_id: 'u1', user_type: 'internal', roles: [{ role_name: 'Admin' }] });
  mocks.active.mockResolvedValue([{ notification_id: 'n1' }]);
  const { getActivePlatformNotifications } = await import('../../lib/platformNotifications/actions');
  await expect(getActivePlatformNotifications()).resolves.toEqual([{ notification_id: 'n1' }]);
  expect(mocks.active).toHaveBeenCalledWith('t1', 'u1', ['Admin'], 'internal');

  mocks.getCurrentUser.mockResolvedValue(null);
  await expect(getActivePlatformNotifications()).resolves.toEqual([]);
});
