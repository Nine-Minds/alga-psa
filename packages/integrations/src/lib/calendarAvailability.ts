import { isEnterprise } from '@alga-psa/core';

export const CALENDAR_SETTINGS_CATEGORY = 'calendar';
export const IT_DOCUMENTATION_SETTINGS_CATEGORY = 'it-documentation';
export const SALES_QUOTING_SETTINGS_CATEGORY = 'sales-quoting';
export const MARKETPLACE_SETTINGS_CATEGORY = 'marketplace';
export const CALENDAR_PROFILE_TAB = 'calendar';

const BASE_INTEGRATION_CATEGORY_IDS = [
  'accounting',
  'rmm',
  'communication',
  'providers',
  'identity',
  'payments',
] as const;

const BASE_PROFILE_TABS = ['profile', 'security', 'single-sign-on', 'api-keys', 'notifications', 'keyboard-shortcuts'] as const;

export function isCalendarEnterpriseEdition(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env === process.env) {
    return isEnterprise;
  }

  const edition = (env.EDITION ?? '').toLowerCase();
  const publicEdition = (env.NEXT_PUBLIC_EDITION ?? '').toLowerCase();

  return edition === 'ee' || edition === 'enterprise' || publicEdition === 'enterprise';
}

export function getVisibleIntegrationCategoryIds(
  isEnterpriseEdition = isCalendarEnterpriseEdition(),
  includeMarketplace = false
): string[] {
  return isEnterpriseEdition
    ? [
        ...BASE_INTEGRATION_CATEGORY_IDS.slice(0, 2),
        // EE-only: the category itself is rendered only when the Hudu gate
        // (EE edition) is enabled.
        IT_DOCUMENTATION_SETTINGS_CATEGORY,
        BASE_INTEGRATION_CATEGORY_IDS[2],
        CALENDAR_SETTINGS_CATEGORY,
        SALES_QUOTING_SETTINGS_CATEGORY,
        ...BASE_INTEGRATION_CATEGORY_IDS.slice(3),
        ...(includeMarketplace ? [MARKETPLACE_SETTINGS_CATEGORY] : []),
      ]
    : [...BASE_INTEGRATION_CATEGORY_IDS];
}

export function resolveIntegrationSettingsCategory(
  requestedCategory: string | null | undefined,
  isEnterpriseEdition = isCalendarEnterpriseEdition(),
  includeMarketplace = false
): string {
  const visibleCategoryIds = getVisibleIntegrationCategoryIds(
    isEnterpriseEdition,
    includeMarketplace
  );

  if (requestedCategory && visibleCategoryIds.includes(requestedCategory)) {
    return requestedCategory;
  }

  return visibleCategoryIds[0] ?? 'accounting';
}

export function getVisibleUserProfileTabs(isEnterpriseEdition = isCalendarEnterpriseEdition()): string[] {
  return isEnterpriseEdition ? [...BASE_PROFILE_TABS, CALENDAR_PROFILE_TAB] : [...BASE_PROFILE_TABS];
}

export function resolveUserProfileTab(
  requestedTab: string | null | undefined,
  isEnterpriseEdition = isCalendarEnterpriseEdition()
): string {
  const visibleTabs = getVisibleUserProfileTabs(isEnterpriseEdition);
  // Links written with the human label ("Single Sign-On", "API Keys") used to
  // fall through to the first tab, dropping the visitor on Profile with no clue
  // the deep link missed.
  const normalizedTab = requestedTab?.trim().toLowerCase().replace(/[\s_]+/g, '-');

  if (normalizedTab && visibleTabs.includes(normalizedTab)) {
    return normalizedTab;
  }

  return visibleTabs[0] ?? 'profile';
}
