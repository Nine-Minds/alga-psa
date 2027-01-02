import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { createTenantKnex } from '@alga-psa/db';
import { portalDomainServes } from '../core/portalDomainSurface';
import type { AppSurface } from '../core/portalDomainSurface';
import { listPortalDomains, type PortalDomain } from './portalDomainStore';

export type { AppSurface };

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * The canonical (non-vanity) public origin, resolved the same way the portal login link
 * and invoice link code do. Empty string when nothing is configured.
 */
function getCanonicalBaseUrl(): string {
  const configured =
    process.env.NEXTAUTH_URL ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    (process.env.HOST ? `https://${process.env.HOST}` : '');
  return trimTrailingSlashes(configured);
}

interface TenantAppBaseOptions {
  knex?: Knex;
  /** Existing trusted deployment configuration for a caller with its own fallback order. */
  canonicalBaseUrl?: () => string;
}

export interface TenantAppBase {
  /** Empty when neither a custom domain nor a canonical base exists. */
  baseUrl: string;
  source: 'vanity' | 'canonical';
}

/**
 * Like {@link getTenantAppBaseUrl} but also reports whether the origin is the tenant's
 * custom domain, for callers that build different paths/params per source (e.g. the
 * portal login link adds `?tenant=<slug>` only on the canonical host). `options.knex`
 * lets unauthenticated flows reuse an admin connection.
 */
export async function resolveTenantAppBase(
  tenant: string,
  surface: AppSurface,
  options: TenantAppBaseOptions = {}
): Promise<TenantAppBase> {
  return resolveFromDomains(tenant, surface, async () => {
    const knex = options.knex ?? (await createTenantKnex(tenant)).knex;
    return listPortalDomains(knex, tenant);
  }, options.canonicalBaseUrl);
}

async function resolveFromDomains(
  tenant: string,
  surface: AppSurface,
  loadDomains: () => Promise<PortalDomain[]>,
  canonicalBaseUrl = getCanonicalBaseUrl,
): Promise<TenantAppBase> {
  try {
    const domains = await loadDomains();
    const serving = domains.filter(
      (candidate) =>
        candidate.status === 'active' &&
        Boolean(candidate.domain) &&
        portalDomainServes(candidate.surface, surface)
    );
    const match = serving.find((candidate) => candidate.surface === surface) ?? serving[0];
    if (match) {
      return { baseUrl: `https://${match.domain}`, source: 'vanity' };
    }
  } catch (error) {
    logger.warn('[getTenantAppBaseUrl] Failed to resolve custom domain; using canonical base URL', {
      tenant,
      surface,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { baseUrl: canonicalBaseUrl(), source: 'canonical' };
}

/**
 * Base URL for links sent to a tenant's recipients of the given app.
 *
 * Returns `https://<domain>` when the tenant has an ACTIVE custom domain whose surface
 * serves `surface` (a dedicated-surface domain wins over a `both` domain); otherwise the
 * canonical base (NEXTAUTH_URL, then NEXT_PUBLIC_BASE_URL, then https://HOST). Returns ''
 * if neither exists. Callers can supply their existing trusted configuration order.
 * A domain lookup failure falls back to canonical.
 *
 * Billing/invoice emails deliberately do not use this (see invoiceEmailLinkContext).
 */
export async function getTenantAppBaseUrl(
  tenant: string,
  surface: AppSurface,
  options?: TenantAppBaseOptions
): Promise<string> {
  return (await resolveTenantAppBase(tenant, surface, options)).baseUrl;
}

/** Reuse the tenant's domain rows when one operation sends mail to both surfaces. */
export function createTenantAppBaseUrlResolver(tenant: string, knex: Knex) {
  let domains: Promise<PortalDomain[]> | undefined;
  const loadDomains = () => domains ??= listPortalDomains(knex, tenant);
  return async (surface: AppSurface, canonicalBaseUrl: () => string): Promise<string> =>
    (await resolveFromDomains(tenant, surface, loadDomains, canonicalBaseUrl)).baseUrl;
}
