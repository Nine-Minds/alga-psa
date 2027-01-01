import { TIER_FEATURES } from '@alga-psa/types';

// Single source of truth for the MSP settings tabs. Each tab is now its own route
// segment under /msp/settings/<id> (so a route only pulls its own feature graph);
// this registry carries the cross-cutting metadata the per-segment shell needs —
// gating (tier feature / EE-only), the i18n label key, and the browser-tab title.
//
// LEVERAGE: pattern settings-tabs-twice — the sidebar (settingsNavigationSections in
// menuConfig.ts) still lists these ids/labels separately and can drift. Fold its
// section grouping into this registry next so both derive from one gated list.

export interface SettingsTabMeta {
  id: string;
  // i18n key under the 'msp/settings' namespace, e.g. 'tabs.integrations'.
  labelKey: string;
  // The heading of the page and the sentence under it, in the same namespace. The menu, the
  // breadcrumb and the browser tab keep `labelKey`; without `headingKey` the page uses it too.
  headingKey?: string;
  descriptionKey?: string;
  // Browser-tab title (used by each segment's metadata).
  title: string;
  // Tier feature required to use the tab; when unmet the shell shows an upgrade notice.
  requiredFeature?: TIER_FEATURES;
  // Governance tabs that only exist on Enterprise builds.
  eeOnly?: boolean;
  // The tab body recognizes EE_REQUIRED and renders its own upgrade notice, so it
  // must remain mounted in Community Edition instead of being redirected away.
  handlesEditionGateResponse?: boolean;
  // True once the tab has its own /msp/settings/<id> route segment (heavy static tabs
  // pulled out of the monolithic SettingsPage). Drives the ?tab= compat redirect.
  hasOwnRoute?: boolean;
}

export const SETTINGS_TABS: readonly SettingsTabMeta[] = [
  {
    id: 'general',
    labelKey: 'tabs.general',
    headingKey: 'general.title',
    descriptionKey: 'general.description',
    title: 'General',
  },
  {
    id: 'experimental-features',
    labelKey: 'tabs.experimentalFeatures',
    headingKey: 'experimentalFeatures.title',
    descriptionKey: 'experimentalFeatures.description',
    title: 'Experimental features',
  },
  {
    id: 'appearance',
    labelKey: 'tabs.appearance',
    headingKey: 'headings.appearance',
    title: 'Appearance',
    eeOnly: true,
    hasOwnRoute: true,
  },
  {
    id: 'client-portal',
    labelKey: 'tabs.clientPortal',
    headingKey: 'headings.clientPortal',
    title: 'Client portal',
    hasOwnRoute: true,
  },
  { id: 'users', labelKey: 'tabs.users', headingKey: 'users.title', title: 'Users', hasOwnRoute: true },
  { id: 'teams', labelKey: 'tabs.teams', headingKey: 'teams.title', descriptionKey: 'teams.description', title: 'Teams' },
  { id: 'language', labelKey: 'tabs.language', headingKey: 'headings.language', title: 'Language', hasOwnRoute: true },
  {
    id: 'ticketing',
    labelKey: 'tabs.ticketing',
    headingKey: 'ticketing.title',
    descriptionKey: 'ticketing.description',
    title: 'Ticketing',
  },
  {
    id: 'tags',
    labelKey: 'tabs.tags',
    headingKey: 'headings.tags',
    descriptionKey: 'tagDisplay.description',
    title: 'Tags',
    hasOwnRoute: true,
  },
  {
    id: 'projects',
    labelKey: 'tabs.projects',
    headingKey: 'headings.projects',
    descriptionKey: 'headingDescriptions.projects',
    title: 'Projects',
    hasOwnRoute: true,
  },
  {
    id: 'assets',
    labelKey: 'settings.assetTypes.tab',
    headingKey: 'headings.assets',
    descriptionKey: 'headingDescriptions.assets',
    title: 'Assets',
    hasOwnRoute: true,
  },
  {
    id: 'interactions',
    labelKey: 'tabs.interactions',
    headingKey: 'interactions.title',
    descriptionKey: 'interactions.description',
    title: 'Interactions',
    hasOwnRoute: true,
  },
  {
    id: 'opportunities',
    labelKey: 'tabs.opportunities',
    headingKey: 'headings.opportunities',
    descriptionKey: 'headingDescriptions.opportunities',
    title: 'Opportunities',
    hasOwnRoute: true,
  },
  { id: 'notifications', labelKey: 'tabs.notifications', headingKey: 'notifications.title', title: 'Notifications' },
  {
    id: 'time-entry',
    labelKey: 'tabs.timeEntry',
    headingKey: 'timeEntry.title',
    descriptionKey: 'timeEntry.description',
    title: 'Time entry',
    hasOwnRoute: true,
  },
  {
    id: 'billing',
    labelKey: 'tabs.billing',
    headingKey: 'billing.title',
    descriptionKey: 'billing.description',
    title: 'Billing',
    hasOwnRoute: true,
  },
  {
    id: 'secrets',
    labelKey: 'tabs.secrets',
    headingKey: 'secrets.list.title',
    descriptionKey: 'secrets.list.description',
    title: 'Secrets',
    hasOwnRoute: true,
  },
  {
    id: 'import-export',
    labelKey: 'tabs.importExport',
    headingKey: 'importExport.heading',
    title: 'Imports & exports',
    hasOwnRoute: true,
  },
  {
    id: 'email',
    labelKey: 'tabs.email',
    headingKey: 'email.title',
    descriptionKey: 'email.description',
    title: 'Email',
    hasOwnRoute: true,
  },
  // Email app setup is included on every tier; paid integrations are gated inside the page.
  // It renders its own frame, whose sentence follows the open tab.
  {
    id: 'integrations',
    labelKey: 'tabs.integrations',
    headingKey: 'integrations.heading',
    title: 'Integrations',
    hasOwnRoute: true,
  },
  { id: 'extensions', labelKey: 'tabs.extensions', title: 'Extensions', requiredFeature: TIER_FEATURES.EXTENSIONS },
  {
    id: 'mcp-server',
    labelKey: 'tabs.mcpServer',
    headingKey: 'mcpServer.title',
    descriptionKey: 'mcpServer.description',
    title: 'MCP server',
    eeOnly: true,
    handlesEditionGateResponse: true,
    hasOwnRoute: true,
  },
];

// Ids of tabs that now live at /msp/settings/<id>; the landing page redirects legacy
// ?tab=<id> links to them.
export const MIGRATED_SETTINGS_TAB_IDS: ReadonlySet<string> = new Set(
  SETTINGS_TABS.filter((tab) => tab.hasOwnRoute).map((tab) => tab.id),
);

const TABS_BY_ID = new Map(SETTINGS_TABS.map((tab) => [tab.id, tab]));

export function getSettingsTab(id: string): SettingsTabMeta | undefined {
  return TABS_BY_ID.get(id);
}

export function getSettingsTabTitle(id: string | undefined): string {
  return (id && TABS_BY_ID.get(id)?.title) || 'Settings';
}
