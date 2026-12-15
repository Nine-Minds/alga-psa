import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import yeastarEmulator, { MAX_VALID_TOKENS } from '../src/index';

/**
 * T010 — the emulator and the real adapter in one loop: the emulated PBX pushes
 * signed Webhook Event Push deliveries over HTTP into the actual route handler,
 * and the actual PBX client fetches a token and the extension list back out of
 * the emulator. Only the tenant database and the secret store are stand-ins, so
 * everything between the wire and the enqueue is production code.
 */
const hoisted = vi.hoisted(() => {
  const state = {
    rows: [] as any[],
    users: [] as any[],
    secrets: new Map<string, string>(),
  };

  const createQuery = (rows: any[]) => {
    const filters: Record<string, unknown>[] = [];
    const filtered = () =>
      rows.filter((row) => filters.every((cond) => Object.entries(cond).every(([k, v]) => row[k] === v)));
    const query: any = {
      where(cond: Record<string, unknown>) {
        filters.push(cond);
        return query;
      },
      select() { return query; },
      async first() {
        const [row] = filtered();
        return row ? { ...row } : undefined;
      },
      async update(values: Record<string, unknown>) {
        filtered().forEach((row) => Object.assign(row, values));
        return filtered().length;
      },
      then(resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve(filtered().map((row) => ({ ...row }))).then(resolve, reject);
      },
    };
    return query;
  };

  const knexMock: any = (expression: string) =>
    createQuery(expression.split(' ')[0] === 'users' ? state.users : state.rows);
  knexMock.fn = { now: () => 'NOW()' };

  return { state, knexMock };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  tenantDb: (knex: any, tenant: string) => ({ table: (expression: string) => knex(expression).where({ tenant }) }),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (tenant: string, name: string) => hoisted.state.secrets.get(`${tenant}:${name}`),
    setTenantSecret: async () => undefined,
    deleteTenantSecret: async () => undefined,
  }),
}));

vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://unused', prefix: 'alga-psa:' }) }));

// The ingest graph is out of scope here: the route only needs the numbering
// context and the E.164 normalizer the mappers call.
vi.mock('@alga-psa/telephony', () => ({
  resolveTenantPhoneCountryCode: async () => 'US',
  normalizeToE164: (value: string) => (/^\+/.test(value) ? value : null),
}));

import type { CanonicalCallRecord } from '@alga-psa/telephony/types';
import { handleYeastarEvents } from '@alga-psa/ee-yeastar/lib/server';
import type { YeastarCallStateEvent, YeastarRouteDeps } from '@alga-psa/ee-yeastar/lib/server';
import { getYeastarProviderConfig, YEASTAR_WEBHOOK_SECRET_NAME } from '@alga-psa/ee-yeastar/lib/providerState';
import { YEASTAR_PBX_SECRET_NAME } from '@alga-psa/ee-yeastar/lib/providerState';
import { syncYeastarExtensions } from '@alga-psa/ee-yeastar/lib/extensions';
import type { YeastarTokenStore } from '@alga-psa/ee-yeastar/lib/pbx/token';

const TENANT = 'tenant-1';
const SLUG = 'abcdef012345';
const SECRET = 'KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT';
const APP = { clientId: 'alga', clientSecret: 'shh-secret' };

let host: EmulatorHost;
let control: string;
let pbxBase: string;
let app: http.Server;
let appBase: string;

const enqueued = {
  calls: [] as CanonicalCallRecord[],
  events: [] as YeastarCallStateEvent[],
  refreshes: [] as string[],
};

/** One process, so the shared token cache is a plain in-memory store. */
function memoryTokenStore(): YeastarTokenStore {
  const values = new Map<string, string>();
  const locks = new Set<string>();
  return {
    async get(key) { return values.get(key) ?? null; },
    async setWithTtl(key, value) { values.set(key, value); },
    async del(key) { values.delete(key); },
    async acquireLock(key) {
      if (locks.has(key)) return false;
      locks.add(key);
      return true;
    },
    async releaseLock(key) { locks.delete(key); },
  };
}

