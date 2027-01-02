import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server/src/app/api/auth/[...nextauth]/edge-auth', () => ({ auth: (handler: unknown) => handler }));
vi.mock('next/server', async () => ({
  ...await import('next/dist/server/web/spec-extension/request'),
  ...await import('next/dist/server/web/spec-extension/response'),
}));
import middleware from 'server/src/middleware';

const CANONICAL = 'https://app.example.com';
const EVIL = 'https://evil.example';

afterEach(() => vi.unstubAllEnvs());

async function run(url: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  vi.stubEnv('NEXTAUTH_URL', CANONICAL);
  const req = Object.assign(new NextRequest(url, init), { auth: null });
  return (middleware as unknown as (req: NextRequest) => Promise<Response>)(req);
}

function expectNoCors(res: Response) {
  expect(res.headers.get('access-control-allow-origin')).toBeNull();
  expect(res.headers.get('access-control-allow-credentials')).toBeNull();
}

describe('credentialed CORS allowlist', () => {
  it('sends no ACAO/credentials to a foreign origin on a session route, and varies on Origin', async () => {
    const res = await run(`${CANONICAL}/api/workflow-definitions`, { headers: { origin: EVIL } });
    expectNoCors(res);
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('fails a foreign preflight closed', async () => {
    const res = await run(`${CANONICAL}/api/workflow-definitions`, {
      method: 'OPTIONS',
      headers: { origin: EVIL, 'access-control-request-method': 'DELETE' },
    });
    expect(res.status).toBe(204);
    expectNoCors(res);
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('echoes the canonical origin with credentials on requests and preflights', async () => {
    const res = await run(`${CANONICAL}/api/workflow-definitions`, { headers: { origin: CANONICAL } });
    expect(res.headers.get('access-control-allow-origin')).toBe(CANONICAL);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    const pre = await run(`${CANONICAL}/api/workflow-definitions`, {
      method: 'OPTIONS',
      headers: { origin: CANONICAL, 'access-control-request-method': 'DELETE' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(CANONICAL);
    expect(pre.headers.get('access-control-allow-credentials')).toBe('true');
    expect(pre.headers.get('access-control-allow-methods')).toContain('DELETE');
  });

  it("allows a request whose Origin equals the request's own (non-canonical) host", async () => {
    const own = 'https://portal.customer.example';
    const res = await run(`${own}/api/workflow-definitions`, { headers: { origin: own, host: 'portal.customer.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBe(own);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('rejects localhost in production but allows it in development', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const prod = await run(`${CANONICAL}/api/workflow-definitions`, { headers: { origin: 'http://localhost:3000' } });
    expectNoCors(prod);
    vi.stubEnv('NODE_ENV', 'development');
    const dev = await run(`${CANONICAL}/api/workflow-definitions`, { headers: { origin: 'http://localhost:3000' } });
    expect(dev.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
  });

  it('sends no ACAO for a server-action POST from a foreign origin', async () => {
    const res = await run(`${CANONICAL}/msp/tickets`, {
      method: 'POST',
      headers: { origin: EVIL, 'next-action': 'abc123' },
    });
    expectNoCors(res);
  });

  it('does not throw on a malformed Origin and sends no ACAO', async () => {
    for (const bad of ['not a url', 'null', 'http://']) {
      const res = await run(`${CANONICAL}/api/workflow-definitions`, { headers: { origin: bad } });
      expectNoCors(res);
    }
    const pre = await run(`${CANONICAL}/api/workflow-definitions`, { method: 'OPTIONS', headers: { origin: 'not a url' } });
    expect(pre.status).toBe(204);
    expectNoCors(pre);
  });

  describe('extension paths', () => {
    const RUNNER = 'https://runner.example.net';
    const GATEWAY_EXTRA = 'https://gateway-partner.example.org';
    const PROXY_EXTRA = 'https://proxy-partner.example.org';
    const stubExt = () => {
      vi.stubEnv('RUNNER_PUBLIC_BASE', `${RUNNER}/`);
      vi.stubEnv('EXT_GATEWAY_ALLOWED_ORIGINS', ` ${GATEWAY_EXTRA}/ , not-a-url`);
      vi.stubEnv('EXT_PROXY_ALLOWED_ORIGINS', PROXY_EXTRA);
    };

    it.each(['/api/ext/publisher.x/tickets', '/api/ext-proxy/publisher.x/tickets'])(
      'honours the runner origin on preflight and GET for %s',
      async (path) => {
        stubExt();
        const pre = await run(`${CANONICAL}${path}`, {
          method: 'OPTIONS',
          headers: { origin: RUNNER, 'access-control-request-method': 'POST' },
        });
        expect(pre.headers.get('access-control-allow-origin')).toBe(RUNNER);
        expect(pre.headers.get('access-control-allow-credentials')).toBe('true');
        const allowHeaders = (pre.headers.get('access-control-allow-headers') ?? '').toLowerCase();
        for (const h of ['content-type', 'x-request-id', 'x-idempotency-key']) expect(allowHeaders).toContain(h);
        const res = await run(`${CANONICAL}${path}`, { headers: { origin: RUNNER } });
        expect(res.headers.get('access-control-allow-origin')).toBe(RUNNER);
        expect(res.headers.get('access-control-allow-credentials')).toBe('true');
      },
    );

    it('honours each configured extra origin only on its own path', async () => {
      stubExt();
      const get = (path: string, origin: string) => run(`${CANONICAL}${path}`, { headers: { origin } });
      expect((await get('/api/ext/p.x/a', GATEWAY_EXTRA)).headers.get('access-control-allow-origin')).toBe(GATEWAY_EXTRA);
      expectNoCors(await get('/api/ext-proxy/p.x/a', GATEWAY_EXTRA));
      expect((await get('/api/ext-proxy/p.x/a', PROXY_EXTRA)).headers.get('access-control-allow-origin')).toBe(PROXY_EXTRA);
      expectNoCors(await get('/api/ext/p.x/a', PROXY_EXTRA));
      expectNoCors(await get('/api/workflow-definitions', GATEWAY_EXTRA));
      expectNoCors(await get('/api/workflow-definitions', PROXY_EXTRA));
    });

    it('refuses the runner origin on non-extension paths, for preflight and GET', async () => {
      stubExt();
      expectNoCors(await run(`${CANONICAL}/api/workflow-definitions`, { headers: { origin: RUNNER } }));
      const pre = await run(`${CANONICAL}/api/workflow-definitions`, {
        method: 'OPTIONS',
        headers: { origin: RUNNER, 'access-control-request-method': 'DELETE' },
      });
      expectNoCors(pre);
      expect(pre.headers.get('access-control-allow-methods')).toBeNull();
    });

    it('refuses a foreign origin on /api/ext preflight and GET even with extension origins configured', async () => {
      stubExt();
      expectNoCors(await run(`${CANONICAL}/api/ext/p.x/a`, { headers: { origin: EVIL } }));
      expectNoCors(await run(`${CANONICAL}/api/ext/p.x/a`, { method: 'OPTIONS', headers: { origin: EVIL } }));
    });

    it('does not throw on the default relative RUNNER_PUBLIC_BASE and adds no origin for it', async () => {
      vi.stubEnv('RUNNER_PUBLIC_BASE', '/runner');
      const res = await run(`${CANONICAL}/api/ext/p.x/a`, { headers: { origin: EVIL } });
      expectNoCors(res);
      const own = await run(`${CANONICAL}/api/ext/p.x/a`, { headers: { origin: CANONICAL } });
      expect(own.headers.get('access-control-allow-origin')).toBe(CANONICAL);
    });
  });

  it('sends no CORS headers at all on the public acceptance decision path', async () => {
    for (const origin of [CANONICAL, EVIL]) {
      const res = await run(`${CANONICAL}/api/accept/${"a".repeat(43)}/decision`, {
        method: 'POST',
        headers: { origin },
      });
      expectNoCors(res);
      const pre = await run(`${CANONICAL}/api/accept/${"a".repeat(43)}/decision`, {
        method: 'OPTIONS',
        headers: { origin },
      });
      expectNoCors(pre);
    }
  });
});
