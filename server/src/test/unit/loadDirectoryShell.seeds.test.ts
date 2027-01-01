import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  notifications: vi.fn(), notices: vi.fn(), avatar: vi.fn(), license: vi.fn(), theme: vi.fn(), callLink: vi.fn(),
  grants: vi.fn(),
  enterprise: { value: true },
}));

vi.mock('server-only', () => ({}));
vi.mock('@alga-psa/auth/actions/permission-actions', () => ({ checkAccountManagementPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions', () => ({ isExperimentalFeatureEnabled: vi.fn(async () => false) }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn(async () => ({ user_id: 'u1', user_type: 'internal', tenant: 't1', email: 'a@b.c', roles: [{ role_name: 'Admin' }] })),
  getThemePreferenceAction: mocks.theme,
  getUserAvatarUrlAction: mocks.avatar,
  getUserPreferencesBatch: vi.fn(async () => ({})),
}));
vi.mock('@/lib/auth/currentUserGrants', () => ({
  resolveCurrentUserGrants: mocks.grants,
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ KEYBOARD_SHORTCUTS_PREFERENCE_KEY: 'k', migrateShortcutPreferences: (v: unknown) => v }));
vi.mock('@alga-psa/ui/components/DataTablePreferences', () => ({ DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY: 'd' }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ isActionPermissionError: (v: any) => !!v?.permissionError }));
vi.mock('@alga-psa/core/features', () => ({ get isEnterprise() { return mocks.enterprise.value; } }));
vi.mock('@alga-psa/integrations/actions/integrations/telephonyActions', () => ({ getTelephonyCallLinkState: mocks.callLink }));
vi.mock('@/lib/actions/licenseManagementActions', () => ({ getLicenseStatus: mocks.license }));
vi.mock('@alga-psa/scheduling/actions', () => ({ getMyStopwatch: vi.fn(async () => null) }));
vi.mock('@alga-psa/jobs/actions/job-actions', () => ({ getQueueMetricsAction: vi.fn(async () => null) }));
vi.mock('@enterprise/lib/actions/coManagedPurchaseDiscoveryActions', () => ({ getCoManagedPurchaseDiscoveryAction: vi.fn(async () => false) }));
vi.mock('@enterprise/lib/platformNotifications/actions', () => ({ getActivePlatformNotifications: mocks.notices }));
vi.mock('@alga-psa/integrations/actions', () => ({ getIntegrationHealthAlerts: vi.fn(async () => []) }));
vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({ getNotificationsAction: mocks.notifications }));

import { loadDirectoryShell } from '@/lib/loadDirectoryShell';
import { MSP_SUBMIT_PERMISSION_KEYS } from '@/lib/service-requests/mspSubmitPermissions';

beforeEach(() => {
  mocks.enterprise.value = true;
  mocks.notifications.mockReset().mockResolvedValue({
    notifications: [{
      internal_notification_id: 'n1', tenant: 't1', user_id: 'u1', template_name: 'x', language_code: 'en', title: 'T', message: 'M',
      type: 'info', priority: 'high', category: 'tickets', link: '/x', metadata: { ticketId: 1 }, is_read: false, read_at: null,
      deleted_at: null, delivery_status: 'delivered', delivery_attempts: 1, last_delivery_attempt: null, delivery_error: null,
      created_at: 'now', updated_at: 'now',
    }],
    total: 1, unread_count: 1, unread_high: 1, has_more: false,
  });
  mocks.notices.mockReset().mockResolvedValue([{ notification_id: 'p1', title: 'secret title', banner_content: '<b>x</b>', variant: 'info', detail_html: '<p>long</p>' }]);
  mocks.avatar.mockReset().mockResolvedValue('/avatar.png');
  mocks.license.mockReset().mockResolvedValue({ selfHostMode: true, state: 'trial' });
  mocks.theme.mockReset().mockResolvedValue('dark');
  mocks.callLink.mockReset().mockResolvedValue({ success: true });
  mocks.grants.mockReset().mockResolvedValue(['ticket:create', 'workflow:admin']);
});

