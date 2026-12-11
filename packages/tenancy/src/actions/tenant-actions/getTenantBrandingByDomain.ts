'use server';

import { buildTenantPortalSlug, getTenantIdBySlug } from '@alga-psa/db';
import { resolveTenantFromPortalDomain } from '@alga-psa/auth/lib/portalDomainTenant';
import { readTenantPortalSettings } from '../../server/tenantSettingsStore';
import { TenantBranding } from './tenantBrandingActions';
import { unstable_cache } from 'next/cache';
import { LOCALE_CONFIG, SupportedLocale, isSupportedLocale, normalizeLocale } from '@alga-psa/core/i18n/config';
import { isEnterprise } from '@alga-psa/core/features';
import { scopeBrandingToEdition } from '../../lib/generateBrandingStyles';
import { sanitizePortalBranding } from '../../lib/sanitizePortalBranding';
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

// `normalizedDomain` comes from normalizePortalHost, which strips `www.`; that is a
// branding/slug convenience, not something the shared resolver does.
async function lookupTenantSettingsByDomain(normalizedDomain: string) {
  const tenantId = await resolveTenantFromPortalDomain(normalizedDomain);
  if (!tenantId) {
    console.log('[getTenantBrandingByDomain] No active portal domain found for:', normalizedDomain);
    return { tenantSettings: null, tenantId: null };
  }

  const tenantSettings = await getTenantSettings(tenantId);
  return { tenantSettings, tenantId };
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

async function fetchTenantSlugByDomain(domain: string): Promise<string | null> {
  try {
    const normalizedDomain = normalizePortalHost(domain);
    if (isDevPortalHost(normalizedDomain)) {
      return null;
    }

    const tenantId = await resolveTenantFromPortalDomain(normalizedDomain);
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
