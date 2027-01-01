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

function parseOriginList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => normalizeOrigin(entry.trim()))
    .filter((entry): entry is string => entry !== null);
}

/**
 * Widens the allowlist for the extension gateway (`/api/ext/`) and extension proxy
 * (`/api/ext-proxy/`) paths only: the runner origin (`RUNNER_PUBLIC_BASE`, when absolute) plus the
 * path's own configured list (`EXT_GATEWAY_ALLOWED_ORIGINS` / `EXT_PROXY_ALLOWED_ORIGINS`).
 * Entries are exact origins; no wildcard matching. Every other path gets `base` unchanged.
 */
export function extensionCorsAllowlist(
  pathname: string,
  base: ReadonlySet<string>,
  // Index-signature type so `process.env` (ProcessEnv) is assignable; reads RUNNER_PUBLIC_BASE,
  // EXT_GATEWAY_ALLOWED_ORIGINS and EXT_PROXY_ALLOWED_ORIGINS.
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  let extras: string | undefined;
  if (pathname.startsWith('/api/ext/')) extras = env.EXT_GATEWAY_ALLOWED_ORIGINS;
  else if (pathname.startsWith('/api/ext-proxy/')) extras = env.EXT_PROXY_ALLOWED_ORIGINS;
  else return base;

  const allowed = new Set(base);
  // A relative base (e.g. "/runner") has no origin; normalizeOrigin returns null for it.
  const runner = normalizeOrigin(env.RUNNER_PUBLIC_BASE?.trim());
  if (runner) allowed.add(runner);
  for (const origin of parseOriginList(extras)) allowed.add(origin);
  return allowed;
}
