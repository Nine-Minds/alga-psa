import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import knex, { type Knex } from 'knex';
import { NextRequest } from 'next/server';
import { createClient } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';

const require = createRequire(import.meta.url);
const original = require('../../../../ee/server/migrations/20260627170000_create_mcp_oauth.cjs');
const migration = require('../../../../ee/server/migrations/20270101131318_bound_mcp_oauth_clients.cjs');
const fixture = vi.hoisted(() => ({ session: vi.fn(), fetch: vi.fn() }));

let db: Knex;
let admin: Knex;
let redis: ReturnType<typeof createClient>;

vi.mock('@/lib/db/db', () => ({ getConnection: async () => db }));
vi.mock('@/lib/webhooks/ownerLifecycle', () => ({
  deleteMcpWebhooksForOwner: vi.fn(),
  deleteMcpWebhooksForOwnerOrThrow: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({ getSession: fixture.session }));
vi.mock('@/lib/features', () => ({ isEnterpriseEdition: () => true }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerLocale: async () => 'en',
  getServerTranslation: async () => ({ t: (key: string) => key }),
}));
vi.mock('@product/mcp/entry', async () => ({
  ...await import('@ee/lib/mcp/oauth/authServer'),
  resolvePublicBaseUrl: async () => 'https://psa.example.test',
}));
vi.mock('@/lib/net/safeFetch', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/net/safeFetch')>(),
  safeFetch: fixture.fetch,
}));

import { GET, POST } from '@/app/api/mcp/oauth/authorize/route';
import { CLIENT_CACHE_CAPACITY } from '@ee/lib/mcp/oauth/clients';
import { upsertGrant } from '@ee/lib/mcp/oauth/grants';
import { prepareAuthorize } from '@ee/lib/mcp/oauth/authServer';

const schema = `oauth_test_${randomUUID().replaceAll('-', '')}`;
const tenant = randomUUID();
const userId = randomUUID();
const base = 'https://psa.example.test';
const redirectUri = 'https://client.example.test/callback';
const sourcePrefix = schema.slice(-12).match(/.{4}/g)!.join(':');
const request = (clientId: string, address = 1) => {
  const url = new URL('/api/mcp/oauth/authorize', base);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    code_challenge: 'fixture', code_challenge_method: 'S256',
  }).toString();
  return new NextRequest(url, { headers: { 'x-forwarded-for': `2001:db8:${sourcePrefix}::${address}` } });
};

