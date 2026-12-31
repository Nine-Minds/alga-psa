import { headers } from 'next/headers.js';
import { toAppRelativeLocation } from '@alga-psa/core/redirectToAppPath';
import { resolveActivePortalDomain } from '@alga-psa/auth/lib/portalDomainTenant';
import { resolveDeploymentCapabilities } from '@/lib/deployment/deploymentProfile';
import { resolveRequestHost } from '@/lib/deployment/requestHost';

export interface SafeCallbackUrlOptions {
  /** App path used when the callback is missing or not a destination we serve. */
  fallback: string;
  /** Tenant of the signed-in user. Only this tenant's own custom domains are honoured. */
  tenant?: string | null;
}

function appPath(path: string): string | null {
  try {
    return toAppRelativeLocation(path);
  } catch {
    return null;
  }
}

async function requestHost(): Promise<string | null> {
  try {
    const { hostHeader } = resolveRequestHost({ headers: await headers() }, resolveDeploymentCapabilities());
    return hostHeader.trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

function isDeploymentOrigin(target: URL): boolean {
  return [process.env.NEXTAUTH_URL, process.env.NEXT_PUBLIC_BASE_URL].some((value) => {
    try {
      return Boolean(value) && new URL(value as string).origin === target.origin;
    } catch {
      return false;
    }
  });
}

/**
 * Where a sign-in page may send a visitor who already has a session.
 *
 * Auth.js validates `callbackUrl` when it completes a sign-in (its `redirect`
 * callback), but a page that redirects by itself bypasses that, so every such page
 * must come through here. Accepted destinations:
 *  - a path inside this app;
 *  - an absolute URL on the host being visited (the mobile app and MCP send these);
 *  - an absolute URL on this deployment's configured origin;
 *  - an absolute URL on an active custom domain of the user's own tenant: customers'
 *    support domains send visitors here to sign in and expect them back.
 * Anything else resolves to `fallback`.
 */
export async function resolveSafeCallbackUrl(
  callbackUrl: string | null | undefined,
  { fallback, tenant }: SafeCallbackUrlOptions
): Promise<string> {
  const candidate = callbackUrl?.trim();
  if (!candidate) {
    return fallback;
  }

  if (candidate.startsWith('/')) {
    return appPath(candidate) ?? fallback;
  }

  let target: URL;
  try {
    target = new URL(candidate);
  } catch {
    return fallback;
  }

  if (
    (target.protocol !== 'https:' && target.protocol !== 'http:') ||
    target.username ||
    target.password
  ) {
    return fallback;
  }

  if (target.host === (await requestHost())) {
    // Relative, so the scheme the browser is using is kept.
    return appPath(`${target.pathname}${target.search}${target.hash}`) ?? fallback;
  }

  if (isDeploymentOrigin(target)) {
    return target.toString();
  }

  if (tenant && (await resolveActivePortalDomain(target.host, (domain) => domain.tenant === tenant))) {
    return target.toString();
  }

  return fallback;
}
