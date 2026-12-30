import { getVisibleUserProfileTabs } from '@alga-psa/integrations/lib/calendarAvailability';
import { surfaceAllowsProfileSection } from '@shared/services/productSurfaceKinds';

export const DASHBOARD_ONBOARDING_PROFILE_SECTION = 'dashboard-onboarding';
/** The upload/delete control for the user's own profile picture on the Profile tab. */
export const AVATAR_UPLOAD_PROFILE_SECTION = 'avatar-upload';
/** Read-only Equipment tab showing open checkouts held by the signed-in MSP user (F060). */
export const EQUIPMENT_PROFILE_TAB = 'equipment';
export const MCP_CONNECTIONS_PROFILE_TAB = 'mcp-connections';

interface ProfileTabEligibilityInput {
  /** Principal kind of the signed-in user; absent for an ordinary MSP user. */
  surfaceKind?: string | null;
  isCalendarTabAvailable: boolean;
  isMcpTabAvailable?: boolean;
  /** False in AlgaDesk, where the assets/equipment module is absent. Defaults to true. */
  isEquipmentTabAvailable?: boolean;
}

/** The profile tabs this principal may use, in display order. The first is the fallback. */
export function getEligibleProfileTabIds({
  surfaceKind,
  isCalendarTabAvailable,
  isMcpTabAvailable = false,
  isEquipmentTabAvailable = true,
}: ProfileTabEligibilityInput): string[] {
  const tabs = getVisibleUserProfileTabs(isCalendarTabAvailable);
  if (isMcpTabAvailable) tabs.splice(tabs.indexOf('api-keys') + 1, 0, MCP_CONNECTIONS_PROFILE_TAB);
  if (isEquipmentTabAvailable) tabs.push(EQUIPMENT_PROFILE_TAB);
  return surfaceKind ? tabs.filter((tab) => surfaceAllowsProfileSection(surfaceKind, tab)) : tabs;
}

/**
 * The one decision behind both the rendered tabs and the `?tab=` selection: a requested tab the principal
 * may not use, or one that does not exist, resolves to Profile.
 */
export function resolveEligibleProfileTab(
  requestedTab: string | null | undefined,
  input: ProfileTabEligibilityInput,
): string {
  const eligible = getEligibleProfileTabIds(input);
  // Same normalisation as resolveUserProfileTab: links written with the human label still land on their tab.
  const normalized = requestedTab?.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (normalized && eligible.includes(normalized)) return normalized;
  return eligible[0] ?? 'profile';
}

/** Whether the principal sees the dashboard onboarding preference on the profile page. */
export function isOnboardingPreferenceEligible(surfaceKind?: string | null): boolean {
  return !surfaceKind || surfaceAllowsProfileSection(surfaceKind, DASHBOARD_ONBOARDING_PROFILE_SECTION);
}

/**
 * Whether the principal sees the profile-picture upload control. A kind that omits it keeps a read-only avatar:
 * a picture it uploads is a document its own document-read rules would refuse to serve back, so it could not see it.
 */
export function isAvatarUploadEligible(surfaceKind?: string | null): boolean {
  return !surfaceKind || surfaceAllowsProfileSection(surfaceKind, AVATAR_UPLOAD_PROFILE_SECTION);
}
