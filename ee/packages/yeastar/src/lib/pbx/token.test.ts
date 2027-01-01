import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => undefined }) }) }),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => undefined, getTenantSecret: async () => undefined }),
}));
vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://x', prefix: 'alga-psa:' }) }));

import {
  getYeastarAccessToken,
  invalidateYeastarToken,
  refreshYeastarToken,
  requestYeastarToken,
  YeastarTokenError,
  yeastarTokenKey,
  type YeastarTokenStore,
} from './token';

const TENANT = 'tenant-1';
const CREDS = { baseUrl: 'https://pbx.example.com/', clientId: 'app-id', clientSecret: 's3cret' };

class FakeStore implements YeastarTokenStore {
  values = new Map<string, { value: string; ttl: number }>();
  locks = new Set<string>();
  async get(key: string) {
    return this.values.get(key)?.value ?? null;
  }
  async setWithTtl(key: string, value: string, ttl: number) {
    this.values.set(key, { value, ttl });
  }
  async del(key: string) {
    this.values.delete(key);
  }
  async acquireLock(key: string) {
    if (this.locks.has(key)) return false;
    this.locks.add(key);
    return true;
  }
  async releaseLock(key: string) {
    this.locks.delete(key);
  }
}

interface FakeResponse {
  status?: number;
  body: unknown;
}

function tokenFetch(responses: FakeResponse[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift() ?? {
      body: {
        errcode: 0,
        errmsg: 'SUCCESS',
        access_token: `access-${calls.length}`,
        access_token_expire_time: 1800,
        refresh_token: `refresh-${calls.length}`,
        refresh_token_expire_time: 86400,
      },
    };
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return { fetchImpl, calls };
}

function bundleOf(store: FakeStore) {
  return JSON.parse(store.values.get(yeastarTokenKey(TENANT))!.value);
}

describe('Yeastar PBX token', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  it('T003: get_token posts the client id and secret as username/password with a User-Agent', async () => {
    const { fetchImpl, calls } = tokenFetch([]);
    const bundle = await requestYeastarToken(CREDS, fetchImpl as any, 1_000_000);
    expect(bundle.accessToken).toBe('access-1');
    expect(bundle.accessExpiresAt).toBe(1_000_000 + 1800 * 1000);
    expect(bundle.refreshExpiresAt).toBe(1_000_000 + 86400 * 1000);
    expect(calls[0].url).toBe('https://pbx.example.com/openapi/v1.0/get_token');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ username: 'app-id', password: 's3cret' });
    expect((calls[0].init?.headers as any)['user-agent']).toMatch(/AlgaPSA/);
  });

  it('T003: an errcode envelope on HTTP 200 is still a token failure', async () => {
    const { fetchImpl } = tokenFetch([{ body: { errcode: 10003, errmsg: 'FAILURE' } }]);
    await expect(requestYeastarToken(CREDS, fetchImpl as any)).rejects.toBeInstanceOf(YeastarTokenError);
  });

  it('T003: a second caller inside the access TTL is served from the store', async () => {
    const { fetchImpl } = tokenFetch([]);
    // Frozen clock: the stored TTL counts down from the refresh expiry, so a
    // real clock ticking a millisecond between minting and storing would shave
    // a second off it.
    const now = () => 1_000_000;
    const first = await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store, now });
    const second = await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store, now });
    expect(first).toBe(second);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // The entry lives as long as the refresh token, so the refresh path stays available.
    expect(store.values.get(yeastarTokenKey(TENANT))?.ttl).toBe(86400 - 60);
  });

  it('T003: concurrent callers on a cold store produce one token request', async () => {
    const { fetchImpl } = tokenFetch([]);
    const [a, b, c] = await Promise.all([
      getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store }),
      getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store }),
      getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store }),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('T003: an expiring access token is refreshed rather than re-issued', async () => {
    const { fetchImpl, calls } = tokenFetch([]);
    let now = 1_000_000;
    await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store, now: () => now });
    // Inside the safety margin of the 30-minute access token.
    now += 1800 * 1000 - 30_000;
    const refreshed = await getYeastarAccessToken(TENANT, {
      credentials: CREDS,
      fetchImpl: fetchImpl as any,
      store,
      now: () => now,
    });
    expect(calls.map((call) => call.url.split('/').pop())).toEqual(['get_token', 'refresh_token']);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ refresh_token: 'refresh-1' });
    expect(refreshed).toBe('access-2');
    expect(bundleOf(store).refreshToken).toBe('refresh-2');
  });

  it('T003: a rejected refresh token falls back to get_token', async () => {
    const { fetchImpl, calls } = tokenFetch([
      {
        body: {
          errcode: 0,
          access_token: 'access-1',
          access_token_expire_time: 1800,
          refresh_token: 'refresh-1',
          refresh_token_expire_time: 86400,
        },
      },
      { body: { errcode: 10003, errmsg: 'INVALID_REFRESH_TOKEN' } },
      {
        body: {
          errcode: 0,
          access_token: 'access-fresh',
          access_token_expire_time: 1800,
          refresh_token: 'refresh-fresh',
          refresh_token_expire_time: 86400,
        },
      },
    ]);
    let now = 1_000_000;
    await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store, now: () => now });
    now += 1800 * 1000 - 30_000;
    const token = await getYeastarAccessToken(TENANT, {
      credentials: CREDS,
      fetchImpl: fetchImpl as any,
      store,
      now: () => now,
    });
    expect(token).toBe('access-fresh');
    expect(calls.map((call) => call.url.split('/').pop())).toEqual(['get_token', 'refresh_token', 'get_token']);
  });

  it('T003: an expired refresh token skips the refresh call entirely', async () => {
    const { fetchImpl, calls } = tokenFetch([]);
    let now = 1_000_000;
    await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store, now: () => now });
    now += 86400 * 1000 + 1;
    await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store, now: () => now });
    expect(calls.map((call) => call.url.split('/').pop())).toEqual(['get_token', 'get_token']);
  });

  it('T003: force mints a new token and invalidate clears the shared entry', async () => {
    const { fetchImpl } = tokenFetch([]);
    const first = await getYeastarAccessToken(TENANT, { credentials: CREDS, fetchImpl: fetchImpl as any, store });
    const second = await getYeastarAccessToken(TENANT, {
      credentials: CREDS,
      fetchImpl: fetchImpl as any,
      store,
      force: true,
    });
    expect(second).not.toBe(first);
    await invalidateYeastarToken(TENANT, store);
    expect(await store.get(yeastarTokenKey(TENANT))).toBeNull();
  });

  it('T003: missing credentials throw before any network call', async () => {
    const { fetchImpl } = tokenFetch([]);
    await expect(getYeastarAccessToken(TENANT, { fetchImpl: fetchImpl as any, store })).rejects.toBeInstanceOf(
      YeastarTokenError,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('T003: an unreachable PBX reports a null status so callers can tell it apart', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(refreshYeastarToken(CREDS, 'refresh-1', fetchImpl as any)).rejects.toMatchObject({
      name: 'YeastarTokenError',
      status: null,
    });
  });
});
