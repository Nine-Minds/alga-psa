/**
 * Credentialed CORS allowlist (edge-safe: no Node-only imports).
 *
 * `Access-Control-Allow-Origin` + `Access-Control-Allow-Credentials: true` must only ever be sent
 * to an origin we trust, otherwise any website can make cookie-authenticated calls as the user.
 */

const DEV_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:3001', 'http://127.0.0.1:3001'];

/** Normalise to scheme://host[:port]; null when malformed or opaque (e.g. "null"). Never throws. */
export function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const { origin } = new URL(value);
    return origin && origin !== 'null' ? origin : null;
  } catch {
    return null;
  }
}

/**
 * Origins allowed to make credentialed cross-origin calls: the canonical app origin, the
 * origin the request itself arrived on (same-origin portal/vanity hosts), and localhost in dev.
 */
export function buildCorsAllowlist(opts: {
  canonicalOrigin?: string | null;
  requestOrigin?: string | null;
  nodeEnv?: string | undefined;
}): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const candidate of [opts.canonicalOrigin, opts.requestOrigin]) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) allowed.add(normalized);
  }
  if (opts.nodeEnv !== 'production') {
    for (const dev of DEV_ORIGINS) allowed.add(dev);
  }
  return allowed;
}

/** The normalised origin when it is on the allowlist, otherwise null. */
export function allowedCorsOrigin(origin: string | null, allowed: ReadonlySet<string>): string | null {
  const normalized = normalizeOrigin(origin);
  return normalized && allowed.has(normalized) ? normalized : null;
}

/** Append `Origin` to Vary without clobbering existing values. */
export function appendVaryOrigin(headers: Headers): void {
  const existing = headers.get('Vary');
  if (!existing) {
    headers.set('Vary', 'Origin');
    return;
  }
  const tokens = existing.split(',').map((t) => t.trim().toLowerCase());
  if (!tokens.includes('origin') && !tokens.includes('*')) {
    headers.set('Vary', `${existing}, Origin`);
  }
}
