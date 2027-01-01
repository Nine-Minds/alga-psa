import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server/src/app/api/auth/[...nextauth]/edge-auth', () => ({ auth: (handler: unknown) => handler }));
vi.mock('next/server', async () => ({
  ...await import('next/dist/server/web/spec-extension/request'),
  ...await import('next/dist/server/web/spec-extension/response'),
}));
import middleware from 'server/src/middleware';
import { isSameOriginConsentPost } from '@/lib/mcp/corsPolicy';

const EVIL = 'https://evil.example';

async function run(path: string, init: { method?: string; origin?: string } = {}) {
  const headers: Record<string, string> = {};
  if (init.origin) headers.origin = init.origin;
  const req = Object.assign(
    new NextRequest(`http://localhost:3000${path}`, { method: init.method ?? 'GET', headers }),
    { auth: null },
  );
  return (await (middleware as unknown as (r: typeof req) => Promise<Response>)(req)) as Response;
}

describe('MCP OAuth CORS split (F009; T004, T025)', () => {
  beforeEach(() => {
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3000');
    vi.stubEnv('E2E_AUTH_BYPASS', 'false');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['GET', 'POST'])('authorize %s reflects no Origin and sets no credentialed CORS', async (method) => {
    const res = await run('/api/mcp/oauth/authorize', { method, origin: EVIL });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('authorize preflight carries no Access-Control-Allow-* headers', async () => {
    const res = await run('/api/mcp/oauth/authorize', { method: 'OPTIONS', origin: EVIL });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it.each(['/api/mcp/oauth/token', '/api/mcp/oauth/revoke', '/api/mcp'])(
    '%s keeps an explicit credential-free CORS policy for browser MCP clients',
    async (path) => {
      const res = await run(path, { method: 'POST', origin: 'https://claude.ai' });
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();

      const pre = await run(path, { method: 'OPTIONS', origin: 'https://claude.ai' });
      expect(pre.headers.get('access-control-allow-origin')).toBe('*');
      expect(pre.headers.get('access-control-allow-credentials')).toBeNull();
      expect(pre.headers.get('access-control-allow-methods')).toContain('POST');
      expect(pre.headers.get('access-control-allow-headers')).toContain('Authorization');
    },
  );

  it('other API routes keep the platform-wide allowlist policy', async () => {
    // Platform policy: only allowlisted origins are echoed (see middleware.cors.test.ts); an arbitrary origin is not.
    const refused = await run('/api/v1/tickets', { method: 'OPTIONS', origin: EVIL });
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();
    const allowed = await run('/api/v1/tickets', { method: 'OPTIONS', origin: 'http://localhost:3000' });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
  });
});

describe('consent POST same-origin check (F009, T004)', () => {
  const base = 'https://psa.example.com';
  const req = (h: Record<string, string>) => ({ headers: new Headers(h) });

  it('accepts the same origin, rejects cross-origin and unmarked cross-site posts', () => {
    expect(isSameOriginConsentPost(req({ origin: base }), base)).toBe(true);
    expect(isSameOriginConsentPost(req({ origin: EVIL }), base)).toBe(false);
    expect(isSameOriginConsentPost(req({ origin: 'null' }), base)).toBe(false);
    expect(isSameOriginConsentPost(req({}), base)).toBe(false);
    expect(isSameOriginConsentPost(req({ 'sec-fetch-site': 'cross-site' }), base)).toBe(false);
    expect(isSameOriginConsentPost(req({ 'sec-fetch-site': 'same-origin' }), base)).toBe(true);
  });
});
