/**
 * Redirect URIs the mobile app hands to the web auth pages. Only the app's own
 * schemes are honoured, and only its two auth landing paths:
 *
 * - `auth/callback`: the sign-in handoff returns here with a one-time token.
 * - `auth/signed-out`: the web sign-out returns here with nothing; the app
 *   ignores the link, it only needs the browser session to close.
 */
export type MobileRedirectKind = 'callback' | 'signed-out';

const SIGN_OUT_SCHEMES = new Set(['alga', 'exp', 'https']);

const HTTPS_CALLBACK_HOSTS: ReadonlySet<string> = new Set<string>();
const CALLBACK_URI = /^(exp|https):\/\/(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::([0-9]+))?(\/[^?#]*)$/;
const HOST_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

function validateSignInRedirectUri(raw: string): URL | null {
  if (raw === 'alga://auth/callback') return new URL(raw);

  // Match the raw path and authority before URL parsing can normalize them.
  const parts = CALLBACK_URI.exec(raw);
  if (!parts) return null;
  const [, scheme, host, port, path] = parts;
  if (path !== (scheme === 'exp' ? '/--/auth/callback' : '/auth/callback')) return null;
  if (port && Number(port) === 0) return null;

  if (!host.startsWith('[')) {
    const domain = host.endsWith('.') ? host.slice(0, -1) : host;
    if (domain.length > 253 || !domain.split('.').every((label) => HOST_LABEL.test(label))) return null;
  }

  // The HTTPS parser validates IP addresses and ports. Expo uses an opaque host.
  const parsedAuthority = new URL(`https://${host}${port ? `:${port}` : ''}`);
  if (scheme === 'https' && !HTTPS_CALLBACK_HOSTS.has(parsedAuthority.hostname)) return null;

  return new URL(raw);
}

export function validateMobileRedirectUri(raw: string, kind: MobileRedirectKind): URL | null {
  try {
    if (kind === 'callback') return validateSignInRedirectUri(raw);

    const url = new URL(raw);
    const scheme = url.protocol.replace(':', '').toLowerCase();
    if (!SIGN_OUT_SCHEMES.has(scheme)) return null;

    const matches =
      (url.host === 'auth' && url.pathname === '/signed-out') || url.pathname.endsWith('/auth/signed-out');
    return matches ? url : null;
  } catch {
    return null;
  }
}
