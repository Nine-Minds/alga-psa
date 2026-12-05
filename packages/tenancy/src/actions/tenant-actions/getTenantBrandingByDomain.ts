'use server';

import { buildTenantPortalSlug, getConnection, getTenantIdBySlug, tenantDb } from '@alga-psa/db';
import { readTenantPortalSettings } from '../../server/tenantSettingsStore';
import { TenantBranding } from './tenantBrandingActions';
import { unstable_cache } from 'next/cache';
import { LOCALE_CONFIG, SupportedLocale, isSupportedLocale, normalizeLocale } from '@alga-psa/core/i18n/config';
import { isEnterprise } from '@alga-psa/core/features';
import { scopeBrandingToEdition } from '../../lib/generateBrandingStyles';
import { sanitizePortalBranding } from '../../lib/sanitizePortalBranding';
import { resolveTenantSupportContact } from '../../lib/tenantSupportContact';
import { DEFAULT_TENANT_THEME, normalizeTenantTheme, type TenantTheme } from '../../lib/tenantTheme';

const DEV_HOSTS = new Set([
  '',
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
]);

export interface TenantPortalConfig {
  branding: TenantBranding | null;
  locale: SupportedLocale | null;
  theme: TenantTheme;
}

const PORTAL_DOMAIN_TENANT_DISCOVERY = 'tenant-discovery';

const getTenantSettings = readTenantPortalSettings;

function normalizePortalHost(domain: string): string {
  return domain
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/:\d+$/, '')
    .replace(/\/$/, '');
}

function isDevPortalHost(normalizedDomain: string): boolean {
  return DEV_HOSTS.has(normalizedDomain) || normalizedDomain.endsWith('.localhost');
}

async function lookupTenantSettingsByDomain(normalizedDomain: string) {
  if (normalizedDomain.includes('.algapsa.com') || normalizedDomain.includes('.9minds.ai')) {
    const parts = normalizedDomain.split('.');
    if (parts.length >= 3 && parts[1] === 'portal') {
      const tenantPrefix = parts[0];
      const knex = await getConnection();

      const portalDomain = await tenantDb(knex, PORTAL_DOMAIN_TENANT_DISCOVERY)
        .unscoped('portal_domains', 'tenant discovery from client portal subdomain')
        .where('canonical_host', 'like', `${tenantPrefix}.portal.%`)
        .andWhere('status', 'active')
        .first();

      if (!portalDomain) {
        console.log('[getTenantBrandingByDomain] No portal found for subdomain:', tenantPrefix);
        return { tenantSettings: null, tenantId: null };
      }

      const tenantSettings = await getTenantSettings(portalDomain.tenant);
      return { tenantSettings, tenantId: portalDomain.tenant };
    }

    return { tenantSettings: null, tenantId: null };
  }

  const knex = await getConnection();
  const portalDomain = await tenantDb(knex, PORTAL_DOMAIN_TENANT_DISCOVERY)
    .unscoped('portal_domains', 'tenant discovery from client portal custom domain')
    .whereRaw('lower(domain) = ?', [normalizedDomain])
    .first();

  console.log('[getTenantBrandingByDomain] Portal domain query result:', portalDomain);

  if (!portalDomain) {
    console.log('[getTenantBrandingByDomain] No portal domain found for:', normalizedDomain);
    return { tenantSettings: null, tenantId: null };
  }

  if (portalDomain.status !== 'active') {
    console.log('[getTenantBrandingByDomain] Portal domain not active. Status:', portalDomain.status);
  }

  const tenantSettings = await getTenantSettings(portalDomain.tenant);
  return { tenantSettings, tenantId: portalDomain.tenant };
}

async function fetchTenantPortalConfig(domain: string): Promise<TenantPortalConfig> {
  console.log('[getTenantBrandingByDomain] Input domain:', domain);

  try {
    const normalizedDomain = normalizePortalHost(domain);

    console.log('[getTenantBrandingByDomain] Normalized domain:', normalizedDomain);

    if (isDevPortalHost(normalizedDomain)) {
      console.log('[getTenantBrandingByDomain] Skipping portal config lookup for dev host');
      return { branding: null, locale: null, theme: DEFAULT_TENANT_THEME };
    }

    const { tenantSettings, tenantId } = await lookupTenantSettingsByDomain(normalizedDomain);
    if (!tenantSettings) {
      if (tenantId) {
        console.log('[getTenantBrandingByDomain] No tenant settings found for tenant:', tenantId);
      }
      return { branding: null, locale: null, theme: DEFAULT_TENANT_THEME };
    }

    const branding = scopeBrandingToEdition(
      sanitizePortalBranding(tenantSettings.branding),
      isEnterprise,
    );

    const locale = normalizeLocale(tenantSettings.clientPortalDefaultLocale)
      ?? normalizeLocale(tenantSettings.defaultLocale);

    return {
      branding,
      locale,
      theme: isEnterprise
        ? normalizeTenantTheme(tenantSettings.theme)
        : DEFAULT_TENANT_THEME,
    };
  } catch (error) {
    console.error('Error fetching tenant portal config by domain:', error);
    return {
      branding: null,
      locale: null,
      theme: DEFAULT_TENANT_THEME,
    };
  }
}

