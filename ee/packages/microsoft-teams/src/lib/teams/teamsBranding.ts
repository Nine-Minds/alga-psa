import type { TeamsAppManifest, TeamsBrandingSettingsResponse } from './teamsContracts';

/**
 * Rules for the opt-in Teams app branding. Pure on purpose: the bot and the
 * notification workers import it, so it must not reach the database, storage
 * or sharp.
 */

export const TEAMS_DEFAULT_BRAND = {
  appName: 'AlgaPSA',
  accentColor: '#0F766E',
} as const;

/**
 * Microsoft's limit for `name.short`. The other limits (full name 100, short
 * description 80, full description 4000) hold for any name of this length.
 */
export const TEAMS_APP_NAME_MAX_LENGTH = 30;

const ACCENT_COLOR_PATTERN = /^#[0-9A-F]{6}$/;
const SHORT_HEX_PATTERN = /^#[0-9A-F]{3}$/;

export type TeamsBrandingIconOrigin = 'default' | 'tenant_logo' | 'upload';

/** The `teams_integrations.branding` document. */
export interface TeamsSavedBranding {
  appName: string;
  accentColor: string;
  iconOrigin: TeamsBrandingIconOrigin;
  /** The Teams-only copy of the icon; null for the AlgaPSA icon. */
  iconFileId: string | null;
  /** Hash of the chosen image, so choosing the same one again keeps the stored file. */
  iconHash: string | null;
}

export interface TeamsBrandingRow {
  branding_enabled?: boolean | null;
  branding?: unknown;
  branding_revision?: number | null;
}

export type TeamsBrandingFieldErrors = Omit<NonNullable<TeamsBrandingSettingsResponse['fieldErrors']>, 'icon'>;

const DEFAULT_BRANDING: TeamsSavedBranding = {
  ...TEAMS_DEFAULT_BRAND,
  iconOrigin: 'default',
  iconFileId: null,
  iconHash: null,
};

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** `#RRGGBB` in upper case, or null when the value is not a hex color. */
export function normalizeTeamsAccentColor(value: unknown): string | null {
  const color = trimmed(value).toUpperCase();
  if (ACCENT_COLOR_PATTERN.test(color)) return color;
  if (SHORT_HEX_PATTERN.test(color)) {
    return `#${[...color.slice(1)].map((digit) => digit + digit).join('')}`;
  }
  return null;
}

/** What the fields hold the first time an admin turns branding on. */
export function buildTeamsBrandingPrefill(
  tenantBranding: { clientName?: unknown; primaryColor?: unknown } | null | undefined,
  hasTenantLogo: boolean
): { appName: string; accentColor: string; iconOrigin: 'default' | 'tenant_logo' } {
  return {
    // Never shortened here: a long name is shown as it is, with the error.
    appName: trimmed(tenantBranding?.clientName) || TEAMS_DEFAULT_BRAND.appName,
    accentColor: normalizeTeamsAccentColor(tenantBranding?.primaryColor) ?? TEAMS_DEFAULT_BRAND.accentColor,
    iconOrigin: hasTenantLogo ? 'tenant_logo' : 'default',
  };
}

export function validateTeamsBrandingInput(input: {
  appName: unknown;
  accentColor: unknown;
}):
  | { ok: true; value: { appName: string; accentColor: string } }
  | { ok: false; errors: TeamsBrandingFieldErrors } {
  const errors: TeamsBrandingFieldErrors = {};
  const appName = trimmed(input.appName).replace(/\s+/g, ' ');
  const accentColor = normalizeTeamsAccentColor(input.accentColor);

  if (!appName) {
    errors.appName = 'required';
  } else if (appName.length > TEAMS_APP_NAME_MAX_LENGTH) {
    errors.appName = 'too_long';
  }
  if (!accentColor) {
    errors.accentColor = 'invalid_color';
  }

  return accentColor && !errors.appName
    ? { ok: true, value: { appName, accentColor } }
    : { ok: false, errors };
}

/** The saved document, whether or not branding is on. Null when it was never saved. */
export function parseSavedTeamsBranding(value: unknown): TeamsSavedBranding | null {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;

  const candidate = parsed as Record<string, unknown>;
  const appName = trimmed(candidate.appName);
  const accentColor = normalizeTeamsAccentColor(candidate.accentColor);
  if (!appName || !accentColor) return null;

  const iconFileId = trimmed(candidate.iconFileId) || null;
  return {
    appName,
    accentColor,
    iconOrigin: iconFileId ? (candidate.iconOrigin === 'upload' ? 'upload' : 'tenant_logo') : 'default',
    iconFileId,
    iconHash: iconFileId ? trimmed(candidate.iconHash) || null : null,
  };
}

/** The branding in force: the saved values while branding is on, AlgaPSA otherwise. */
export function resolveEffectiveTeamsBranding(row: TeamsBrandingRow | null | undefined): TeamsSavedBranding {
  return (row?.branding_enabled === true && parseSavedTeamsBranding(row.branding)) || { ...DEFAULT_BRANDING };
}

export function resolveTeamsBrandName(row: TeamsBrandingRow | null | undefined): string {
  return resolveEffectiveTeamsBranding(row).appName;
}

function brandingFingerprint(branding: TeamsSavedBranding): string {
  return JSON.stringify([branding.appName, branding.accentColor, branding.iconFileId]);
}

/** Raised only when the package Teams would show is a different one. */
export function nextTeamsBrandingRevision(before: TeamsBrandingRow | null | undefined, after: TeamsBrandingRow): number {
  const current = Number(before?.branding_revision ?? 0);
  return brandingFingerprint(resolveEffectiveTeamsBranding(before)) ===
    brandingFingerprint(resolveEffectiveTeamsBranding(after))
    ? current
    : current + 1;
}

/** Revision 0 is the base version, so a tenant that never used branding keeps it. */
export function computeTeamsPackageVersion(baseVersion: string, revision: number): string {
  const [major, minor, patch] = baseVersion.split('.').map(Number);
  return `${major}.${minor}.${patch + revision}`;
}

/**
 * Puts the branding in force on a manifest. The app and bot ids, the web
 * application and the publisher (name, privacy and terms links) are never
 * branded. With the defaults and revision 0 the manifest comes back unchanged.
 */
export function applyTeamsBrandingToManifest<T extends TeamsAppManifest>(
  manifest: T,
  branding: TeamsSavedBranding,
  { tenant, revision }: { tenant: string; revision: number }
): T {
  const { appName, accentColor } = branding;
  const customName = appName !== TEAMS_DEFAULT_BRAND.appName;

  return {
    ...manifest,
    version: computeTeamsPackageVersion(manifest.version, revision),
    name: { short: appName, full: `${appName} for Microsoft Teams` },
    description: {
      ...manifest.description,
      full: customName
        ? manifest.description.full.replace(TEAMS_DEFAULT_BRAND.appName, () => appName)
        : manifest.description.full,
    },
    accentColor,
    staticTabs: manifest.staticTabs.map((tab) => ({
      ...tab,
      name: appName,
      // Nobody is signed in on the tab's first screen, so the address has to say
      // whose name to show there.
      contentUrl: customName ? `${tab.contentUrl}?tenantId=${encodeURIComponent(tenant)}` : tab.contentUrl,
    })),
  };
}
