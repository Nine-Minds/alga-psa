/**
 * The one place that decides where Huntress requests, and the tenant's API
 * credentials with them, may be sent. Huntress publishes a single API host, so
 * this is an exact allow-list rather than a general outbound URL filter.
 */

export const HUNTRESS_DEFAULT_BASE_URL = 'https://api.huntress.io';

export const HUNTRESS_UNTRUSTED_ENDPOINT_MESSAGE =
  'Huntress endpoint is not trusted. Disconnect and reconnect Huntress.';

export class HuntressEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HuntressEndpointError';
  }
}

/** Canonical origin of a bare http(s) origin (trailing slash allowed), else null. */
function parseOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // Anything beyond the origin (credentials, path, query, fragment) shows in href.
  return url.href === `${url.origin}/` ? url.origin : null;
}

/**
 * The trusted Huntress origin for this server. HUNTRESS_API_BASE_URL may point
 * somewhere else (the algasim emulator) in development and test only; a refused
 * value throws instead of falling back to the vendor.
 */
export function resolveHuntressBaseUrl(): string {
  const override = process.env.HUNTRESS_API_BASE_URL?.trim();
  if (!override) return HUNTRESS_DEFAULT_BASE_URL;

  const origin = parseOrigin(override);
  const isNonProduction =
    process.env.NODE_ENV === 'development' ||
    process.env.NODE_ENV === 'test' ||
    process.env.APP_ENV === 'development';
  if (!origin || (origin !== HUNTRESS_DEFAULT_BASE_URL && !isNonProduction)) {
    throw new HuntressEndpointError(
      'HUNTRESS_API_BASE_URL is not allowed. It must be a bare http(s) origin, and only development and test servers may point it away from Huntress.'
    );
  }
  return origin;
}

/**
 * Check a tenant's stored rmm_integrations.instance_url before using it.
 * Returns the trusted origin to send to; the stored string is never used.
 */
export function assertStoredHuntressUrl(stored: string | null | undefined): string {
  const trusted = resolveHuntressBaseUrl();
  if (stored && parseOrigin(stored) !== trusted) {
    throw new HuntressEndpointError(HUNTRESS_UNTRUSTED_ENDPOINT_MESSAGE);
  }
  return trusted;
}
