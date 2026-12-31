import { beforeEach, describe, expect, it, vi } from 'vitest';

const getPortalDomainByHostnameMock = vi.fn();
const getByCanonicalMock = vi.fn();
const getAdminConnectionMock = vi.fn();
const warn = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: (...args: unknown[]) => getAdminConnectionMock(...args),
}));

vi.mock('./PortalDomainModel', () => ({
  getPortalDomainByHostname: (...args: unknown[]) => getPortalDomainByHostnameMock(...args),
  getActivePortalDomainByCanonicalHost: (...args: unknown[]) => getByCanonicalMock(...args),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: (...args: unknown[]) => warn(...args), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  portalDomainCandidates,
  resolveActivePortalDomain,
  resolveTenantFromPortalDomain,
} from './portalDomainTenant';

const KNEX = { knex: true };

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pd-1',
    tenant: 'tenant-a',
    domain: 'portal.acme.test',
    canonicalHost: 'acme.portal.algapsa.com',
    surface: 'client_portal',
    status: 'active',
    ...overrides,
  };
}

/** Rows keyed by the exact `domain` value the model is asked for. */
function seed(rows: Record<string, ReturnType<typeof record>>) {
  getPortalDomainByHostnameMock.mockImplementation(async (_knex: unknown, host: string) => rows[host] ?? null);
}

beforeEach(() => {
  getPortalDomainByHostnameMock.mockReset().mockResolvedValue(null);
  getByCanonicalMock.mockReset().mockResolvedValue(null);
  getAdminConnectionMock.mockReset().mockResolvedValue(KNEX);
  warn.mockReset();
});

describe('portalDomainCandidates', () => {
  it.each([
    ['portal.acme.test', ['portal.acme.test']],
    ['Portal.ACME.test', ['portal.acme.test']],
    ['  portal.acme.test  ', ['portal.acme.test']],
    ['portal.acme.test:3000', ['portal.acme.test:3000', 'portal.acme.test']],
    ['https://portal.acme.test/client-portal/dashboard?x=1#y', ['portal.acme.test']],
    ['HTTP://portal.acme.test:8080/path', ['portal.acme.test:8080', 'portal.acme.test']],
    ['portal.acme.test.', ['portal.acme.test']],
    ['www.acme.test', ['www.acme.test']],
    ['www.acme.test:3000', ['www.acme.test:3000', 'www.acme.test']],
    ['', []],
    ['   ', []],
    ['https:///path', []],
  ])('%s -> %j', (input, expected) => {
    expect(portalDomainCandidates(input)).toEqual(expected);
  });
});

