/* global process */

/**
 * Central configuration for internationalization (i18n) support
 * This config drives all language-related functionality in the application
 *
 * Moved from @alga-psa/ui to break circular dependency:
 * ui -> analytics -> tenancy -> ui
 */

export const LOCALE_CONFIG = {
  /**
   * The default locale to use when no preference is set
   */
  defaultLocale: 'en',

  /**
   * Array of supported locales
   * Add new languages here to enable them throughout the application
   *
   * Language only, deliberately. A region tag used to ride along here purely to
   * buy DD/MM dates ('en-AU'), which coupled two unrelated decisions: it had no
   * translation files of its own, and the next such entry ('en-GB') would have
   * promised British spelling we do not ship. Date shape is now a function of
   * the tenant's country — see countryDateFormat — so a locale names a language
   * and nothing else.
   */
  supportedLocales: ['en', 'fr', 'es', 'de', 'nl', 'it', 'pl', 'pt', 'sv', 'af', 'xx', 'yy'] as const,

  /**
   * Human-readable names for each locale
   * Used in language switcher UI components
   */
  localeNames: {
    en: 'English',
    fr: 'Français',
    es: 'Español',
    de: 'Deutsch',
    nl: 'Nederlands',
    it: 'Italiano',
    pl: 'Polski',
    pt: 'Português (Brasil)',
    sv: 'Svenska',
    af: 'Afrikaans',
    xx: 'Pseudo (xx)',
    yy: 'Pseudo (yy)',
  } as const,

  /**
   * Locales that require right-to-left text direction
   * Add locale codes here for RTL languages (e.g., 'ar', 'he')
   */
  rtlLocales: [] as string[],

  /**
   * Cookie configuration for storing user locale preference
   */
  cookie: {
    name: 'locale',
    maxAge: 60 * 60 * 24 * 365, // 1 year
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
  },
} as const;

/**
 * Type for supported locales derived from config
 */
export type SupportedLocale = typeof LOCALE_CONFIG.supportedLocales[number];

/**
 * Type guard to check if a string is a supported locale
 */
export function isSupportedLocale(locale: string): locale is SupportedLocale {
  return LOCALE_CONFIG.supportedLocales.includes(locale as SupportedLocale);
}

/**
 * Coerce a stored or supplied locale to one we actually ship, or null.
 *
 * Region-tagged values reach us from several directions — `pt_BR` written into
 * `clients.properties.defaultLocale`, `en-US` from an Accept-Language header,
 * `FR` from an import. The packs are language-only, so a bare `isSupportedLocale`
 * check rejected all of them and the setting silently did nothing. Anything that
 * still does not name a shipped language returns null so callers can fall
 * through deliberately rather than guess.
 *
 * Every region tag now collapses to its language, `en-AU` included: the region
 * used to survive here only so dates would read DD/MM, and that answer comes
 * from the tenant's country instead. This is also what normalises the saved
 * 'en-AU' preferences on read, so no stored value needs migrating.
 */
export function normalizeLocale(value: unknown): SupportedLocale | null {
  if (typeof value !== 'string') return null;

  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;

  if (isSupportedLocale(trimmed)) return trimmed;

  // 'en-AU' / 'pt_BR' / 'zh-Hans-CN' -> leading language subtag
  const languagePart = trimmed.split(/[-_]/)[0];
  return isSupportedLocale(languagePart) ? languagePart : null;
}

/**
 * Get the best matching locale from a list of preferred locales.
 *
 * Only Accept-Language resolution calls this, and a browser header is a guess
 * about the visitor rather than a language they chose, so it may only land on a
 * locale we actually offer: the same filter that hides non-production locales
 * from the pickers applies here. Otherwise a production visitor sending
 * `Accept-Language: sv-SE` with no stored preference was auto-assigned the very
 * pack we withhold from the picker pending native review. Explicit selections
 * still reach those locales — the cookie, user, client and tenant preferences
 * resolve through normalizeLocale, not through here.
 */
export function getBestMatchingLocale(
  preferredLocales: readonly string[],
): SupportedLocale {
  for (const locale of preferredLocales) {
    const normalized = normalizeLocale(locale);
    if (normalized && filterPseudoLocales([normalized]).length > 0) {
      return normalized;
    }
  }

  return LOCALE_CONFIG.defaultLocale as SupportedLocale;
}

/**
 * Configuration for i18next
 */
