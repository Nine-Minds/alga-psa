import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const state = { rows: [] as any[], secrets: new Map<string, string>(), country: 'US' as string | null };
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

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  tenantDb: (_knex: any, tenant: string) => ({ table: () => hoisted.knexMock().where({ tenant }) }),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (tenant: string, name: string) => hoisted.state.secrets.get(`${tenant}:${name}`),
    setTenantSecret: async () => undefined,
    deleteTenantSecret: async () => undefined,
  }),
}));
vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://x', prefix: 'alga-psa:' }) }));
vi.mock('@alga-psa/telephony', () => ({
  resolveTenantPhoneCountryCode: async () => hoisted.state.country,
}));

import { parseYeastarConfig, YEASTAR_WEBHOOK_SECRET_NAME } from '../providerState';
import { yeastarSignature } from '../events';
import { rememberYeastarDial } from '../dialMemory';
import { setYeastarTokenStore, type YeastarTokenStore } from '../pbx/token';
import { handleYeastarEvents } from './eventsHandler';
import type { YeastarRouteDeps } from './deps';

/**
 * The shared key/value store, in memory for the dial-memory cases. The lock
 * primitive is the real one (take it once, until released or expired), because
 * that is what bounds the extension refresh.
 */
function memoryStore(): YeastarTokenStore {
  const values = new Map<string, string>();
  const locks = new Map<string, number>();
  return {
    get: async (key) => values.get(key) ?? null,
    setWithTtl: async (key, value) => {
      values.set(key, value);
    },
    del: async (key) => {
      values.delete(key);
    },
    acquireLock: async (key, ttlMs) => {
      if ((locks.get(key) ?? 0) > Date.now()) return false;
      locks.set(key, Date.now() + ttlMs);
      return true;
    },
    releaseLock: async (key) => {
      locks.delete(key);
    },
  };
}

const TENANT = 'tenant-1';
const SLUG = 'abcdef012345';
const SECRET = 'KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT';

function makeDeps(overrides: Partial<YeastarRouteDeps> = {}): YeastarRouteDeps {
  return {
    resolveTenantSlug: vi.fn(async () => TENANT),
    checkRateLimit: vi.fn(async () => true),
    getProviderAvailability: vi.fn(async () => ({ enabled: true })),
    enqueueCanonicalCall: vi.fn(async () => undefined),
    enqueueCallEvent: vi.fn(async () => undefined),
    enqueueExtensionRefresh: vi.fn(async () => undefined),
    ...overrides,
  };
}

function seedRow(over: { status?: string; config?: Record<string, unknown> } = {}): void {
  hoisted.state.rows.length = 0;
  hoisted.state.rows.push({
    tenant: TENANT,
    provider_id: 'provider-1',
    provider: 'yeastar',
    status: over.status ?? 'active',
    auto_create_tickets: false,
    config: JSON.stringify({
      pbx: { baseUrl: 'https://pbx.example.com', clientId: 'app', clientSecretRef: 'ref', status: 'connected' },
      webhookSecretRef: YEASTAR_WEBHOOK_SECRET_NAME,
      extensions: [{ extension: '1000', pbxDisplayName: 'Ada', pbxEmail: 'ada@msp.test', userId: 'user-ada', mappedBy: 'auto' }],
      extensionsSyncedAt: new Date().toISOString(),
      ...over.config,
    }),
  });
}

function request(body: unknown, signature?: string | null): Request {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const header = signature === undefined ? yeastarSignature(raw, SECRET) : signature;
  if (header !== null) headers['x-signature'] = header;
  return new Request(`https://app.example.com/api/telephony/yeastar/${SLUG}/events`, {
    method: 'POST',
    headers,
    body: raw,
  });
}

const callEnd = {
  type: 30012,
  sn: '3633xxxxxx',
  msg: JSON.stringify({
    call_id: 'call-1700',
    time_start: '2026-12-05 14:03:21',
    call_from: '+15551230000',
    call_to: '1000',
    call_duration: 65,
    talk_duration: 42,
    status: 'ANSWERED',
    type: 'inbound',
  }),
};

/** A call placed from the mapped extension 1000 to `callTo`. */
function outboundCallEnd(callTo: string) {
  return {
    type: 30012,
    sn: '3633xxxxxx',
    msg: JSON.stringify({
      call_id: 'call-1800',
      time_start: '2026-12-05 15:00:00',
      call_from: '1000',
      call_to: callTo,
      call_duration: 95,
      talk_duration: 80,
      status: 'ANSWERED',
      type: 'outbound',
    }),
  };
}

