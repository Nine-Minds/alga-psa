import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const state = { rows: [] as any[], secrets: new Map<string, string>() };
  const createQuery = (rows: any[]) => {
    const filters: Record<string, unknown>[] = [];
    const filtered = () =>
      rows.filter((row) => filters.every((cond) => Object.entries(cond).every(([k, v]) => row[k] === v)));
    const query: any = {
      where(cond: Record<string, unknown>) {
        filters.push(cond);
        return query;
      },
      async first() {
        const [row] = filtered();
        return row ? { ...row } : undefined;
      },
      async update(values: Record<string, unknown>) {
        filtered().forEach((row) => Object.assign(row, values));
        return filtered().length;
      },
    };
    return query;
  };
  const knexMock: any = () => createQuery(state.rows);
  knexMock.fn = { now: () => 'NOW()' };
  return { state, knexMock };
});

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  tenantDb: (_knex: any, tenant: string) => ({ table: () => hoisted.knexMock().where({ tenant }) }),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (tenant: string, name: string) => hoisted.state.secrets.get(`${tenant}:${name}`),
    setTenantSecret: async (tenant: string, name: string, value: string) => {
      hoisted.state.secrets.set(`${tenant}:${name}`, value);
    },
    deleteTenantSecret: async (tenant: string, name: string) => {
      hoisted.state.secrets.delete(`${tenant}:${name}`);
    },
  }),
}));
vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://x', prefix: 'alga-psa:' }) }));

import { parseYeastarConfig, YEASTAR_PBX_SECRET_NAME, YEASTAR_WEBHOOK_SECRET_NAME } from '../providerState';
import { setYeastarTokenStore, type YeastarTokenStore } from './token';
import {
  clearYeastarPbxCredentials,
  saveYeastarPbxCredentials,
  saveYeastarWebhookSecret,
  testYeastarPbxConnection,
  validateYeastarPbxBaseUrl,
} from './connection';

const TENANT = 'tenant-1';

