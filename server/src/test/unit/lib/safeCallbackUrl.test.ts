import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  host: 'algapsa.com',
  domains: {} as Record<string, { tenant: string }>,
}));

vi.mock('next/headers.js', () => ({
  headers: async () => new Headers({ host: state.host }),
}));

vi.mock('@alga-psa/auth/lib/portalDomainTenant', () => ({
  // Active records only, like the real lookup.
  resolveActivePortalDomain: async (host: string, accept: (record: { tenant: string }) => boolean) => {
    const record = state.domains[host];
    return record && accept(record) ? record : null;
  },
}));

const { resolveSafeCallbackUrl } = await import('@/lib/auth/safeCallbackUrl');

const options = { fallback: '/client-portal/dashboard', tenant: 'tenant-acme' };

describe('resolveSafeCallbackUrl', () => {
  beforeEach(() => {
    state.host = 'algapsa.com';
    state.domains = {
      'support.acme.test': { tenant: 'tenant-acme' },
      'support.other.test': { tenant: 'tenant-other' },
    };
    vi.stubEnv('NEXTAUTH_URL', 'https://algapsa.com');
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://public.algapsa.test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['/client-portal/tickets?id=1&tab=a#notes', '/msp/profile?tab=single-sign-on&linked=1'])(
    'keeps the app path %s',
    async (path) => {
      await expect(resolveSafeCallbackUrl(path, options)).resolves.toBe(path);
    }
  );

  it.each(['http', 'https'])("returns to the tenant's own custom domain over %s", async (scheme) => {
    const url = `${scheme}://support.acme.test/client-portal/tickets?id=1`;
    await expect(resolveSafeCallbackUrl(url, options)).resolves.toBe(url);
  });

  it('keeps an absolute URL on the visited host as a path', async () => {
    // The mobile app sends its handoff URL absolute.
    await expect(
      resolveSafeCallbackUrl(
        'https://algapsa.com/auth/mobile/handoff?redirect=alga%3A%2F%2Fauth%2Fcallback&state=s',
        options
      )
    ).resolves.toBe('/auth/mobile/handoff?redirect=alga%3A%2F%2Fauth%2Fcallback&state=s');
  });

  it('keeps an absolute URL on a configured origin when the visited host differs', async () => {
    state.host = 'internal.upstream:3000';
    for (const url of [
      'https://algapsa.com/api/mcp/oauth/authorize?client_id=c',
      'https://public.algapsa.test/api/mcp/oauth/authorize?client_id=c',
    ]) {
      await expect(resolveSafeCallbackUrl(url, options)).resolves.toBe(url);
    }
  });

  it.each([
    undefined,
    null,
    '',
    '   ',
    'not a url',
    'https://unregistered.test/client-portal/dashboard',
    'https://support.acme.test.unregistered.test/client-portal/dashboard',
    'https://algapsa.com.unregistered.test/',
    'https://support.other.test/client-portal/dashboard',
    'https://algapsa.com@unregistered.test/',
    'https://someone@support.acme.test/',
    '//unregistered.test/',
    '/\\unregistered.test/',
    '/\t/unregistered.test/',
    '/.//unregistered.test/',
    'ftp://support.acme.test/',
    'custom://support.acme.test/client-portal/dashboard',
  ])('falls back for %j', async (value) => {
    await expect(resolveSafeCallbackUrl(value, options)).resolves.toBe(options.fallback);
  });

  it('honours no custom domain when the session has no tenant', async () => {
    await expect(
      resolveSafeCallbackUrl('https://support.acme.test/', { fallback: '/msp/dashboard' })
    ).resolves.toBe('/msp/dashboard');
  });
});