const getTenantPortalConfigCached = unstable_cache(
  fetchTenantPortalConfig,
  ['tenant-portal-config-by-domain'],
  {
    revalidate: 300,
    tags: ['tenant-portal-config'],
  }
);

/**
 * Tenant that owns an *active* portal host, by the same two resolution paths the
 * branding lookup uses (custom domain, and the `<prefix>.portal.*` canonical
 * host). Unlike branding this refuses non-active rows: sign-in scoping hangs off
 * this answer, and authenticating against a domain that is not serving yet would
 * be worse than asking the visitor which organization they meant.
 */
async function lookupActivePortalDomainTenant(normalizedDomain: string): Promise<string | null> {
  if (normalizedDomain.includes('.algapsa.com') || normalizedDomain.includes('.9minds.ai')) {
    const parts = normalizedDomain.split('.');
    if (parts.length >= 3 && parts[1] === 'portal') {
      const knex = await getConnection();
      const portalDomain = await tenantDb(knex, PORTAL_DOMAIN_TENANT_DISCOVERY)
        .unscoped('portal_domains', 'tenant discovery from client portal subdomain')
        .where('canonical_host', 'like', `${parts[0]}.portal.%`)
        .andWhere('status', 'active')
        .first();

      return portalDomain?.tenant ?? null;
    }

    return null;
  }

  const knex = await getConnection();
  const portalDomain = await tenantDb(knex, PORTAL_DOMAIN_TENANT_DISCOVERY)
    .unscoped('portal_domains', 'tenant discovery from client portal custom domain')
    .whereRaw('lower(domain) = ?', [normalizedDomain])
    .andWhere('status', 'active')
    .first();

  return portalDomain?.tenant ?? null;
}

async function fetchTenantSlugByDomain(domain: string): Promise<string | null> {
  try {
    const normalizedDomain = normalizePortalHost(domain);
    if (isDevPortalHost(normalizedDomain)) {
      return null;
    }

    const tenantId = await lookupActivePortalDomainTenant(normalizedDomain);
    if (!tenantId) {
      console.log('[getTenantSlugByDomain] No active portal domain for:', normalizedDomain);
      return null;
    }

    return buildTenantPortalSlug(tenantId);
  } catch (error) {
    console.error('[getTenantSlugByDomain] Error resolving tenant from domain:', error);
    return null;
  }
}

const getTenantSlugByDomainCached = unstable_cache(
  fetchTenantSlugByDomain,
  ['tenant-portal-slug-by-domain'],
  {
    revalidate: 300,
    tags: ['tenant-portal-config'],
  },
);

/**
 * Public portal slug of the tenant that owns a vanity host, or null when no
 * active portal domain claims it. A vanity sign-in has to carry this into the
 * credentials call; without it the lookup runs unscoped and an email that exists
 * in two tenants lands in whichever row the database returned first.
 */
export async function getTenantSlugByDomain(domain: string): Promise<string | null> {
  return getTenantSlugByDomainCached(domain);
}

async function fetchTenantPortalConfigBySlug(slug: string): Promise<TenantPortalConfig> {
  try {
    const tenantId = await getTenantIdBySlug(slug.toLowerCase());
    if (!tenantId) {
      return { branding: null, locale: null, theme: DEFAULT_TENANT_THEME };
    }

    const tenantSettings = await getTenantSettings(tenantId);
    if (!tenantSettings) {
      return { branding: null, locale: null, theme: DEFAULT_TENANT_THEME };
    }

    return {
      branding: scopeBrandingToEdition(
        sanitizePortalBranding(tenantSettings.branding),
        isEnterprise,
      ),
      locale: normalizeLocale(tenantSettings.clientPortalDefaultLocale)
        ?? normalizeLocale(tenantSettings.defaultLocale),
      theme: isEnterprise
        ? normalizeTenantTheme(tenantSettings.theme)
        : DEFAULT_TENANT_THEME,
    };
  } catch (error) {
    console.error('[getTenantPortalConfigBySlug] Error fetching portal config:', error);
    return { branding: null, locale: null, theme: DEFAULT_TENANT_THEME };
  }
}

const getTenantPortalConfigBySlugCached = unstable_cache(
  fetchTenantPortalConfigBySlug,
  ['tenant-portal-config-by-slug'],
  {
    revalidate: 300,
    tags: ['tenant-portal-config'],
  },
);

