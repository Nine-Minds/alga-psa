/**
 * F033: a stored delta link (or a returned @odata.nextLink) is a URL the adapter will request with the
 * stored bearer token, so it must point at the configured Microsoft Graph origin and a delta path
 * under it. Anything else (other host/port/scheme, userinfo, path outside the Graph base) is refused
 * and the bearer is never attached to it.
 */
export function isTrustedGraphDeltaLink(link: unknown, graphBaseUrl: string): boolean {
  if (typeof link !== 'string' || link.length === 0 || link.length > 8192) return false;
  let url: URL;
  let base: URL;
  try {
    base = new URL(graphBaseUrl);
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.origin !== base.origin || base.origin === 'null') return false;
  if (url.username || url.password) return false;
  const basePath = base.pathname.replace(/\/+$/, '');
  const prefix = `${basePath}/me/`;
  if (!url.pathname.startsWith(prefix)) return false;
  if (url.pathname.split('/').some((seg) => seg === '..' || seg === '.')) return false;
  return /\/delta\/?$/.test(url.pathname);
}

/** Request-time guard for the bearer interceptor: relative paths resolve against the base and are safe. */
export function isRequestUrlOnGraphOrigin(requestUrl: string | undefined, graphBaseUrl: string): boolean {
  if (!requestUrl) return true;
  try {
    const base = new URL(graphBaseUrl);
    return new URL(requestUrl, base).origin === base.origin;
  } catch {
    return false;
  }
}
