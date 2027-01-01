import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// CORS origin checks for the direct `/api/ext` gateway route. (Mock seams copied from the boundary test.)
// Original header: The route consumes
// the canonical assertAccess, the shared execution audit, and the active-state
// install hydration; all external seams are mocked so the ordering (audit
// before hydration, hydration before dispatch) and terminal audit outcomes can
// be asserted without a runner.
const mocks = vi.hoisted(() => {
  class AccessError extends Error {
    code: string;
    status: number;
    retryAfterSeconds?: number;
    constructor(code: string, status: number, message: string, retryAfterSeconds?: number) {
      super(message);
      this.name = 'ExtensionGatewayAccessError';
      this.code = code;
      this.status = status;
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
  class TenantAuthError extends Error {
    code: string;
    status: number;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'TenantAuthError';
      this.code = code;
      this.status = code === 'tenant_mismatch' ? 403 : 401;
    }
  }
  return {
    assertSessionProductAccess: vi.fn(),
    getTenantFromSessionAuth: vi.fn(),
    assertAccess: vi.fn(),
    startExtensionExecution: vi.fn(),
    finishExtensionExecution: vi.fn(),
    getTenantInstall: vi.fn(),
    resolveVersion: vi.fn(),
    getCurrentUser: vi.fn(),
    createTenantKnex: vi.fn(),
    tenantDb: vi.fn(),
    getInstallConfig: vi.fn(),
    AccessError,
    TenantAuthError,
  };
});

vi.mock('@/lib/api/standaloneProductGuards', () => ({
  assertSessionProductAccess: mocks.assertSessionProductAccess,
}));

vi.mock('server/src/lib/extensions/gateway/auth', () => ({
  getTenantFromSessionAuth: mocks.getTenantFromSessionAuth,
  assertAccess: mocks.assertAccess,
  ExtensionGatewayAccessError: mocks.AccessError,
  TenantAuthError: mocks.TenantAuthError,
}));

vi.mock('server/src/lib/extensions/gateway/executionAudit', () => ({
  startExtensionExecution: mocks.startExtensionExecution,
  finishExtensionExecution: mocks.finishExtensionExecution,
}));

vi.mock('server/src/lib/extensions/gateway/registry', () => ({
  getTenantInstall: mocks.getTenantInstall,
  resolveVersion: mocks.resolveVersion,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: mocks.getCurrentUser,
}));

vi.mock('server/src/lib/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: mocks.tenantDb,
}));

vi.mock('@enterprise/lib/extensions/installConfig', () => ({
  getInstallConfig: mocks.getInstallConfig,
}));


const APP = 'https://app.example.com';
const RUNNER = 'https://runner.example.net';
const GATEWAY_EXTRA = 'https://partner.example.org';
const EVIL = 'https://evil.example';
const extensionId = 'publisher.agreements';

describe('/api/ext route CORS origin allowlist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('EDITION', 'ee');
    vi.stubEnv('RUNNER_BASE_URL', 'http://runner.test');
    vi.stubEnv('NEXTAUTH_URL', APP);
    vi.stubEnv('RUNNER_PUBLIC_BASE', `${RUNNER}/`);
    vi.stubEnv('EXT_GATEWAY_ALLOWED_ORIGINS', GATEWAY_EXTRA);
    mocks.assertSessionProductAccess.mockResolvedValue(null);
    mocks.getTenantFromSessionAuth.mockResolvedValue('tenant-1');
    mocks.assertAccess.mockResolvedValue({
      tenantId: 'tenant-1', installId: 'install-1', registryId: 'registry-1', versionId: 'version-1',
      endpoint: { method: 'GET', path: '/tickets', handler: 'handlers.list' },
      principal: { kind: 'msp', userId: 'user-1' },
    });
    mocks.startExtensionExecution.mockResolvedValue('log-1');
    mocks.getCurrentUser.mockResolvedValue({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal', email: 'u@example.com', first_name: 'U', last_name: 'One' } as any);
    mocks.createTenantKnex.mockRejectedValue(new Error('db unavailable'));
    mocks.getInstallConfig.mockResolvedValue({ installId: 'install-1', versionId: 'version-1', contentHash: 'hash', config: {}, providers: ['http'] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function call(method: string, origin: string) {
    const mod = await import('server/src/app/api/ext/[extensionId]/[[...path]]/route');
    const fn = (mod as any)[method];
    const req = new NextRequest(`${APP}/api/ext/${extensionId}/tickets`, { method, headers: { origin } });
    return fn(req, { params: Promise.resolve({ extensionId, path: ['tickets'] }) }) as Promise<Response>;
  }

  it.each([APP, RUNNER, GATEWAY_EXTRA])('honours %s on preflight and GET', async (origin) => {
    vi.spyOn(global, 'fetch').mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ status: 200, body_b64: Buffer.from('ok').toString('base64') }),
      headers: new Headers({ 'content-type': 'application/json' }),
    } as any);
    const pre = await call('OPTIONS', origin);
    expect(pre.headers.get('access-control-allow-origin')).toBe(origin);
    expect(pre.headers.get('access-control-allow-credentials')).toBe('true');
    expect(pre.headers.get('access-control-allow-headers')).toContain('x-idempotency-key');
    const res = await call('GET', origin);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('gives a foreign origin no ACAO or credentials on preflight and GET, and still varies on Origin', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({ status: 200, body_b64: Buffer.from('ok').toString('base64') }),
      headers: new Headers({ 'content-type': 'application/json' }),
    } as any);
    for (const method of ['OPTIONS', 'GET']) {
      const res = await call(method, EVIL);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
      expect(res.headers.get('vary')).toContain('Origin');
    }
  });
});