describe('resolveActivePortalDomain', () => {
  it('returns the active record for a host', async () => {
    seed({ 'portal.acme.test': record() });
    await expect(resolveActivePortalDomain('portal.acme.test')).resolves.toMatchObject({ tenant: 'tenant-a' });
    expect(getPortalDomainByHostnameMock).toHaveBeenCalledWith(KNEX, 'portal.acme.test');
  });

  it('tries host:port before the bare host', async () => {
    seed({ 'portal.acme.test': record({ tenant: 'bare' }) });
    await expect(resolveActivePortalDomain('portal.acme.test:3000')).resolves.toMatchObject({ tenant: 'bare' });
    expect(getPortalDomainByHostnameMock.mock.calls.map((c) => c[1])).toEqual([
      'portal.acme.test:3000',
      'portal.acme.test',
    ]);

    seed({
      'portal.acme.test:3000': record({ tenant: 'with-port' }),
      'portal.acme.test': record({ tenant: 'bare' }),
    });
    await expect(resolveActivePortalDomain('portal.acme.test:3000')).resolves.toMatchObject({
      tenant: 'with-port',
    });
  });

  it('resolves an uppercase, scheme-prefixed, trailing-dot host with a path', async () => {
    seed({ 'portal.acme.test': record() });
    await expect(resolveActivePortalDomain('HTTPS://Portal.Acme.test./client-portal/signin')).resolves.toMatchObject({
      tenant: 'tenant-a',
    });
  });

  it('does not strip www.: only the domain as registered resolves', async () => {
    seed({ 'acme.test': record({ tenant: 'bare' }) });
    await expect(resolveActivePortalDomain('www.acme.test')).resolves.toBeNull();

    seed({ 'www.acme.test': record({ tenant: 'literal-www' }) });
    await expect(resolveActivePortalDomain('www.acme.test')).resolves.toMatchObject({ tenant: 'literal-www' });
  });

  /** Canonical lookup with the semantics the model has: exact equality on the stored host. */
  function seedCanonical(rows: Record<string, ReturnType<typeof record>>) {
    getByCanonicalMock.mockImplementation(async (_knex: unknown, host: string) => rows[host] ?? null);
  }

  it('resolves a platform-issued canonical host by exact match, port and case aside', async () => {
    seedCanonical({ 'acme.portal.algapsa.com': record({ tenant: 'canon' }) });
    await expect(resolveActivePortalDomain('Acme.portal.algapsa.com:443')).resolves.toMatchObject({
      tenant: 'canon',
    });
    expect(getByCanonicalMock).toHaveBeenCalledWith(KNEX, 'acme.portal.algapsa.com');
  });

  it.each([
    'acme.portal.9minds.ai.evil.com',
    'acme.portal.algapsa.com.evil.net',
    'https://acme.portal.algapsa.com.evil.net/x',
    'evil.portal.algapsa.com',
    'acme.portal.algapsa.com.',
  ])('does not resolve lookalike or unknown canonical host %s to a tenant', async (host) => {
    seedCanonical({ 'acme.portal.algapsa.com': record({ tenant: 'canon' }), 'acme.portal.9minds.ai': record() });
    const result = await resolveTenantFromPortalDomain(host);
    // Only the trailing-dot form is the same host; every lookalike must miss.
    expect(result).toBe(host === 'acme.portal.algapsa.com.' ? 'canon' : null);
  });

  it('never queries the canonical form for hosts that are not <prefix>.portal.<base>', async () => {
    await resolveActivePortalDomain('portal.acme.test');
    await resolveActivePortalDomain('acme.algapsa.com');
    expect(getByCanonicalMock).not.toHaveBeenCalled();
  });

  it('prefers a matching domain row over the canonical lookup', async () => {
    seed({ 'acme.portal.algapsa.com': record({ tenant: 'by-domain' }) });
    getByCanonicalMock.mockResolvedValue(record({ tenant: 'canon' }));
    await expect(resolveActivePortalDomain('acme.portal.algapsa.com')).resolves.toMatchObject({
      tenant: 'by-domain',
    });
    expect(getByCanonicalMock).not.toHaveBeenCalled();
  });

  it('ignores an inactive row', async () => {
    seed({ 'portal.acme.test': record({ status: 'pending_dns' }) });
    await expect(resolveActivePortalDomain('portal.acme.test')).resolves.toBeNull();
  });

  it('applies the accept predicate per candidate, so a rejected record does not shadow a later one', async () => {
    seed({
      'portal.acme.test:3000': record({ tenant: 'other' }),
      'portal.acme.test': record({ tenant: 'tenant-a' }),
    });
    await expect(
      resolveActivePortalDomain('portal.acme.test:3000', (r) => r.tenant === 'tenant-a')
    ).resolves.toMatchObject({ tenant: 'tenant-a' });
    await expect(resolveActivePortalDomain('portal.acme.test:3000', () => false)).resolves.toBeNull();
  });

  it('returns null for an empty host without touching the database', async () => {
    await expect(resolveActivePortalDomain('  ')).resolves.toBeNull();
    expect(getAdminConnectionMock).not.toHaveBeenCalled();
  });

  it('returns null and warns when the lookup fails', async () => {
    getPortalDomainByHostnameMock.mockRejectedValue(new Error('db down'));
    await expect(resolveActivePortalDomain('portal.acme.test')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to resolve portal domain'),
      expect.objectContaining({ portalDomain: 'portal.acme.test', error: 'db down' })
    );
  });

  it('returns null and warns when the connection fails', async () => {
    getAdminConnectionMock.mockRejectedValue(new Error('no pool'));
    await expect(resolveActivePortalDomain('portal.acme.test')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('resolveTenantFromPortalDomain', () => {
  it('projects the tenant of the active record', async () => {
    seed({ 'portal.acme.test': record({ tenant: 'tenant-z' }) });
    await expect(resolveTenantFromPortalDomain('portal.acme.test')).resolves.toBe('tenant-z');
  });

  it('is null when nothing resolves, never undefined', async () => {
    await expect(resolveTenantFromPortalDomain('portal.acme.test')).resolves.toBeNull();
  });

  it('is null and warns on a database error', async () => {
    getAdminConnectionMock.mockRejectedValue(new Error('boom'));
    await expect(resolveTenantFromPortalDomain('portal.acme.test')).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});