export async function getTenantPortalConfigBySlug(slug: string): Promise<TenantPortalConfig> {
  return getTenantPortalConfigBySlugCached(slug);
}

export async function getTenantBrandingByDomain(domain: string): Promise<TenantBranding | null> {
  const config = await getTenantPortalConfigCached(domain);
  return config.branding;
}

export async function getTenantThemeByDomain(domain: string): Promise<TenantTheme> {
  const config = await getTenantPortalConfigCached(domain);
  return config.theme ?? DEFAULT_TENANT_THEME;
}

export async function getTenantBrandingBySlug(slug: string): Promise<TenantBranding | null> {
  const config = await getTenantPortalConfigBySlugCached(slug);
  return config.branding;
}

export async function getTenantThemeBySlug(slug: string): Promise<TenantTheme> {
  const config = await getTenantPortalConfigBySlugCached(slug);
  return config.theme ?? DEFAULT_TENANT_THEME;
}

export async function getTenantLocaleByDomain(domain: string): Promise<SupportedLocale | null> {
  const config = await getTenantPortalConfigCached(domain);
  return config.locale ?? (isSupportedLocale(LOCALE_CONFIG.defaultLocale) ? LOCALE_CONFIG.defaultLocale : null);
}

/**
 * Portal locale for a tenant identified by its public slug rather than a vanity
 * host. Tenants without a custom domain reach the sign-in page as
 * `?tenant=<slug>` — that identifies the tenant just as well as a Host header,
 * so the configured portal language has to resolve from it too.
 */
export async function getTenantLocaleBySlug(slug: string): Promise<SupportedLocale | null> {
  const tenantId = await getTenantIdBySlug(slug);
  return tenantId ? getTenantLocaleByTenantId(tenantId) : null;
}

/** Same settings the domain lookup reads, for a tenant already identified. */
export async function getTenantLocaleByTenantId(tenantId: string): Promise<SupportedLocale | null> {
  try {
    const tenantSettings = await getTenantSettings(tenantId);
    return normalizeLocale(tenantSettings?.clientPortalDefaultLocale)
      ?? normalizeLocale(tenantSettings?.defaultLocale);
  } catch (error) {
    console.error('[getTenantLocaleByTenantId] Error fetching locale:', error);
    return null;
  }
}

export async function invalidateDomainBrandingCache(_domain: string): Promise<void> {
  const { revalidateTag } = await import('next/cache');
  revalidateTag('tenant-portal-config', 'max');
}

/**
 * Get tenant branding by tenant ID (from session)
 * This avoids the need for host headers and domain lookups
 */
export async function getTenantBrandingByTenantId(tenantId: string): Promise<TenantBranding | null> {
  try {
    const tenantSettings = await getTenantSettings(tenantId);

    if (!tenantSettings) {
      console.log('[getTenantBrandingByTenantId] No tenant settings found for tenant:', tenantId);
      return null;
    }

    return scopeBrandingToEdition(sanitizePortalBranding(tenantSettings.branding), isEnterprise);
  } catch (error) {
    console.error('[getTenantBrandingByTenantId] Error fetching branding:', error);
    return null;
  }
}

/**
 * Branding for the client portal shell: the same projection as
 * getTenantBrandingByTenantId plus the resolved support contact the portal
 * prints under "Need help?". Kept apart from the lean getter above so the MSP
 * layout and the quote page do not pay for the extra lookup.
 *
 * A tenant that never saved branding still gets a contact here, which is the
 * whole point: the block must not depend on a branding record existing.
 */
export async function getClientPortalBrandingByTenantId(tenantId: string): Promise<TenantBranding | null> {
  try {
    const tenantSettings = await getTenantSettings(tenantId);

    if (!tenantSettings) {
      console.log('[getClientPortalBrandingByTenantId] No tenant settings found for tenant:', tenantId);
      return null;
    }

    const branding = scopeBrandingToEdition(
      sanitizePortalBranding(
        tenantSettings.branding
          ? {
              ...(tenantSettings.branding as Record<string, unknown>),
              supportEmail: tenantSettings.supportEmail ?? '',
              supportPhone: tenantSettings.supportPhone ?? '',
            }
          : null,
      ),
      isEnterprise,
    );

    const knex = await getConnection(tenantId);
    const supportContact = await resolveTenantSupportContact(knex, tenantId, tenantSettings)
      .catch((error) => {
        console.error('[getClientPortalBrandingByTenantId] Error resolving support contact:', error);
        return null;
      });

    if (!branding && !supportContact) {
      return null;
    }

    return {
      ...(branding ?? {}),
      ...(supportContact ? { supportContact } : {}),
    } as TenantBranding;
  } catch (error) {
    console.error('[getClientPortalBrandingByTenantId] Error fetching branding:', error);
    return null;
  }
}
