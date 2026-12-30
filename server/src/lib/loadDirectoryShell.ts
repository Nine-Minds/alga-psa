import 'server-only';

import { checkAccountManagementPermission } from '@alga-psa/auth/actions/permission-actions';
import { isExperimentalFeatureEnabled } from '@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions';
import { getCurrentUser, getThemePreferenceAction, getUserAvatarUrlAction, getUserPreferencesBatch } from '@alga-psa/user-composition/actions';
import {
  billingNavigationSections,
  collectRequiredPermissionKeys,
  isInternalAdmin,
  menuItems as legacyMenuItems,
  navigationSections as originalSections,
} from '@/config/menuConfig';
import { resolveCurrentUserGrants } from '@/lib/auth/currentUserGrants';
import { MSP_SUBMIT_PERMISSION_KEYS } from '@/lib/service-requests/mspSubmitPermissions';
import { KEYBOARD_SHORTCUTS_PREFERENCE_KEY, migrateShortcutPreferences } from '@alga-psa/ui/keyboard-shortcuts';
import { DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY, type DataTablePageSizes } from '@alga-psa/ui/components/DataTablePreferences';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { isEnterprise } from '@alga-psa/core/features';
import { getTelephonyCallLinkState } from '@alga-psa/integrations/actions/integrations/telephonyActions';
import { getLicenseStatus } from '@/lib/actions/licenseManagementActions';

import { getMyStopwatch } from '@alga-psa/scheduling/actions';
import { getQueueMetricsAction } from '@alga-psa/jobs/actions/job-actions';
import { getCoManagedPurchaseDiscoveryAction } from '@enterprise/lib/actions/coManagedPurchaseDiscoveryActions';
import { getActivePlatformNotifications } from '@enterprise/lib/platformNotifications/actions';
import { getIntegrationHealthAlerts } from '@alga-psa/integrations/actions';
import { INBOX_SEED_FIELDS, type InboxSeedNotification } from '@alga-psa/notifications/hooks/inboxSeed';
import { getNotificationsAction } from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';

const SIDEBAR_PERMISSION_KEYS = collectRequiredPermissionKeys(
  [...originalSections, { title: '', items: legacyMenuItems }, ...billingNavigationSections],
  ['workflow:admin', 'co_management:read', ...MSP_SUBMIT_PERMISSION_KEYS],
);

// LEVERAGE: pattern shell-seed-once — licenseStatus, userAvatar, callLinkState, themePreference, inbox and stopwatch are each a shell promise a client consumer reads once, falling back to its own fetch; a seeded-read hook/registry would replace the per-consumer ref+fallback
export function loadDirectoryShell(userId: string, tenant: string, selfHost: Promise<boolean>) {
  const preferences = getUserPreferencesBatch(userId, [
    KEYBOARD_SHORTCUTS_PREFERENCE_KEY,
    DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY,
  ]).catch((): Record<string, unknown> => ({}));

  const identity = getCurrentUser().then((user) => user && ({
      user_id: user.user_id,
      user_type: user.user_type,
      isAdmin: isInternalAdmin(user),
      tenant: user.tenant,
      contact_id: user.contact_id,
      email: user.email,
      first_name: user.first_name,
      last_name: user.last_name,
    })).catch(() => null);

  const licenseStatus = selfHost
    .then(async (isSelfHost) => (isSelfHost ? await getLicenseStatus() : null))
    .catch(() => null);

  return {
    inbox: {
      tenant,
      userId,
      // Only what the bell renders crosses to the browser, not the delivery bookkeeping or repeated ids.
      response: getNotificationsAction({ tenant, user_id: userId, limit: 20 })
        .then((response) => ({
          notifications: response.notifications.map((notification) =>
            Object.fromEntries(INBOX_SEED_FIELDS.map((field) => [field, notification[field]])) as InboxSeedNotification),
          unread_count: response.unread_count,
          unread_high: response.unread_high,
        }))
        .catch(() => ({ notifications: [] as InboxSeedNotification[], unread_count: 0, unread_high: 0 })),
    },
    stopwatch: getMyStopwatch().catch(() => null),
    jobMetrics: getQueueMetricsAction().catch(() => null),
    // Only what the banner renders crosses to the browser; the detail page reads the full notice itself.
    platformNotices: getActivePlatformNotifications()
      .then((notices) => notices.map(({ notification_id, banner_content, variant }) => ({ notification_id, banner_content, variant })))
      .catch(() => []),
    integrationHealth: getIntegrationHealthAlerts().catch(() => []),
    identity,
    // The header's avatar. The MSP layout only builds this shell for a licensed session, so it can start
    // now rather than behind the identity; the hook uses it only when it names the same user and tenant.
    userAvatar: getUserAvatarUrlAction(userId, tenant)
      .then((url) => ({ userId, tenant, url }))
      .catch(() => null),
    // Click-to-call state. Teams/telephony are Enterprise-only, so CE makes no read and no seed.
    callLinkState: isEnterprise ? getTelephonyCallLinkState().catch(() => null) : null,
    // The caller's saved theme: `undefined` when the read failed, so the client asks again.
    themePreference: getThemePreferenceAction().then((preference) => ({ preference })).catch(() => null),
    // First-purchase discovery for the sidebar (EE; the community stub answers false). `null` = ask again.
    coManagedPurchase: getCoManagedPurchaseDiscoveryAction().catch(() => null),
    canManageAccount: checkAccountManagementPermission().catch(() => false),
    permissions: {
      keys: SIDEBAR_PERMISSION_KEYS,
      granted: resolveCurrentUserGrants(SIDEBAR_PERMISSION_KEYS).catch(() => []),
    },
    // One status read serves the sidebar flag and seeds the license banner, which would otherwise
    // fetch the same status from the browser after hydration.
    licenseStatus,
    selfHostMode: licenseStatus.then((status) => !!status && !isActionPermissionError(status) && status.selfHostMode)
      .catch(() => false),
    aiAssistant: isExperimentalFeatureEnabled('aiAssistant').catch(() => false),
    shortcuts: preferences.then((values) => {
      const value = values[KEYBOARD_SHORTCUTS_PREFERENCE_KEY];
      return value == null ? null : migrateShortcutPreferences(value);
    }),
    tablePageSizes: preferences.then((values) => {
      const value: unknown = values[DATA_TABLE_PAGE_SIZES_PREFERENCE_KEY];
      return value && typeof value === 'object' && !Array.isArray(value) ? value as DataTablePageSizes : null;
    }),
  };
}

export type DirectoryShellSeed = ReturnType<typeof loadDirectoryShell>;