const deps: YeastarRouteDeps = {
  resolveTenantSlug: async (slug) => (slug === SLUG ? TENANT : null),
  checkRateLimit: async () => true,
  getProviderAvailability: async () => ({ enabled: true }),
  enqueueCanonicalCall: async ({ record }) => { enqueued.calls.push(record); },
  enqueueCallEvent: async ({ event }) => { enqueued.events.push(event); },
  enqueueExtensionRefresh: async ({ tenantId }) => { enqueued.refreshes.push(tenantId); },
};

async function controlPost(path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${control}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

const seed = (name: string, params: unknown) => controlPost(`/control/yeastar/seed/${name}`, params);
const action = (name: string, params?: unknown) => controlPost(`/control/yeastar/actions/${name}`, params);
const stateView = async (name: string): Promise<any> =>
  (await (await fetch(`${control}/control/yeastar/state/${name}`)).json()).result;

function seedProviderRow(config: Record<string, unknown> = {}): void {
  hoisted.state.rows.length = 0;
  hoisted.state.rows.push({
    tenant: TENANT,
    provider_id: 'provider-1',
    provider: 'yeastar',
    status: 'active',
    auto_create_tickets: false,
    config: JSON.stringify({
      pbx: {
        baseUrl: pbxBase,
        clientId: APP.clientId,
        clientSecretRef: YEASTAR_PBX_SECRET_NAME,
        status: 'connected',
      },
      webhookSecretRef: YEASTAR_WEBHOOK_SECRET_NAME,
      extensions: [
        { extension: '1000', pbxDisplayName: 'Ada Byron', pbxEmail: 'ada@msp.test', userId: 'user-ada', mappedBy: 'auto' },
      ],
      extensionsSyncedAt: new Date().toISOString(),
      ...config,
    }),
  });
}

beforeAll(async () => {
  // The emulator speaks plain HTTP, which only the emulator override allows.
  process.env.YEASTAR_EMULATOR_MODE = 'true';

  host = new EmulatorHost({ emulators: [yeastarEmulator], controlPort: 0, ports: { yeastar: 0 } });
  const started = await host.start();
  pbxBase = `http://127.0.0.1:${started.ports.yeastar}`;
  control = `http://127.0.0.1:${started.controlPort}`;

  // The AlgaPSA side: the real route handler behind the real route path.
  app = http
    .createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const path = request.url ?? '/';
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const slug = path.split('/')[4] ?? '';
      const handled = await handleYeastarEvents(
        new Request(`http://127.0.0.1${path}`, { method: 'POST', headers, body: raw }),
        slug,
        deps,
      );
      const body = await handled.text();
      response.writeHead(handled.status, { 'content-type': 'application/json' });
      response.end(body);
    })
    .listen(0, '127.0.0.1');
  await new Promise((resolve) => app.once('listening', resolve));
  appBase = `http://127.0.0.1:${(app.address() as any).port}`;
});

afterAll(async () => {
  await host?.stop();
  await new Promise((resolve) => app?.close(resolve));
  delete process.env.YEASTAR_EMULATOR_MODE;
});

beforeEach(async () => {
  await controlPost('/control/yeastar/reset');
  await seed('pbx-app', APP);
  await action('configure', { baseUrl: appBase, tenantSlug: SLUG, signingSecret: SECRET });
  hoisted.state.secrets.clear();
  hoisted.state.secrets.set(`${TENANT}:${YEASTAR_WEBHOOK_SECRET_NAME}`, SECRET);
  hoisted.state.secrets.set(`${TENANT}:${YEASTAR_PBX_SECRET_NAME}`, APP.clientSecret);
  hoisted.state.users.length = 0;
  enqueued.calls.length = 0;
  enqueued.events.length = 0;
  enqueued.refreshes.length = 0;
  seedProviderRow();
});