it('sends the bell only what it renders, and the banner only what it renders', async () => {
  const shell = loadDirectoryShell('u1', 't1', Promise.resolve(true));
  const inbox = await shell.inbox.response;
  expect(Object.keys(inbox.notifications[0]).sort()).toEqual(
    ['category', 'created_at', 'internal_notification_id', 'is_read', 'link', 'message', 'metadata', 'priority', 'title', 'type'].sort(),
  );
  expect(inbox).toMatchObject({ unread_count: 1, unread_high: 1 });
  expect(await shell.platformNotices).toEqual([{ notification_id: 'p1', banner_content: '<b>x</b>', variant: 'info' }]);
});

it('includes the settings admin flag without sending the role list', async () => {
  const shell = loadDirectoryShell('u1', 't1', Promise.resolve(false));
  const identity = await shell.identity;
  expect(identity?.isAdmin).toBe(true);
  expect(identity).not.toHaveProperty('roles');
});

it('reads the license status once for both the sidebar flag and the banner seed', async () => {
  const shell = loadDirectoryShell('u1', 't1', Promise.resolve(true));
  await expect(shell.selfHostMode).resolves.toBe(true);
  await expect(shell.licenseStatus).resolves.toMatchObject({ state: 'trial' });
  expect(mocks.license).toHaveBeenCalledTimes(1);

  const hosted = loadDirectoryShell('u1', 't1', Promise.resolve(false));
  await expect(hosted.selfHostMode).resolves.toBe(false);
  await expect(hosted.licenseStatus).resolves.toBeNull();
  expect(mocks.license).toHaveBeenCalledTimes(1);
});

it('seeds avatar, theme and call-link state; failures become null so the browser asks again', async () => {
  const shell = loadDirectoryShell('u1', 't1', Promise.resolve(false));
  await expect(shell.userAvatar).resolves.toEqual({ userId: 'u1', tenant: 't1', url: '/avatar.png' });
  await expect(shell.themePreference).resolves.toEqual({ preference: 'dark' });
  await expect(shell.callLinkState).resolves.toEqual({ success: true });

  mocks.avatar.mockRejectedValue(new Error('x')); mocks.theme.mockRejectedValue(new Error('x')); mocks.callLink.mockRejectedValue(new Error('x'));
  const failed = loadDirectoryShell('u1', 't1', Promise.resolve(false));
  await expect(failed.userAvatar).resolves.toBeNull();
  await expect(failed.themePreference).resolves.toBeNull();
  await expect(failed.callLinkState).resolves.toBeNull();
});

it('makes no call-link read on Community', async () => {
  mocks.enterprise.value = false;
  const shell = loadDirectoryShell('u1', 't1', Promise.resolve(false));
  expect(shell.callLinkState).toBeNull();
  expect(mocks.callLink).not.toHaveBeenCalled();
});

it('includes MSP_SUBMIT_PERMISSION_KEYS in shell permissions so QuickCreateMenu reuses the seed', async () => {
  const shell = loadDirectoryShell('u1', 't1', Promise.resolve(false));
  for (const key of MSP_SUBMIT_PERMISSION_KEYS) {
    expect(shell.permissions.keys).toContain(key);
  }
  expect(mocks.grants).toHaveBeenCalledWith(expect.arrayContaining([...MSP_SUBMIT_PERMISSION_KEYS]));
  await expect(shell.permissions.granted).resolves.toEqual(['ticket:create', 'workflow:admin']);
  await expect(shell.coManagedPurchase).resolves.toBe(false);
});

it('streams the shell seed across non-onboarding MSP routes', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const layoutSource = readFileSync(join(process.cwd(), 'src/app/msp/layout.tsx'), 'utf8');

  expect(layoutSource).toContain("pathname !== '/msp/onboarding' && (pathname === '/msp' || pathname.startsWith('/msp/'))");
  expect(layoutSource).toContain("productCode !== 'algadesk' && productCode !== 'co_managed'");
});