const callState = {
  type: 30011,
  sn: '3633xxxxxx',
  msg: {
    call_id: 'call-9001',
    members: [
      { inbound: { from: '+15557654321', from_name: 'Dorothy', member_status: 'ANSWER' } },
      { extension: { number: '1000', member_status: 'RING' } },
    ],
  },
};

describe('handleYeastarEvents', () => {
  beforeEach(() => {
    hoisted.state.secrets.clear();
    hoisted.state.secrets.set(`${TENANT}:${YEASTAR_WEBHOOK_SECRET_NAME}`, SECRET);
    hoisted.state.country = 'US';
    setYeastarTokenStore(memoryStore());
    seedRow();
  });

  afterEach(() => {
    setYeastarTokenStore(null);
  });

  it('T005: an unknown tenant slug is 404 and nothing is enqueued', async () => {
    const deps = makeDeps({ resolveTenantSlug: vi.fn(async () => null) });
    const response = await handleYeastarEvents(request(callEnd), 'nope', deps);
    expect(response.status).toBe(404);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
    expect(deps.checkRateLimit).not.toHaveBeenCalled();
  });

  it('T005: a rate-limited tenant is 429 before any signature work', async () => {
    const deps = makeDeps({ checkRateLimit: vi.fn(async () => false) });
    const response = await handleYeastarEvents(request(callEnd), SLUG, deps);
    expect(response.status).toBe(429);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
  });

  it('T001/T005: a wrong or missing signature is 401 and never enqueues', async () => {
    const deps = makeDeps();
    expect((await handleYeastarEvents(request(callEnd, 'not-the-signature'), SLUG, deps)).status).toBe(401);
    expect((await handleYeastarEvents(request(callEnd, null), SLUG, deps)).status).toBe(401);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
  });

  it('T005: with no signing secret stored, even a signed delivery is 401', async () => {
    hoisted.state.secrets.clear();
    const deps = makeDeps();
    expect((await handleYeastarEvents(request(callEnd), SLUG, deps)).status).toBe(401);
  });

  it('T005: the PBX test event answers 200 and marks the webhook verified', async () => {
    const deps = makeDeps();
    const response = await handleYeastarEvents(request({ event: 'test', sn: '3633xxxxxx' }), SLUG, deps);
    expect(response.status).toBe(200);
    expect(parseYeastarConfig(hoisted.state.rows[0].config).webhookVerifiedAt).toEqual(expect.any(String));
    // Verification does not need entitlement: the admin is still setting up.
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
  });

  it('T005: a tier/edition refusal is 403 without enqueuing', async () => {
    const deps = makeDeps({
      getProviderAvailability: vi.fn(async () => ({ enabled: false, message: 'Pro plan required' })),
    });
    const response = await handleYeastarEvents(request(callEnd), SLUG, deps);
    expect(response.status).toBe(403);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
  });

  it('T005: a disabled provider row is 403 without enqueuing', async () => {
    seedRow({ status: 'disabled' });
    const deps = makeDeps();
    const response = await handleYeastarEvents(request(callEnd), SLUG, deps);
    expect(response.status).toBe(403);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
  });

  it('T005: a tenant with no yeastar row answers like a bad signature, not like a configured one', async () => {
    hoisted.state.rows.length = 0;
    const deps = makeDeps();
    // 401, the same as a tenant whose signature does not verify: the response
    // never reveals which slugs have Yeastar configured.
    expect((await handleYeastarEvents(request(callEnd), SLUG, deps)).status).toBe(401);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
  });

  it('T005/F014: a signed 30012 enqueues one canonical call and answers 200', async () => {
    const deps = makeDeps();
    const response = await handleYeastarEvents(request(callEnd), SLUG, deps);
    expect(response.status).toBe(200);
    expect(deps.enqueueCanonicalCall).toHaveBeenCalledTimes(1);
    expect(deps.enqueueCanonicalCall).toHaveBeenCalledWith({
      tenantId: TENANT,
      record: expect.objectContaining({
        provider: 'yeastar',
        providerCallId: 'call-1700',
        direction: 'inbound',
      }),
    });
  });

  it('T009: a German tenant s call to +15552468135 is enqueued with the number dialled', async () => {
    // AlgaPSA dials the full international digits without the plus, so the PBX
    // reports them back; read against the tenant's own plan they are a
    // possible German mobile, and the call would be filed on the wrong party.
    hoisted.state.country = 'DE';
    await rememberYeastarDial(TENANT, { userId: 'user-ada', e164: '+15552468135' });

    const deps = makeDeps();
    expect((await handleYeastarEvents(request(outboundCallEnd('15552468135')), SLUG, deps)).status).toBe(200);
    expect(deps.enqueueCanonicalCall).toHaveBeenCalledWith({
      tenantId: TENANT,
      record: expect.objectContaining({
        direction: 'outbound',
        organizerUserId: 'user-ada',
        calleeNumber: { raw: '15552468135', e164: '+15552468135' },
      }),
    });
  });

  it('T009: a number dialled on the phone itself keeps the tenant-country reading', async () => {
    hoisted.state.country = 'DE';
    const deps = makeDeps();

    expect((await handleYeastarEvents(request(outboundCallEnd('03012345678')), SLUG, deps)).status).toBe(200);
    expect(deps.enqueueCanonicalCall).toHaveBeenCalledWith({
      tenantId: TENANT,
      record: expect.objectContaining({ calleeNumber: { raw: '03012345678', e164: '+493012345678' } }),
    });
  });

  it('T005/F016: a signed 30011 enqueues one card event per mapped extension', async () => {
    const deps = makeDeps();
    const response = await handleYeastarEvents(request(callState), SLUG, deps);
    expect(response.status).toBe(200);
    expect(deps.enqueueCallEvent).toHaveBeenCalledTimes(1);
    expect(deps.enqueueCallEvent).toHaveBeenCalledWith({
      tenantId: TENANT,
      event: expect.objectContaining({ kind: 'ringing', extension: '1000', callId: 'call-9001' }),
    });
  });

  it('T005: an internal 30012 and an unknown event id are both accepted and dropped', async () => {
    const deps = makeDeps();
    const internal = { type: 30012, msg: JSON.stringify({ call_id: 'c', type: 'internal', status: 'ANSWERED' }) };
    expect((await handleYeastarEvents(request(internal), SLUG, deps)).status).toBe(200);
    expect((await handleYeastarEvents(request({ type: 30008, msg: '{}' }), SLUG, deps)).status).toBe(200);
    expect(deps.enqueueCanonicalCall).not.toHaveBeenCalled();
    expect(deps.enqueueCallEvent).not.toHaveBeenCalled();
  });

  it('T005: a signed body that is not JSON is 400', async () => {
    const deps = makeDeps();
    expect((await handleYeastarEvents(request('<<not json>>'), SLUG, deps)).status).toBe(400);
  });

  it('F015: a stale extension map asks for a refresh; a fresh one does not', async () => {
    seedRow({ config: { extensionsSyncedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString() } });
    const stale = makeDeps();
    await handleYeastarEvents(request(callEnd), SLUG, stale);
    expect(stale.enqueueExtensionRefresh).toHaveBeenCalledWith({ tenantId: TENANT });

    seedRow();
    const fresh = makeDeps();
    await handleYeastarEvents(request(callEnd), SLUG, fresh);
    expect(fresh.enqueueExtensionRefresh).not.toHaveBeenCalled();
  });

  it('F015: a stale map asks for one refresh however many deliveries arrive', async () => {
    // The sync stamp only moves when a sync succeeds, and a monitored trunk
    // pushes four events per call: without a claim, a PBX that stopped
    // answering would be asked again by every delivery, forever.
    seedRow({ config: { extensionsSyncedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString() } });
    const deps = makeDeps();
    for (let i = 0; i < 5; i += 1) {
      expect((await handleYeastarEvents(request(callEnd), SLUG, deps)).status).toBe(200);
    }
    expect(deps.enqueueExtensionRefresh).toHaveBeenCalledTimes(1);
    expect(deps.enqueueCanonicalCall).toHaveBeenCalledTimes(5);
  });

  it('F015: a failed refresh enqueue never fails the delivery and frees the claim', async () => {
    seedRow({ config: { extensionsSyncedAt: null } });
    const failing = vi.fn(async () => {
      throw new Error('job runner down');
    });
    const deps = makeDeps({ enqueueExtensionRefresh: failing });
    expect((await handleYeastarEvents(request(callEnd), SLUG, deps)).status).toBe(200);
    expect(deps.enqueueCanonicalCall).toHaveBeenCalledTimes(1);

    // Nothing was queued, so the next delivery is allowed to try again.
    expect((await handleYeastarEvents(request(callEnd), SLUG, deps)).status).toBe(200);
    expect(failing).toHaveBeenCalledTimes(2);
  });
});