describe('Yeastar emulator → AlgaPSA route', () => {
  it('T010: the PBX Test button verifies the webhook over the wire', async () => {
    const exchange = await action('send-test-event');

    expect(exchange.result.request.path).toBe(`/api/telephony/yeastar/${SLUG}/events`);
    expect(exchange.result.response.status).toBe(200);
    const loaded = await getYeastarProviderConfig(TENANT);
    expect(loaded?.config.webhookVerifiedAt).toEqual(expect.any(String));
    expect(enqueued.calls).toHaveLength(0);
  });

  it('T010: a pushed 30012 is accepted and enqueued as a canonical call', async () => {
    const exchange = await action('send-call-end', {
      callFrom: '+15551234567',
      callTo: '1000',
      callDuration: 210,
      talkDuration: 180,
      recording: 'rec-1.wav',
    });

    expect(exchange.result.response.status).toBe(200);
    expect(enqueued.calls).toHaveLength(1);
    const [record] = enqueued.calls;
    expect(record).toMatchObject({
      provider: 'yeastar',
      direction: 'inbound',
      callerNumber: { raw: '+15551234567', e164: '+15551234567' },
      durationSeconds: 180,
    });
    expect(record.providerCallId).toEqual(expect.any(String));
    expect((record.raw as Record<string, unknown>).recording).toBe('rec-1.wav');
  });

  it('T010: a pushed 30011 becomes a card event for the mapped extension only', async () => {
    await action('send-call-state', { extension: '1000', memberStatus: 'ALERT', callerNumber: '+15551234567' });
    await action('send-call-state', { extension: '1009', memberStatus: 'ALERT', callerNumber: '+15551234567' });

    expect(enqueued.events).toHaveLength(1);
    expect(enqueued.events[0]).toMatchObject({ kind: 'ringing', extension: '1000' });
  });

  it('T010: a delivery signed with the wrong secret is refused and enqueues nothing', async () => {
    await action('configure', { signingSecret: 'a-different-secret-entirely-0123' });

    const exchange = await action('send-call-end', { callFrom: '+15551234567', callTo: '1000' });

    expect(exchange.result.response.status).toBe(401);
    expect(enqueued.calls).toHaveLength(0);
  });
});

describe('AlgaPSA → Yeastar emulator Open API', () => {
  it('T010: the extension map is filled from the PBX and costs one token however often it syncs', async () => {
    await seed('extension', { number: '1000', email: 'ada@msp.test', callerIdName: 'Ada Byron' });
    await seed('extension', { number: '1001', email: 'dorothy@msp.test', callerIdName: 'Dorothy Gale' });
    hoisted.state.users.push(
      { tenant: TENANT, user_id: 'user-ada', user_type: 'internal', email: 'ada@msp.test' },
      { tenant: TENANT, user_id: 'user-dorothy', user_type: 'internal', email: 'dorothy@msp.test' },
    );
    const store = memoryTokenStore();

    const state = await syncYeastarExtensions(TENANT, { store });

    expect(state.extensions).toEqual([
      expect.objectContaining({ extension: '1000', pbxDisplayName: 'Ada Byron', userId: 'user-ada' }),
      expect.objectContaining({ extension: '1001', pbxDisplayName: 'Dorothy Gale', userId: 'user-dorothy' }),
    ]);

    // The cached bundle is what keeps a deployment inside the PBX's cap of
    // eight valid tokens per API application, however many syncs it runs.
    for (let i = 0; i < MAX_VALID_TOKENS + 2; i += 1) {
      await syncYeastarExtensions(TENANT, { store });
    }
    const tokens = await stateView('tokens');
    expect(tokens.valid).toBe(1);
    expect(tokens.valid).toBeLessThanOrEqual(MAX_VALID_TOKENS);
  });
});