export const I18N_CONFIG = {
  debug: process.env.NODE_ENV === 'development',
  fallbackLng: LOCALE_CONFIG.defaultLocale,
  supportedLngs: [...LOCALE_CONFIG.supportedLocales],
  defaultNS: 'common',
  ns: ['common'],
  interpolation: {
    escapeValue: false, // React already escapes values
  },
  load: 'languageOnly' as const, // Region tags in incoming headers reuse the language pack
  cleanCode: true,
  nonExplicitSupportedLngs: true,
};

/**
 * Pseudo-locale codes used for QA / local testing only. Translation files
 * remain on disk so developers can force these via cookie/URL, but they are
 * never offered in user-facing language pickers.
 */
export const PSEUDO_LOCALES: ReadonlyArray<SupportedLocale> = ['xx', 'yy'];

/**
 * Real locales whose packs are complete enough to preview but are pending
 * sign-off (e.g. native-speaker review). They behave like pseudo-locales for
 * gating purposes — selectable in development builds so the surface can be
 * QA'd, hidden from production language pickers — but they are genuine
 * translations, not QA fills. Promote to a production locale by removing the
 * code from this list once review passes.
 *
 * Empty today: 'sv' was previewed here and promoted after its glossary pass.
 * Keep server/src/middleware/i18nConfig.ts in sync.
 */
export const PREVIEW_LOCALES: ReadonlyArray<SupportedLocale> = [];

/**
 * Locales whose translation packs are still in progress and should never be
 * offered in any picker, dev or prod. Translations remain on disk so existing
 * users who already selected them keep working, and so we can continue
 * iterating on them, but they won't appear as new selections.
 *
 * Empty today: 'af' was withheld here and promoted once its packs were complete.
 * Keep server/src/middleware/i18nConfig.ts in sync.
 */
export const INCOMPLETE_LOCALES: ReadonlyArray<SupportedLocale> = [];

/**
 * Filter non-production locales from a list. Use this for any user-facing
 * language picker. Pseudo-locales and preview locales stay selectable in
 * development builds (so translated/QA surfaces can be exercised) but are
 * hidden in production; incomplete locales are hidden in every mode.
 */
export function filterPseudoLocales(
  locales: readonly SupportedLocale[],
): SupportedLocale[] {
  const includeDevOnly = process.env.NODE_ENV === 'development';
  return locales
    .filter((l) => includeDevOnly || !(PSEUDO_LOCALES as readonly string[]).includes(l))
    .filter((l) => includeDevOnly || !(PREVIEW_LOCALES as readonly string[]).includes(l))
    .filter((l) => !(INCOMPLETE_LOCALES as readonly string[]).includes(l));
}

/**
 * Route prefixes mapped to their required namespaces
 */
