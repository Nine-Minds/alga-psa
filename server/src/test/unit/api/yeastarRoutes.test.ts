import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/telephony/yeastarRouteDeps', () => ({
  buildYeastarRouteDeps: () => ({
    resolveTenantSlug: async () => null,
    checkRateLimit: async () => true,
    getProviderAvailability: async () => ({ enabled: true }),
    enqueueCanonicalCall: async () => undefined,
    enqueueCallEvent: async () => undefined,
    enqueueExtensionRefresh: async () => undefined,
  }),
}));

const ROUTE_FILE = path.resolve(
  __dirname,
  '../../../app/api/telephony/yeastar/[tenantSlug]/events/route.ts',
);
const DEPS_FILE = path.resolve(__dirname, '../../../lib/telephony/yeastarRouteDeps.ts');
const MIDDLEWARE_FILE = path.resolve(__dirname, '../../../middleware.ts');

function params(tenantSlug: string) {
  return { params: Promise.resolve({ tenantSlug }) };
}

describe('Yeastar webhook route', () => {
  const originalEdition = process.env.EDITION;
  const originalPublicEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    vi.resetModules();
    delete process.env.EDITION;
    delete process.env.NEXT_PUBLIC_EDITION;
  });

  afterEach(() => {
    if (originalEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = originalEdition;
    if (originalPublicEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
    else process.env.NEXT_PUBLIC_EDITION = originalPublicEdition;
  });

  it('T005: the route file imports the EE server entry, the CE stub and the deps builder', () => {
    const source = fs.readFileSync(ROUTE_FILE, 'utf8');
    expect(source).toContain('@alga-psa/ee-yeastar/lib/server');
    expect(source).toContain('_ceStub');
    expect(source).toContain('buildYeastarRouteDeps');
  });

  it('T005/F013: with EDITION unset, POST events answers 501', async () => {
    const mod = await import('@/app/api/telephony/yeastar/[tenantSlug]/events/route');
    const res = await mod.POST(
      new NextRequest('https://example.test/api/telephony/yeastar/abcdef012345/events', {
        method: 'POST',
        body: '{"event":"test"}',
      }),
      params('abcdef012345'),
    );
    expect(res.status).toBe(501);
  });

  it('T005: OPTIONS answers 204 and allows POST', async () => {
    const mod = await import('@/app/api/telephony/yeastar/[tenantSlug]/events/route');
    const res = await mod.OPTIONS();
    expect(res.status).toBe(204);
    expect(res.headers.get('Allow')).toContain('POST');
  });

  it('T005: the deps builder enqueues the three Yeastar job names and gates on the provider', () => {
    const source = fs.readFileSync(DEPS_FILE, 'utf8');
    expect(source).toContain("getTelephonyProviderAvailability('yeastar'");
    expect(source).toContain("scheduleJob('process-telephony-canonical-call'");
    expect(source).toContain("scheduleJob('process-yeastar-call-event'");
    expect(source).toContain("scheduleJob('refresh-yeastar-extensions'");
    expect(source).toContain("'telephony-yeastar'");
  });

  it('F008: the webhook path is allowlisted in middleware, since the PBX carries no session', () => {
    const source = fs.readFileSync(MIDDLEWARE_FILE, 'utf8');
    const entry = source.split('\n').find((line) => line.includes("'/api/telephony/yeastar/'"));
    expect(entry).toBeDefined();
    expect(entry).toMatch(/X-Signature/i);
  });
});
