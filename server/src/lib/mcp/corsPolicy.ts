/**
 * CORS policy split for the MCP OAuth surface (F009, T004/T025). Edge-safe: pure functions only.
 *
 * - authorize GET/POST is a cookie-authenticated consent surface: same-origin only. No
 *   Access-Control-* headers at all, not even on preflight, so a cross-origin page cannot read it
 *   or drive a credentialed request through CORS.
 * - token / revoke / the MCP resource endpoint are called by browser-based MCP clients with PKCE or
 *   bearer credentials, never with the Alga session cookie. They get an explicit, credential-free
 *   policy: any origin, no Allow-Credentials, fixed methods and headers.
 * - everything else keeps the platform-wide policy.
 */
export const MCP_AUTHORIZE_PATH = '/api/mcp/oauth/authorize';

const MCP_BROWSER_CLIENT_PATHS = new Set([
  '/api/mcp',
  '/api/mcp/oauth/token',
  '/api/mcp/oauth/revoke',
]);

function normalize(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

export function isMcpAuthorizePath(pathname: string): boolean {
  return normalize(pathname) === MCP_AUTHORIZE_PATH;
}

export function isMcpBrowserClientPath(pathname: string): boolean {
  return MCP_BROWSER_CLIENT_PATHS.has(normalize(pathname));
}

export const MCP_BROWSER_CLIENT_ALLOWED_METHODS = 'GET,POST,DELETE,OPTIONS';
export const MCP_BROWSER_CLIENT_ALLOWED_HEADERS =
  'Content-Type,Authorization,X-API-Key,Mcp-Session-Id,MCP-Protocol-Version,Last-Event-ID';
export const MCP_BROWSER_CLIENT_EXPOSED_HEADERS = 'WWW-Authenticate,Mcp-Session-Id';

export function applyMcpBrowserClientCors<T extends { headers: Headers }>(response: T): T {
  response.headers.set('Access-Control-Allow-Origin', '*');
  response.headers.delete('Access-Control-Allow-Credentials');
  response.headers.set('Access-Control-Expose-Headers', MCP_BROWSER_CLIENT_EXPOSED_HEADERS);
  return response;
}

export function applyMcpBrowserClientPreflightHeaders<T extends { headers: Headers }>(response: T): T {
  applyMcpBrowserClientCors(response);
  response.headers.set('Access-Control-Allow-Methods', MCP_BROWSER_CLIENT_ALLOWED_METHODS);
  response.headers.set('Access-Control-Allow-Headers', MCP_BROWSER_CLIENT_ALLOWED_HEADERS);
  response.headers.set('Access-Control-Max-Age', '86400');
  return response;
}

/**
 * Origin validation for the consent POST. Browsers always send Origin on form POSTs; when it is
 * absent (privacy tooling) fall back to Sec-Fetch-Site and reject anything but same-origin.
 */
export function isSameOriginConsentPost(req: { headers: Headers }, publicBase: string): boolean {
  let expected: string;
  try {
    expected = new URL(publicBase).origin;
  } catch {
    return false;
  }
  const origin = req.headers.get('origin');
  if (origin) return origin === expected;
  const fetchSite = req.headers.get('sec-fetch-site');
  return fetchSite === 'same-origin';
}