export const ROUTE_NAMESPACES = {
  // Auth routes serve both portals off one path — which one is decided by a
  // `portal` query param — so they preload both portals' auth copy.
  '/auth': ['common', 'msp/auth', 'client-portal'],
  '/auth/team': ['common', 'msp/auth', 'msp/onboarding'],
  '/teams/auth/popup-complete': ['common', 'msp/integrations'],
  '/teams/tab': ['common', 'msp/integrations'],
  '/client-portal': ['common', 'client-portal'],
  '/client-portal/dashboard': ['common', 'client-portal', 'client-portal/service-requests'],
  '/client-portal/tickets': ['common', 'client-portal', 'features/tickets'],
  '/client-portal/projects': ['common', 'client-portal', 'features/projects'],
  '/client-portal/billing': ['common', 'client-portal', 'features/billing'],
  '/client-portal/documents': ['common', 'client-portal', 'features/documents'],
  '/client-portal/extensions': ['common', 'client-portal', 'msp/extensions'],
  '/client-portal/kb': ['common', 'client-portal', 'features/documents'],
  '/client-portal/appointments': ['common', 'client-portal', 'features/appointments'],
  // The Security tab mounts the shared password form, which translates through msp/profile.
  '/client-portal/profile': ['common', 'client-portal', 'msp/profile'],
  '/client-portal/request-services': ['common', 'client-portal', 'client-portal/service-requests'],
  '/msp': ['common', 'msp/core', 'msp/dashboard', 'msp/keyboard-shortcuts'],
  '/msp/dashboard': ['common', 'msp/core', 'msp/dashboard'],
  '/msp/surveys': ['common', 'msp/core', 'msp/surveys'],
  // The survey response form is designed in the shared form builder, whose own
  // copy ships in msp/service-requests; without it preloaded the designer's
  // first paint shows raw keys for every call site that has no defaultValue.
  '/msp/surveys/settings': ['common', 'msp/core', 'msp/surveys', 'msp/service-requests'],
  '/msp/schedule': ['common', 'msp/core', 'msp/schedule', 'features/tickets', 'msp/time-entry', 'features/documents'],
  '/msp/knowledge-base': ['common', 'msp/core', 'features/documents', 'msp/knowledge-base'],
  '/msp/documents': ['common', 'msp/core', 'features/documents'],
  '/msp/jobs': ['common', 'msp/core', 'msp/jobs'],
  // msp/time-entry loads on ticket and project surfaces because the shared
  // time-entry launcher (period picker + blocked-launch feedback) is opened
  // from both. msp/user-activities loads on ticket, project and dispatch
  // surfaces because they host the shared "My group" activity-group control.
  '/msp/tickets': ['common', 'msp/core', 'msp/settings', 'features/tickets', 'msp/time-entry', 'msp/user-activities', 'msp/schedule', 'features/documents'],
  '/msp/projects': ['common', 'msp/core', 'features/projects', 'features/tickets', 'msp/time-entry', 'msp/user-activities', 'msp/schedule', 'features/documents'],
  '/msp/billing/credits': ['common', 'msp/core', 'features/billing', 'msp/credits', 'features/documents'],
  // The hub mounts every catalogued report in its own detail pane, so it needs the namespaces those
  // components translate through as well as its own: billing (contract/profitability/spend), SLA
  // (msp/settings, where the dashboard's cards, charts and tables live), opportunities, surveys for
  // CSAT and features/inventory for the margin, write-off and ghost-usage reports.
  '/msp/reports': ['common', 'msp/core', 'msp/reports', 'msp/settings', 'features/billing', 'msp/billing', 'msp/opportunities', 'msp/surveys', 'features/inventory'],
  '/msp/billing': ['common', 'msp/core', 'features/billing', 'msp/quotes', 'msp/reports', 'msp/billing', 'msp/contract-lines', 'msp/contracts', 'msp/invoicing', 'msp/billing-settings'],
  '/msp/quote-approvals': ['common', 'msp/core', 'features/billing', 'msp/quotes'],
  '/msp/quote-document-templates': ['common', 'msp/core', 'features/billing', 'msp/quotes'],
  '/msp/inventory': ['common', 'msp/core', 'features/inventory'],
  // These routes can open ticket details, including the shared SLA badge.
  '/msp/clients': ['common', 'msp/core', 'msp/clients', 'msp/licensing', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/billing', 'features/documents'],
  // msp/dashboard carries the shared "Good morning" greeting used by the queue.
  '/msp/opportunities': ['common', 'msp/core', 'msp/opportunities', 'msp/dashboard', 'features/documents'],
  '/msp/contacts': ['common', 'msp/core', 'msp/contacts', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents'],
  '/msp/interactions': ['common', 'msp/core', 'msp/clients', 'msp/integrations', 'msp/time-entry', 'msp/schedule'],
  '/msp/assets': ['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents'],
  '/msp/assets/maintenance': ['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents'],
  '/msp/assets/custody': ['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents'],
  '/msp/assets/checkouts': ['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents'],
  '/msp/assets/licenses': ['common', 'msp/core', 'msp/assets', 'features/tickets', 'msp/time-entry', 'msp/schedule', 'features/documents'],
  '/msp/onboarding': ['common', 'msp/core', 'msp/onboarding'],
  '/msp/workflows': ['common', 'msp/core', 'msp/workflows'],
  '/msp/workflows/runs': ['common', 'msp/core', 'msp/workflows'],
  '/msp/workflow-editor': ['common', 'msp/core', 'msp/workflows'],
  '/msp/workflow-control': ['common', 'msp/core', 'msp/workflows'],
  '/msp/technician-dispatch': ['common', 'msp/core', 'msp/dispatch', 'msp/user-activities', 'msp/schedule', 'features/tickets', 'msp/time-entry', 'features/documents'],
  '/msp/time-entry': ['common', 'msp/core', 'msp/settings', 'msp/time-entry', 'features/tickets', 'features/documents'],
  '/msp/time-sheet-approvals': ['common', 'msp/core', 'msp/time-entry'],
  '/msp/time-management': ['common', 'msp/core', 'msp/time-entry'],
  '/msp/service-requests': ['common', 'msp/core', 'features/tickets', 'msp/service-requests', 'client-portal/service-requests', 'features/documents'],
  '/msp/settings/extensions': ['common', 'msp/core', 'msp/settings', 'msp/extensions'],
  '/msp/settings/opportunities': ['common', 'msp/core', 'msp/settings', 'msp/opportunities', 'features/documents'],
  // The SLA dashboard tab mounts the reports hub's SlaDashboardView, which translates through msp/reports.
  '/msp/settings/sla': ['common', 'msp/core', 'msp/settings', 'msp/reports', 'features/tickets'],
  // The notice preview renders the portal's own notice bar, which translates through client-portal.
  '/msp/settings/client-portal': ['common', 'msp/core', 'msp/settings', 'msp/extensions', 'msp/keyboard-shortcuts', 'msp/admin', 'msp/email-providers', 'features/projects', 'features/tickets', 'msp/billing-settings', 'msp/service-catalog', 'features/billing', 'msp/calendar', 'msp/integrations', 'features/documents', 'client-portal'],
  '/msp/settings': ['common', 'msp/core', 'msp/settings', 'msp/extensions', 'msp/keyboard-shortcuts', 'msp/admin', 'msp/email-providers', 'features/projects', 'features/tickets', 'msp/billing-settings', 'msp/service-catalog', 'features/billing', 'msp/calendar', 'msp/integrations', 'features/documents'],
  '/msp/profile': ['common', 'msp/core', 'msp/settings', 'msp/profile', 'msp/calendar', 'msp/schedule'],
  '/msp/security-settings': ['common', 'msp/core', 'msp/settings', 'msp/profile'],
  '/msp/platform-updates': ['common', 'msp/core', 'msp/profile'],
  '/msp/extensions': ['common', 'msp/core', 'msp/extensions'],
  '/msp/licenses': ['common', 'msp/core', 'msp/licensing', 'msp/settings'],
  '/msp/co-managed': ['common', 'msp/core', 'msp/licensing', 'msp/co-managed-lifecycle'],
  '/msp/co-management': ['common', 'msp/core', 'msp/licensing', 'msp/co-managed-lifecycle'],
  '/msp/account': ['common', 'msp/core', 'msp/account', 'msp/licensing', 'msp/settings'],
  '/msp/add-ons': ['common', 'msp/core', 'msp/account', 'msp/licensing'],
  '/msp/user-activities': ['common', 'msp/core', 'msp/user-activities', 'msp/workflows', 'features/tickets', 'features/projects', 'msp/schedule', 'msp/opportunities', 'msp/time-entry', 'features/documents'],
  '/msp/credentials': ['common', 'msp/core', 'msp/credentials'],
} as const;

const DIRECTORY_LIST_NAMESPACES = {
  '/msp/clients': ['common', 'msp/core', 'msp/clients'],
  '/msp/contacts': ['common', 'msp/core', 'msp/contacts', 'msp/clients'],
} as const;

export function isDirectoryListRoute(pathname: string): boolean {
  return Object.hasOwn(DIRECTORY_LIST_NAMESPACES, pathname);
}

/**
 * Resolve namespaces for a given route, preferring exact match, then longest prefix match.
 */
export function getNamespacesForRoute(pathname: string): string[] {
  if (!pathname) {
    return ['common'];
  }

  if (isDirectoryListRoute(pathname)) {
    return [...DIRECTORY_LIST_NAMESPACES[pathname as keyof typeof DIRECTORY_LIST_NAMESPACES]];
  }

  if (Object.prototype.hasOwnProperty.call(ROUTE_NAMESPACES, pathname)) {
    return [...ROUTE_NAMESPACES[pathname as keyof typeof ROUTE_NAMESPACES]];
  }

  let bestMatch: keyof typeof ROUTE_NAMESPACES | null = null;
  for (const route of Object.keys(ROUTE_NAMESPACES) as Array<keyof typeof ROUTE_NAMESPACES>) {
    if (pathname === route || pathname.startsWith(route + '/')) {
      if (!bestMatch || route.length > bestMatch.length) {
        bestMatch = route;
      }
    }
  }

  if (bestMatch) {
    return [...ROUTE_NAMESPACES[bestMatch]];
  }

  return ['common'];
}

/**
 * Paths for translation resources
 */
export const TRANSLATION_PATHS = {
  server: '/locales/{{lng}}/{{ns}}.json',
  client: '/locales/{{lng}}/{{ns}}.json',
} as const;