class FakeStore implements YeastarTokenStore {
  values = new Map<string, string>();
  locks = new Set<string>();
  async get(key: string) {
    return this.values.get(key) ?? null;
  }
  async setWithTtl(key: string, value: string) {
    this.values.set(key, value);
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

function seedRow(config: unknown = {}): void {
  hoisted.state.rows.length = 0;
  hoisted.state.rows.push({
    tenant: TENANT,
    provider_id: 'provider-1',
    provider: 'yeastar',
    status: 'active',
    auto_create_tickets: false,
    config,
  });
}

function currentConfig() {
  return parseYeastarConfig(hoisted.state.rows[0].config);
}

describe('validateYeastarPbxBaseUrl', () => {
  const original = process.env.YEASTAR_EMULATOR_MODE;
  afterEach(() => {
    if (original === undefined) delete process.env.YEASTAR_EMULATOR_MODE;
    else process.env.YEASTAR_EMULATOR_MODE = original;
  });

  it('T004: accepts https and trims a trailing slash', () => {
    expect(validateYeastarPbxBaseUrl('https://pbx.example.ras.yeastar.com/')).toEqual({
      ok: true,
      baseUrl: 'https://pbx.example.ras.yeastar.com',
    });
  });

  it('T004: rejects http, other schemes and anything that is not a URL', () => {
    delete process.env.YEASTAR_EMULATOR_MODE;
    expect(validateYeastarPbxBaseUrl('http://pbx.example.com').ok).toBe(false);
    expect(validateYeastarPbxBaseUrl('ftp://pbx.example.com').ok).toBe(false);
    expect(validateYeastarPbxBaseUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateYeastarPbxBaseUrl('pbx.example.com').ok).toBe(false);
    expect(validateYeastarPbxBaseUrl('').ok).toBe(false);
  });

  it('T004: allows http only under the emulator override', () => {
    process.env.YEASTAR_EMULATOR_MODE = 'true';
    expect(validateYeastarPbxBaseUrl('http://localhost:4120')).toEqual({ ok: true, baseUrl: 'http://localhost:4120' });
  });
});

describe('Yeastar PBX credentials', () => {
  let store: FakeStore;

  beforeEach(() => {
    store = new FakeStore();
    setYeastarTokenStore(store);
    hoisted.state.secrets.clear();
    seedRow({});
  });

  afterEach(() => {
    setYeastarTokenStore(null);
  });

  it('F003: saving keeps the secret in the secret store and only its ref in the config', async () => {
    const state = await saveYeastarPbxCredentials(TENANT, {
      baseUrl: 'https://pbx.example.com',
      clientId: 'app-id',
      clientSecret: 's3cret',
    });
    expect(state.pbx).toMatchObject({ baseUrl: 'https://pbx.example.com', clientId: 'app-id', hasClientSecret: true });
    expect(JSON.stringify(hoisted.state.rows[0].config)).not.toContain('s3cret');
    expect(hoisted.state.secrets.get(`${TENANT}:${YEASTAR_PBX_SECRET_NAME}`)).toBe('s3cret');
  });

  it('F003: re-saving without a secret keeps the stored one and resets the verdict', async () => {
    await saveYeastarPbxCredentials(TENANT, {
      baseUrl: 'https://pbx.example.com',
      clientId: 'app-id',
      clientSecret: 's3cret',
    });
    hoisted.state.rows[0].config = JSON.stringify({
      ...currentConfig(),
      pbx: { ...currentConfig().pbx, status: 'connected' },
    });
    const state = await saveYeastarPbxCredentials(TENANT, {
      baseUrl: 'https://pbx2.example.com',
      clientId: 'app-id',
    });
    expect(state.pbx.hasClientSecret).toBe(true);
    expect(state.pbx.status).toBe('not_configured');
  });

  it('F009: the webhook secret is stored by ref and drops the verification stamp', async () => {
    hoisted.state.rows[0].config = JSON.stringify({ webhookVerifiedAt: '2026-12-01T00:00:00.000Z' });
    const state = await saveYeastarWebhookSecret(TENANT, 'KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT');
    expect(state.hasWebhookSecret).toBe(true);
    expect(state.webhookVerifiedAt).toBeNull();
    expect(hoisted.state.secrets.get(`${TENANT}:${YEASTAR_WEBHOOK_SECRET_NAME}`)).toBe('KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT');
    expect(JSON.stringify(hoisted.state.rows[0].config)).not.toContain('KxA9t2Qb');
  });

  it('F003: clearing removes both secrets and the cached token', async () => {
    await saveYeastarPbxCredentials(TENANT, {
      baseUrl: 'https://pbx.example.com',
      clientId: 'app-id',
      clientSecret: 's3cret',
    });
    await saveYeastarWebhookSecret(TENANT, 'KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT');
    store.values.set('alga-psa:yeastar:token:tenant-1', '{"accessToken":"x"}');
    const state = await clearYeastarPbxCredentials(TENANT);
    expect(state.pbx.baseUrl).toBeNull();
    expect(state.hasWebhookSecret).toBe(false);
    expect(hoisted.state.secrets.size).toBe(0);
    expect(store.values.size).toBe(0);
  });

  it('F007: a successful probe stamps connected with no error', async () => {
    await saveYeastarPbxCredentials(TENANT, {
      baseUrl: 'https://pbx.example.com',
      clientId: 'app-id',
      clientSecret: 's3cret',
    });
    const fetchImpl = vi.fn(async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes('get_token')
            ? { errcode: 0, access_token: 'tok', access_token_expire_time: 1800, refresh_token: 'r', refresh_token_expire_time: 86400 }
            : { errcode: 0, errmsg: 'SUCCESS', data: [{ number: '1000', email_addr: 'ada@msp.test' }] },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
    const state = await testYeastarPbxConnection(TENANT, { fetchImpl: fetchImpl as any, store });
    expect(state.pbx.status).toBe('connected');
    expect(state.pbx.reachable).toBe(true);
    expect(state.pbx.lastError).toBeNull();
    expect(state.pbx.lastCheckedAt).toEqual(expect.any(String));
  });

  it('F007: refused credentials and an unreachable PBX are both errors, told apart by reachability', async () => {
    await saveYeastarPbxCredentials(TENANT, {
      baseUrl: 'https://pbx.example.com',
      clientId: 'app-id',
      clientSecret: 's3cret',
    });

    const refusing = vi.fn(async () =>
      new Response(JSON.stringify({ errcode: 10003, errmsg: 'FAILURE' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    const refused = await testYeastarPbxConnection(TENANT, { fetchImpl: refusing as any, store });
    expect(refused.pbx.status).toBe('error');
    // The card tells the two apart on this flag, not on the message's wording.
    expect(refused.pbx.reachable).toBe(true);
    expect(refused.pbx.lastError).toMatch(/errcode 10003/);

    store.values.clear();
    const unreachable = vi.fn(async () => {
      throw new Error('ETIMEDOUT');
    });
    const timedOut = await testYeastarPbxConnection(TENANT, { fetchImpl: unreachable as any, store });
    expect(timedOut.pbx.status).toBe('error');
    expect(timedOut.pbx.reachable).toBe(false);
    expect(timedOut.pbx.lastError).toMatch(/Could not reach the PBX/);
  });

  it('F007: testing before the credentials are saved refuses instead of calling the PBX', async () => {
    const fetchImpl = vi.fn();
    await expect(testYeastarPbxConnection(TENANT, { fetchImpl: fetchImpl as any, store })).rejects.toThrow(
      /Save the PBX credentials/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