describe('T009: MCP OAuth on the migrated schema', () => {
  beforeAll(async () => {
    const connection = process.env.TEST_RESOURCE_DB_URL ?? (process.env.CI && process.env.APP_ENV === 'test'
      ? {
          host: process.env.DB_HOST,
          port: Number(process.env.DB_PORT ?? 5432),
          user: process.env.DB_USER_ADMIN,
          password: process.env.DB_PASSWORD_ADMIN,
          database: process.env.TEST_DB_NAME ?? 'test_database',
        }
      : undefined);
    const redisUrl = process.env.TEST_RESOURCE_REDIS_URL ?? (process.env.REAL_REDIS === '1' && process.env.REDIS_HOST
      ? `redis://${process.env.REDIS_HOST}:${process.env.REDIS_PORT ?? '6379'}`
      : undefined);
    if (!connection || !redisUrl) throw new Error('Set TEST_RESOURCE_DB_URL and TEST_RESOURCE_REDIS_URL to isolated test services');
    admin = knex({ client: 'pg', connection });
    if (process.env.TEST_DB_BACKEND === 'citus') await admin.raw('CREATE EXTENSION IF NOT EXISTS citus');
    await admin.schema.createSchema(schema);
    db = knex({ client: 'pg', connection, searchPath: [schema, 'public'], pool: { min: 0, max: 8 } });
    await original.up(db);
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('mcp_oauth_clients', 'expires_at')).toBe(false);
    await migration.up(db);
    if (process.env.TEST_DB_BACKEND === 'citus') {
      const result = await db.raw("SELECT count(*)::int AS entries FROM citus_tables WHERE table_name = 'mcp_oauth_clients'::regclass");
      expect(result.rows[0].entries).toBe(0);
    }
    redis = createClient({ url: redisUrl });
    await redis.connect();
    TokenBucketRateLimiter.resetInstance();
    await TokenBucketRateLimiter.getInstance().initialize(async () => redis);
    vi.stubEnv('NEXTAUTH_SECRET', 'resource-limit-integration-fixture');
    // Resolve the mocked edition seam before parallel route calls.
    await import('@product/mcp/entry');
  }, 30_000);

  afterAll(async () => {
    if (db) await db.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
    if (redis?.isOpen) await redis.quit();
    TokenBucketRateLimiter.resetInstance();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await db('mcp_oauth_grants').delete();
    await db('mcp_oauth_clients').delete();
    fixture.session.mockResolvedValue(null);
    fixture.fetch.mockReset().mockImplementation(async (clientId: string) => ({
      status: 200, headers: new Headers(), bytes: Buffer.from(JSON.stringify({ client_id: clientId, redirect_uris: [redirectUri] })),
    }));
  });

  it('authenticates before GET and POST metadata resolution, then resumes and throttles by source', async () => {
    const client = 'https://client.example.test/metadata';
    const incoming = request(client);
    const login = await GET(incoming);
    expect(login.status).toBe(302);
    expect(new URL(login.headers.get('location')!).searchParams.get('callbackUrl')).toBe(incoming.url);
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(await db('mcp_oauth_clients')).toHaveLength(0);

    fixture.session.mockResolvedValue({ user: { id: userId, tenant } });
    const consent = await GET(request(client));
    expect(consent.status).toBe(200);
    expect(await db('mcp_oauth_clients').where({ client_id: client }).first()).toMatchObject({ client_id: client, expires_at: expect.any(Date) });
    const signedRequest = (await consent.text()).match(/name="signed_request" value="([^"]+)"/)?.[1];
    expect(signedRequest).toBeTruthy();
    await db('mcp_oauth_clients').where({ client_id: client }).update({ expires_at: new Date(0) });
    fixture.session.mockResolvedValue(null);
    const post = new NextRequest(new URL('/api/mcp/oauth/authorize', base), {
      method: 'POST',
      body: new URLSearchParams({ signed_request: signedRequest!, decision: 'approve' }),
    });
    expect((await POST(post)).status).toBe(401);
    expect(fixture.fetch).toHaveBeenCalledOnce();

    fixture.session.mockResolvedValue({ user: { id: userId, tenant } });
    const responses: Response[] = [];
    for (let attempt = 0; attempt < 21; attempt++) responses.push(await GET(request(client)));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(19);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(2);
    expect((await GET(request(client, 2))).status).toBe(200);
  }, 20_000);

  it('serializes concurrent insertions and protects active grants when pruning and at capacity', async () => {
    await db('mcp_oauth_clients').delete();
    fixture.session.mockResolvedValue({ user: { id: userId, tenant } });
    const now = Date.now();
    const protectedId = 'https://client.example.test/protected';
    const expiredId = 'https://client.example.test/expired';
    const rows = Array.from({ length: CLIENT_CACHE_CAPACITY }, (_, i) => ({
      client_id: i === 0 ? protectedId : i === 1 ? expiredId : `https://client.example.test/seed/${i}`,
      last_seen_at: new Date(now - (CLIENT_CACHE_CAPACITY - i) * 1000),
      expires_at: new Date(i < 2 ? now - 1000 : now + 600_000),
      redirect_uris: JSON.stringify([redirectUri]),
    }));
    await db.batchInsert('mcp_oauth_clients', rows, 200);
    await upsertGrant({ tenant, userId, clientId: protectedId });

    const ids = Array.from({ length: 12 }, (_, i) => `https://client.example.test/new/${i}`);
    // Invoke the EE orchestration directly here. The route tests above cover
    // the HTTP adapter and edition seam. These calls contend on the DB lock.
    const plans = await Promise.all(ids.map((id) =>
      prepareAuthorize(base, new URL(request(id, 3).url), `2001:db8:${sourcePrefix}::3`),
    ));
    expect(plans.filter((plan) => plan.kind !== 'consent')).toEqual([]);
    const retained = await db('mcp_oauth_clients').pluck('client_id');
    expect(retained).toHaveLength(CLIENT_CACHE_CAPACITY);
    expect(retained).toEqual(expect.arrayContaining([protectedId, ...ids]));
    expect(retained).not.toContain(expiredId);
    expect(retained).not.toContain(rows[2].client_id);

    await db.batchInsert('mcp_oauth_grants', retained.filter((id) => id !== protectedId)
      .map((client_id) => ({ client_id, tenant, user_id: userId })), 200);
    expect((await GET(request('https://client.example.test/no-space', 4))).status).toBe(400);
    expect(await db('mcp_oauth_clients').pluck('client_id')).toHaveLength(CLIENT_CACHE_CAPACITY);
  }, 20_000);
});
