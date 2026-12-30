import { getAdminConnection, getTenantIdBySlug, isValidTenantSlug, tenantDb } from '@alga-psa/db';
import { resolveTeamsBrandName, TEAMS_DEFAULT_BRAND, type TeamsBrandingRow } from './teamsBranding';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The product name a tenant's Teams users see. The sign-in screens ask for it
 * before anybody is signed in, so it takes an unverified tenant id or slug and
 * returns nothing but the name. A failed lookup is AlgaPSA: the bot has to
 * answer either way.
 */
export async function getTeamsBrandNameForTenant(tenantIdOrSlug: string | null | undefined): Promise<string> {
  try {
    const value = tenantIdOrSlug?.trim() ?? '';
    const tenant = isValidTenantSlug(value) ? await getTenantIdBySlug(value.toLowerCase()) : value;
    if (!tenant || !UUID_PATTERN.test(tenant)) return TEAMS_DEFAULT_BRAND.appName;

    const row = await tenantDb(await getAdminConnection(), tenant)
      .table<TeamsBrandingRow>('teams_integrations')
      .first(['branding_enabled', 'branding']);
    return resolveTeamsBrandName(row);
  } catch (error) {
    console.warn('[teams-branding] Could not read the Teams app name; using the default', {
      error: error instanceof Error ? error.message : String(error),
    });
    return TEAMS_DEFAULT_BRAND.appName;
  }
}
