import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { decode } from '@auth/core/jwt';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * T002-T005 (alga-2026-0002996), against a real Postgres (the suite database that
 * createTestDbConnection bootstraps from the repo migrations). Tenant, user, portal_domains and
 * portal_domain_session_otts rows are real; the only fakes are the HTTP response shell, the
 * DNS resolver and analytics. Run: see the header of the T001 Playwright spec for T001 and
 * `TEST_DB_NAME=... DB_HOST=... DB_PORT=... npx vitest run <this file>` for this one.
 */

const SECRET = 'portal-domain-handoff-integration-secret';
const CANONICAL = 'https://canonical.alga.test';

const http = vi.hoisted(() => ({ cookies: [] as any[] }));

// The shared test setup stubs @alga-psa/auth; this suite needs the real OTT/session code.
vi.unmock('@alga-psa/auth');
vi.mock('next/server', () => ({
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
      cookies: { set: (cookie: any) => http.cookies.push(cookie) },
    }),
  },
}));
vi.mock('next/headers.js', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('node:dns', () => ({ promises: { resolveCname: vi.fn() } }));
vi.mock('server/src/lib/analytics/posthog', () => ({ analytics: { capture: vi.fn() } }));
vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

const describeDb = await describeWithDb();

describeDb('portal-domain handoff and exchange against Postgres (T002-T005)', () => {
  let db: Knex;
  let computeVanityRedirect: typeof import('../../../../packages/auth/src/lib/portalDomainHandoff').computeVanityRedirect;
  let POST: typeof import('../../app/api/auth/domain-session/route').POST;
  let mintSessionToken: typeof import('../../../../packages/auth/src/lib/sessionTokenMinting').mintSessionToken;
  let loadSessionUser: typeof import('../../../../packages/auth/src/lib/sessionTokenMinting').loadSessionUser;
  let getSessionCookieConfig: typeof import('../../../../packages/auth/src/lib/session').getSessionCookieConfig;

  const suffix = uuidv4().slice(0, 8);
  const hostOf = (name: string) => `${name}-${suffix}.handoff.test`;

  // tenantA: 'both' domain, internal + client users. tenantB: another tenant's 'both' domain.
  // tenantC: client_portal-only domain. tenantD: MSP domain that is not active.
  const t: Record<'A' | 'B' | 'C' | 'D', { tenant: string; domain: string; domainId: string; tech: string; client: string }> = {} as any;

  async function seedTenant(key: 'A' | 'B' | 'C' | 'D', surface: string, status: string) {
    const tenant = await createTenant(db, `Handoff ${key} ${suffix}`);
    const tech = await createUser(db, tenant, { user_type: 'internal', first_name: 'Tess', last_name: 'Tech' });
    const client = await createUser(db, tenant, { user_type: 'client' });
    const domain = hostOf(key.toLowerCase());
    const [row] = await tenantDb(db, tenant).table('portal_domains').insert({
      tenant,
      domain,
      canonical_host: `${tenant.slice(0, 8)}.canonical.alga.test`,
      surface,
      status,
      verification_details: {},
    }).returning('id');
    t[key] = { tenant, domain, domainId: row.id, tech, client };
  }

  const otts = (tenant: string) => tenantDb(db, tenant).table('portal_domain_session_otts');
  const sessions = (tenant: string, userId: string) => tenantDb(db, tenant).table('sessions').where({ user_id: userId });
  const tokenFor = (key: 'A' | 'B' | 'C' | 'D', who: 'tech' | 'client', extra: Record<string, unknown> = {}) => ({
    id: t[key][who],
    tenant: t[key].tenant,
    user_type: who === 'tech' ? 'internal' : 'client',
    login_method: 'google',
    ...extra,
  });
  const handoff = (key: 'A' | 'B' | 'C' | 'D', who: 'tech' | 'client', url: string, extra: Record<string, unknown> = {}) =>
    computeVanityRedirect({ url, baseUrl: CANONICAL, token: tokenFor(key, who, extra) });
  const hashOf = (ott: string) => createHash('sha256').update(ott).digest('hex');
  const countOtts = async (key: 'A' | 'B' | 'C' | 'D') =>
    Number((await otts(t[key].tenant).count<{ count: string }[]>('* as count'))[0].count);
  const ottFromUrl = (url: string) => new URL(url).searchParams.get('ott')!;

  function exchange(host: string, body: Record<string, unknown>) {
    return POST(new Request(`https://${host}/api/auth/domain-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', host, 'user-agent': 'Mozilla/5.0 handoff integration', 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify(body),
    }));
  }

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = SECRET;
    process.env.PORTAL_DOMAIN_DNS_CHECK = 'false';
    db = await createTestDbConnection();
    ({ computeVanityRedirect } = await import('../../../../packages/auth/src/lib/portalDomainHandoff'));
    ({ POST } = await import('../../app/api/auth/domain-session/route'));
    ({ mintSessionToken, loadSessionUser } = await import('../../../../packages/auth/src/lib/sessionTokenMinting'));
    ({ getSessionCookieConfig } = await import('../../../../packages/auth/src/lib/session'));

    await seedTenant('A', 'both', 'active');
    await seedTenant('B', 'both', 'active');
    await seedTenant('C', 'client_portal', 'active');
    await seedTenant('D', 'msp', 'pending_dns');
    await db('tenant_addons').insert({ tenant: t.A.tenant, addon_key: 'ai_assistant' });
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  beforeEach(() => {
    http.cookies = [];
  });

  describe('T002: issuing the handoff', () => {
    it('writes an OTT row recording the surface and returns the custom host handoff URL', async () => {
      const before = await countOtts('A');
      const url = await handoff('A', 'tech', `https://${t.A.domain}/msp/tickets?view=mine`);

      expect(url).not.toBeNull();
      const parsed = new URL(url!);
      expect(parsed.host).toBe(t.A.domain);
      expect(parsed.pathname).toBe('/auth/handoff');
      expect(parsed.searchParams.get('return')).toBe('/msp/tickets?view=mine');

      const rows = await otts(t.A.tenant).where({ portal_domain_id: t.A.domainId, token_hash: hashOf(ottFromUrl(url!)) });
      expect(rows).toHaveLength(1);
      expect(await countOtts('A')).toBe(before + 1);
      expect(rows[0].consumed_at).toBeNull();
      expect(rows[0].metadata).toMatchObject({
        surface: 'msp',
        targetDomain: t.A.domain,
        returnPath: '/msp/tickets?view=mine',
        loginMethod: 'google',
      });
      // Only the token's hash is stored.
      expect(rows[0].token_hash).not.toBe(ottFromUrl(url!));
    });

    it('records the issuing token\'s tracked session id so the exchange can adopt it', async () => {
      const url = await handoff('A', 'tech', `https://${t.A.domain}/msp/dashboard`, { session_id: 'sess-existing' });
      expect(url).not.toBeNull();
      const [row] = await otts(t.A.tenant).where({ token_hash: hashOf(ottFromUrl(url!)) });
      expect(row.metadata.sessionId).toBe('sess-existing');
    });
  });

  describe('T003: issuing guards', () => {
    it('issues nothing for another tenant\'s domain', async () => {
      const beforeA = await countOtts('A');
      const beforeB = await countOtts('B');
      expect(await handoff('A', 'tech', `https://${t.B.domain}/msp/dashboard`)).toBeNull();
      expect(await countOtts('A')).toBe(beforeA);
      expect(await countOtts('B')).toBe(beforeB);
    });

    it('issues nothing for a domain that is not active', async () => {
      const before = await countOtts('D');
      expect(await handoff('D', 'tech', `https://${t.D.domain}/msp/dashboard`)).toBeNull();
      expect(await countOtts('D')).toBe(before);
    });

    it('issues nothing for an /msp return path on a client_portal-only domain', async () => {
      const before = await countOtts('C');
      expect(await handoff('C', 'tech', `https://${t.C.domain}/msp/dashboard`)).toBeNull();
      expect(await countOtts('C')).toBe(before);
    });

    it('still hands a client user off to the client_portal domain', async () => {
      const url = await handoff('C', 'client', '/client-portal/dashboard');
      expect(url).not.toBeNull();
      expect(new URL(url!).host).toBe(t.C.domain);
      const rows = await otts(t.C.tenant).where({ token_hash: hashOf(ottFromUrl(url!)) });
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata).toMatchObject({ surface: 'client_portal', returnPath: '/client-portal/dashboard' });
    });
  });

  describe('T004: exchange', () => {
    // Time-derived claims differ between two mints a moment apart; everything else must match.
    const TIME_CLAIMS = ['auth_issued_at', 'last_plan_check', 'iat', 'exp', 'jti'];
    const withoutTime = (token: Record<string, unknown>) => {
      const copy = { ...token };
      for (const claim of TIME_CLAIMS) delete copy[claim];
      return copy;
    };

    it('consumes the OTT once and sets a cookie equal to a direct-sign-in mint, creating exactly one session', async () => {
      const url = await handoff('A', 'tech', `https://${t.A.domain}/msp/tickets`);
      const ott = ottFromUrl(url!);
      const sessionsBefore = await sessions(t.A.tenant, t.A.tech);

      const response = await exchange(t.A.domain, { ott, returnPath: '/msp/tickets' });
      expect(response.status).toBe(200);
      expect((await response.json()).redirectTo).toBe('/msp/tickets');

      // The OTT row is consumed in the database.
      const [row] = await otts(t.A.tenant).where({ token_hash: hashOf(ott) });
      expect(row.consumed_at).not.toBeNull();

      // Exactly one tracked session was created for the exchange.
      const sessionsAfter = await sessions(t.A.tenant, t.A.tech);
      expect(sessionsAfter.length - sessionsBefore.length).toBe(1);

      expect(http.cookies).toHaveLength(1);
      const exchanged = await decode({ token: http.cookies[0].value, secret: SECRET, salt: getSessionCookieConfig().name });
      expect(exchanged).not.toBeNull();

      const newSession = sessionsAfter.find((s: any) => !sessionsBefore.some((b: any) => b.session_id === s.session_id));
      expect(exchanged!.session_id).toBe(newSession.session_id);

      // What a direct sign-in mints for this user (the jwt callback calls this function).
      const user = await loadSessionUser(t.A.tenant, t.A.tech);
      const direct = await mintSessionToken({ token: {}, user: user!, loginMethod: 'google', sessionId: newSession.session_id });
      expect(withoutTime(exchanged as Record<string, unknown>)).toEqual(withoutTime(direct));
      expect(exchanged).toMatchObject({
        id: t.A.tech,
        tenant: t.A.tenant,
        user_type: 'internal',
        plan: 'pro',
        product_code: 'psa',
        addons: ['ai_assistant'],
        login_method: 'google',
      });
      expect(typeof (exchanged as any).last_plan_check).toBe('number');
    });

    it('fails a second exchange of the same OTT and sets no second cookie or session', async () => {
      const url = await handoff('A', 'tech', `https://${t.A.domain}/msp/dashboard`);
      const ott = ottFromUrl(url!);
      expect((await exchange(t.A.domain, { ott })).status).toBe(200);
      expect((await otts(t.A.tenant).where({ token_hash: hashOf(ott) }))[0].consumed_at).not.toBeNull();
      const sessionsAfterFirst = (await sessions(t.A.tenant, t.A.tech)).length;

      const second = await exchange(t.A.domain, { ott });
      expect(second.status).toBe(400);
      expect((await second.json()).error).toBe('invalid_or_expired');
      expect(http.cookies).toHaveLength(1);
      expect((await sessions(t.A.tenant, t.A.tech)).length).toBe(sessionsAfterFirst);
    });

    it('redirects to the MSP return path, defaulting to /msp/dashboard', async () => {
      const withPath = await handoff('A', 'tech', `https://${t.A.domain}/msp/projects`);
      expect((await (await exchange(t.A.domain, { ott: ottFromUrl(withPath!) })).json()).redirectTo).toBe('/msp/projects');
    });

    it('adopts the tracked session the OTT carries instead of creating a second one (client portal)', async () => {
      const existing = await tenantDb(db, t.C.tenant).table('sessions').insert({
        tenant: t.C.tenant,
        user_id: t.C.client,
        ip_address: '203.0.113.1',
        user_agent: 'canonical-host browser',
        device_fingerprint: 'fp',
        device_name: 'Chrome',
        device_type: 'desktop',
        expires_at: new Date(Date.now() + 3600_000),
        login_method: 'google',
      }).returning('session_id');
      const existingId = existing[0].session_id;
      const before = (await sessions(t.C.tenant, t.C.client)).length;

      const url = await handoff('C', 'client', '/client-portal/dashboard', { session_id: existingId });
      const response = await exchange(t.C.domain, { ott: ottFromUrl(url!) });

      expect(response.status).toBe(200);
      expect((await sessions(t.C.tenant, t.C.client)).length).toBe(before);
      const cookie = await decode({ token: http.cookies[0].value, secret: SECRET, salt: getSessionCookieConfig().name });
      expect(cookie!.session_id).toBe(existingId);
    });
  });

  describe('T005: exchange guards', () => {
    it('refuses an OTT issued for another tenant\'s domain and mints nothing', async () => {
      const url = await handoff('B', 'tech', `https://${t.B.domain}/msp/dashboard`);
      const sessionsBefore = (await sessions(t.B.tenant, t.B.tech)).length;

      // Presented on tenant A's domain.
      const response = await exchange(t.A.domain, { ott: ottFromUrl(url!) });

      expect(response.status).toBe(400);
      expect(http.cookies).toHaveLength(0);
      expect((await sessions(t.B.tenant, t.B.tech)).length).toBe(sessionsBefore);
    });

    it('refuses an /msp return path on a client_portal-only domain', async () => {
      const url = await handoff('C', 'client', '/client-portal/dashboard');
      const response = await exchange(t.C.domain, { ott: ottFromUrl(url!), returnPath: '/msp/dashboard' });

      expect(response.status).toBe(403);
      expect((await response.json()).error).toBe('surface_not_served');
      expect(http.cookies).toHaveLength(0);
    });
  });

  // Finding 3 groundwork: the jwt callback was refactored onto mintSessionToken, so a credentials
  // sign-in must still yield the plan/session claims. (The live password sign-in on both hosts is
  // checked in Prepare Human Review.)
  describe('NextAuth jwt callback: credentials sign-in', () => {
    it('mints plan, product_code, addons, session_id and login_method=credentials, with one tracked session', async () => {
      const { buildAuthOptions } = await import('../../../../packages/auth/src/lib/nextAuthOptions');
      const options = await buildAuthOptions();
      const user = await loadSessionUser(t.A.tenant, t.A.tech);
      const before = (await sessions(t.A.tenant, t.A.tech)).length;

      // The user object the credentials `authorize()` returns carries loginMethod='credentials'.
      const token = await options.callbacks.jwt({ token: {}, user: { ...user!, loginMethod: 'credentials' } });

      expect(token).toMatchObject({
        id: t.A.tech,
        tenant: t.A.tenant,
        user_type: 'internal',
        plan: 'pro',
        product_code: 'psa',
        addons: ['ai_assistant'],
        login_method: 'credentials',
      });
      expect(typeof token.session_id).toBe('string');
      const after = await sessions(t.A.tenant, t.A.tech);
      expect(after.length - before).toBe(1);
      expect(after.find((row: any) => row.session_id === token.session_id)?.login_method).toBe('credentials');
    });
  });
});
