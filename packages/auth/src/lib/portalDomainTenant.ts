import logger from '@alga-psa/core/logger';
import type { PortalDomain } from './PortalDomainModel';

/** Hostname candidates for a host that may carry a port: as given, then without the port. */
function hostCandidates(normalized: string): string[] {
  return normalized.includes(':') ? [normalized, normalized.replace(/:\d+$/, '')] : [normalized];
}

/** `<prefix>.portal.<base>`: the shape of a platform-issued canonical host. */
function isCanonicalHostShape(host: string): boolean {
  const parts = host.split('.');
  return parts.length >= 3 && parts[1] === 'portal';
}

/**
 * Every form a portal host arrives in, reduced to the `domain` values to try, in
 * order: scheme, path/query, case and trailing dots are dropped, and `host:port`
 * is tried before `host`. Nothing else is guessed: `www.` is not stripped here.
 */
export function portalDomainCandidates(input: string): string[] {
  const authority = input
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .split(/[/?#]/)[0];
  const port = authority.match(/:(\d+)$/)?.[1];
  const host = authority.replace(/:\d+$/, '').replace(/\.+$/, '');
  if (!host) {
    return [];
  }

  return port ? [`${host}:${port}`, host] : [host];
}

/**
 * The one place a portal host becomes a portal-domain record. Returns the active
 * record that owns `host` (and satisfies `accept`, when given), or null; a failed
 * lookup is also null, with a warning. Callers project what they need: a tenant
 * (`resolveTenantFromPortalDomain`), a yes/no, or the record itself.
 *
 * `accept` is applied per candidate, so a record that fails it does not shadow a
 * later candidate (`host:port` before `host`).
 */
export async function resolveActivePortalDomain(
  host: string,
  accept: (record: PortalDomain) => boolean = () => true
): Promise<PortalDomain | null> {
  const candidates = portalDomainCandidates(host);
  if (candidates.length === 0) {
    return null;
  }

  try {
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const { getPortalDomainByHostname, getActivePortalDomainByCanonicalHost } = await import(
      './PortalDomainModel'
    );
    const knex = await getAdminConnection();

    for (const candidate of candidates) {
      const record = await getPortalDomainByHostname(knex, candidate);
      if (record?.status === 'active' && accept(record)) {
        return record;
      }
    }

    // The platform-issued canonical host: exact equality on the stored host, so a
    // lookalike such as `acme.portal.algapsa.com.evil.net` never resolves.
    const host = candidates[candidates.length - 1];
    if (isCanonicalHostShape(host)) {
      const record = await getActivePortalDomainByCanonicalHost(knex, host);
      if (record && accept(record)) {
        return record;
      }
    }

    logger.debug('[portalDomainTenant] No active portal domain for host', { portalDomain: candidates[0] });
    return null;
  } catch (error) {
    logger.warn('[portalDomainTenant] Failed to resolve portal domain', {
      portalDomain: candidates[0],
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return null;
  }
}

/** Tenant that owns an active portal domain, or null. Credentials sign-in, SSO, password reset and branding all call it. */
export async function resolveTenantFromPortalDomain(portalDomain: string): Promise<string | null> {
  return (await resolveActivePortalDomain(portalDomain))?.tenant ?? null;
}

/**
 * The host a tenant's client-portal links should use: one of its active
 * client-portal domains, `preferred` when it is one of them. Null when the
 * tenant has none.
 */
export async function getActiveClientPortalDomainForTenant(
  tenant: string,
  preferred?: string | null
): Promise<string | null> {
  try {
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const { tenantDb } = await import('@alga-psa/db');
    const { PORTAL_DOMAIN_TABLE } = await import('./PortalDomainModel');
    const knex = await getAdminConnection();
    const rows = await tenantDb(knex, tenant)
      .table<{ domain: string; status: string; surface: string; created_at: Date }>(PORTAL_DOMAIN_TABLE)
      .where({ status: 'active' })
      .whereIn('surface', ['client_portal', 'both'])
      .orderBy('created_at', 'asc')
      .orderBy('domain', 'asc');
    if (rows.length === 0) {
      return null;
    }
    const wanted = preferred ? hostCandidates(preferred.trim().toLowerCase()) : [];
    const match = rows.find((row) => wanted.includes(row.domain.trim().toLowerCase()));
    return (match ?? rows[0]).domain;
  } catch (error) {
    logger.warn('[portalDomainTenant] Failed to load tenant portal domain', {
      tenant,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return null;
  }
}
