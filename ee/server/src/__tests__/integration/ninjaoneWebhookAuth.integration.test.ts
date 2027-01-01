import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import crypto from 'crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import { isNinjaOneWebhookSetupRequired } from '@alga-psa/integrations/lib/rmm/rmmIntegrationStatus';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { GET as oauthCallback } from '@ee/app/api/integrations/ninjaone/callback/route';
import { POST } from '@ee/app/api/webhooks/ninjaone/route';
import { registerNinjaOneWebhook } from '@ee/lib/integrations/ninjaone/webhooks/webhookRegistration';

/**
 * Authentication of POST /api/webhooks/ninjaone, against the real `jsonb`
 * settings column: a mock handing back a JSON string would hide the defect where
 * the stored secret was never read. Only event publishing is mocked.
 *
 * The registration tests also run the OAuth callback, with NinjaOne faked at the
 * HTTP adapter so that what is delivered back is exactly what Alga sent it.
 */

const published = vi.hoisted(() => ({
  publishEvent: vi.fn(async () => 'event-id'),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@shared/events/publisher', () => ({ publishEvent: published.publishEvent }));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: published.publishWorkflowEvent,
}));
vi.mock('@ee/lib/integrations/ninjaone/proactiveRefresh', () => ({
  clearNinjaOneReconnectRequiredState: vi.fn(),
  scheduleNinjaOneProactiveRefresh: vi.fn(),
}));
vi.mock('@alga-psa/jobs/handlers/rmmAlertPollingHandlers', () => ({
  reconcileRmmPollingSchedules: vi.fn(),
}));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
// The real registration, wrapped so one test can make it throw.
vi.mock('@ee/lib/integrations/ninjaone/webhooks/webhookRegistration', async (importOriginal) => {
  const actual = (await importOriginal()) as
    typeof import('@ee/lib/integrations/ninjaone/webhooks/webhookRegistration');
  return { ...actual, registerNinjaOneWebhook: vi.fn(actual.registerNinjaOneWebhook) };
});

const HOOK_TIMEOUT = 180_000;

let db: Knex;

interface Fixture {
  tenantId: string;
  integrationId: string;
  assetId: string;
  organizationId: number;
  deviceId: number;
  secret: string;
}

let nextExternalId = 700_000;

interface SeedOptions {
  /** Stored `settings.webhookSecret`; `undefined` omits the key. */
  storedSecret?: unknown;
  isActive?: boolean;
  organizationId?: number;
  deviceId?: number;
}

/** One tenant with an integration, an organization mapping and a synced asset. */
async function seed(options: SeedOptions = {}): Promise<Fixture> {
  const tenantId = uuidv4();
  const integrationId = uuidv4();
  const clientId = uuidv4();
  const organizationId = options.organizationId ?? nextExternalId++;
  const deviceId = options.deviceId ?? nextExternalId++;
  const secret = crypto.randomBytes(32).toString('hex');
  const scoped = tenantDb(db, tenantId);
  const storedSecret = 'storedSecret' in options ? options.storedSecret : secret;

  await scoped.table('tenants').insert({
    tenant: tenantId,
    ...((await db.schema.hasColumn('tenants', 'company_name'))
      ? { company_name: `Webhook Auth ${tenantId.slice(0, 8)}` }
      : { client_name: `Webhook Auth ${tenantId.slice(0, 8)}` }),
    email: `ninjaone-webhook-${tenantId.slice(0, 8)}@example.com`,
  });
  await scoped.table('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: 'Webhook Auth Client',
  });
  await scoped.table('rmm_integrations').insert({
    tenant: tenantId,
    integration_id: integrationId,
    provider: 'ninjaone',
    is_active: options.isActive ?? true,
    settings: JSON.stringify({
      region: 'US',
      ...(storedSecret === undefined ? {} : { webhookSecret: storedSecret }),
    }),
  });
  await scoped.table('rmm_organization_mappings').insert({
    tenant: tenantId,
    integration_id: integrationId,
    external_organization_id: String(organizationId),
    client_id: clientId,
    auto_sync_assets: true,
  });
  const [asset] = await insertTestAssets(db, {
    tenant: tenantId,
    client_id: clientId,
    asset_type: 'workstation',
    asset_tag: `NINJA-${deviceId}-${tenantId.slice(0, 8)}`,
    name: 'Webhook Auth Device',
    status: 'active',
    agent_status: 'online',
  });
  await scoped.table('tenant_external_entity_mappings').insert({
    id: uuidv4(),
    tenant: tenantId,
    integration_type: 'ninjaone',
    alga_entity_type: 'asset',
    alga_entity_id: asset.asset_id,
    external_entity_id: String(deviceId),
    sync_status: 'synced',
  });

  return { tenantId, integrationId, assetId: asset.asset_id, organizationId, deviceId, secret };
}

/** Everything a processed `NODE_DELETED` would change. */
async function assetState(fixture: Fixture) {
  const scoped = tenantDb(db, fixture.tenantId);
  const asset = await scoped.table('assets')
    .where({ asset_id: fixture.assetId })
    .first('status', 'agent_status', 'updated_at');
  const mapping = await scoped.table('tenant_external_entity_mappings')
    .where({ alga_entity_id: fixture.assetId })
    .first('sync_status');
  const history = await scoped.table('asset_history')
    .where({ asset_id: fixture.assetId })
    .select('change_type');
  return { asset, mapping, history: history.length };
}

function nodeDeleted(fixture: Fixture, organizationId = fixture.organizationId): string {
  return JSON.stringify({
    id: 1,
    activityType: 'NODE_DELETED',
    organizationId,
    deviceId: fixture.deviceId,
  });
}

const sign = (body: string, secret: string) =>
  crypto.createHmac('sha256', secret).update(body).digest('hex');

const legacyHeader = (secret: string) => ({ 'X-Alga-Webhook-Secret': secret });

async function post(tenant: string | null, body: string, headers: Record<string, string> = {}) {
  const url = new URL('http://localhost/api/webhooks/ninjaone');
  if (tenant !== null) url.searchParams.set('tenant', tenant);
  const response = await POST(new NextRequest(url, { method: 'POST', body, headers }));
  return { status: response.status, body: await response.json() };
}

/** A rejection is uniform, leaves the asset alone and publishes nothing. */
async function expectRejected(
  fixture: Fixture,
  send: () => ReturnType<typeof post>,
): Promise<void> {
  const before = await assetState(fixture);
  const response = await send();

  expect(response).toEqual({ status: 401, body: { error: 'Unauthorized' } });
  expect(await assetState(fixture)).toEqual(before);
  expect(published.publishEvent).not.toHaveBeenCalled();
  expect(published.publishWorkflowEvent).not.toHaveBeenCalled();
}

async function expectDeviceDeleted(fixture: Fixture, response: Awaited<ReturnType<typeof post>>) {
  expect(response).toMatchObject({
    status: 200,
    body: { success: true, processed: true, action: 'device_deleted' },
  });
  expect((await assetState(fixture)).asset).toMatchObject({
    status: 'inactive',
    agent_status: 'offline',
  });
}

beforeAll(async () => {
  db = await createTestDbConnection();
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy();
});

beforeEach(() => {
  published.publishEvent.mockClear();
  published.publishWorkflowEvent.mockClear();
});

describe('NinjaOne webhook authentication', () => {
  it('1: rejects an unsigned NODE_DELETED when no secret is stored', async () => {
    const fixture = await seed({ storedSecret: undefined });

    await expectRejected(fixture, () => post(fixture.tenantId, nodeDeleted(fixture)));
  });

  it.each([
    ['an empty string', ''],
    ['a number', 12345],
    ['an object', { value: 'x' }],
    ['null', null],
  ])('2: rejects when the stored secret is %s', async (_label, storedSecret) => {
    const fixture = await seed({ storedSecret });

    await expectRejected(fixture, () =>
      post(fixture.tenantId, nodeDeleted(fixture), legacyHeader(String(storedSecret))));
  });

  it('3: rejects a request without credentials when a secret is stored', async () => {
    const fixture = await seed();

    await expectRejected(fixture, () => post(fixture.tenantId, nodeDeleted(fixture)));
  });

  it('4: rejects a wrong header and a wrong HMAC', async () => {
    const fixture = await seed();
    const body = nodeDeleted(fixture);

    await expectRejected(fixture, () =>
      post(fixture.tenantId, body, legacyHeader('0'.repeat(64))));
    await expectRejected(fixture, () =>
      post(fixture.tenantId, body, { 'X-Ninja-Signature': sign(body, 'not-the-secret') }));
  });

  it('5: still processes a request with the older X-Alga-Webhook-Secret header', async () => {
    const fixture = await seed();

    const response = await post(
      fixture.tenantId, nodeDeleted(fixture), legacyHeader(fixture.secret));

    await expectDeviceDeleted(fixture, response);
  });

  it('6: processes a request with a correct HMAC over the raw body', async () => {
    const fixture = await seed();
    // Unusual whitespace: the signature covers the bytes sent, not a re-serialization.
    const body = `  ${nodeDeleted(fixture)}\n`;

    const response = await post(
      fixture.tenantId, body, { 'X-Ninja-Signature': sign(body, fixture.secret) });

    await expectDeviceDeleted(fixture, response);
  });

  it("7: rejects tenant A's secret addressed to tenant B sharing an organization id", async () => {
    const a = await seed();
    const b = await seed({ organizationId: a.organizationId, deviceId: a.deviceId });

    await expectRejected(b, () => post(b.tenantId, nodeDeleted(a), legacyHeader(a.secret)));
  });

  it("8: changes only tenant A for A's secret and URL", async () => {
    const a = await seed();
    const b = await seed({ organizationId: a.organizationId, deviceId: a.deviceId });
    const beforeB = await assetState(b);

    const response = await post(a.tenantId, nodeDeleted(a), legacyHeader(a.secret));

    await expectDeviceDeleted(a, response);
    expect(await assetState(b)).toEqual(beforeB);
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['not a UUID', 'not-a-tenant'],
  ])('9: rejects a %s tenant even with a valid secret', async (_label, tenant) => {
    const fixture = await seed();

    await expectRejected(fixture, () =>
      post(tenant, nodeDeleted(fixture), legacyHeader(fixture.secret)));
  });

  it('10: rejects an unmapped organization until authenticated, then does not process it', async () => {
    const fixture = await seed();
    const body = nodeDeleted(fixture, 999_999_999);

    await expectRejected(fixture, () => post(fixture.tenantId, body));

    const before = await assetState(fixture);
    const response = await post(fixture.tenantId, body, legacyHeader(fixture.secret));

    expect(response).toMatchObject({ status: 200, body: { processed: false } });
    expect(await assetState(fixture)).toEqual(before);
    expect(published.publishEvent).not.toHaveBeenCalled();
    expect(published.publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('11: rejects an inactive integration', async () => {
    const fixture = await seed({ isActive: false });

    await expectRejected(fixture, () =>
      post(fixture.tenantId, nodeDeleted(fixture), legacyHeader(fixture.secret)));
  });
});

interface RegisteredWebhook {
  url: string;
  headers: Array<{ name: string; value: string }>;
}

const HEADER_REFUSED = {
  status: 400,
  data: {
    resultCode: 'invalid_header_name',
    errorMessage: "Header name is not allowed. Header='X-Alga-Webhook-Secret'",
  },
};
const NOT_ADMINISTRATOR = {
  status: 403,
  data: { resultCode: 'FAILURE', errorMessage: 'Only system administrators can configure webhooks' },
};

describe('NinjaOne webhook registration', () => {
  const originalAdapter = axios.defaults.adapter;
  const secrets = new Map<string, string>();
  let registered: RegisteredWebhook | undefined;
  let refusal: { status: number; data: unknown } | undefined;

  beforeAll(async () => {
    const provider = await getSecretProviderInstance();
    const key = (tenant: string, name: string) => `${tenant}/${name}`;
    vi.spyOn(provider, 'getTenantSecret').mockImplementation(
      async (tenant, name) => secrets.get(key(tenant, name)));
    vi.spyOn(provider, 'setTenantSecret').mockImplementation(async (tenant, name, value) => {
      secrets.set(key(tenant, name), value ?? '');
    });
    vi.spyOn(provider, 'deleteTenantSecret').mockImplementation(async (tenant, name) => {
      secrets.delete(key(tenant, name));
    });

    axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const respond = (status: number, data: unknown) =>
        ({ status, statusText: String(status), data, headers: {}, config });
      if (config.url?.endsWith('/oauth/token')) {
        return respond(200, { access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
      }
      if (config.method === 'put' && config.url === '/webhook') {
        const webhook: RegisteredWebhook = JSON.parse(config.data);
        // Real NinjaOne refuses this header name, whatever else is being tested.
        const reply = refusal ?? (webhook.headers.some(({ name }) => name === 'X-Alga-Webhook-Secret')
          ? HEADER_REFUSED
          : undefined);
        if (reply) {
          throw new AxiosError(
            `Request failed with status code ${reply.status}`, 'ERR_BAD_REQUEST', config, null,
            respond(reply.status, reply.data));
        }
        registered = webhook;
        return respond(204, '');
      }
      throw new Error(`Unexpected request to NinjaOne: ${config.method} ${config.url}`);
    };
  });

  beforeEach(() => {
    registered = undefined;
    refusal = undefined;
  });

  afterAll(() => {
    axios.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  /** Returns from NinjaOne's consent screen, as Connect and Reconnect both do. */
  async function authorize(fixture: Fixture): Promise<URL> {
    const csrf = uuidv4();
    secrets.set(`${fixture.tenantId}/ninjaone_oauth_state`, csrf);
    secrets.set(`${fixture.tenantId}/ninjaone_client_id`, 'client-id');
    secrets.set(`${fixture.tenantId}/ninjaone_client_secret`, 'client-secret');
    const url = new URL('http://localhost/api/integrations/ninjaone/callback');
    url.searchParams.set('code', 'code');
    url.searchParams.set('state', Buffer.from(JSON.stringify(
      { tenantId: fixture.tenantId, region: 'US', csrf, timestamp: Date.now() },
    )).toString('base64url'));

    const response = await oauthCallback(new NextRequest(url));
    const landing = new URL(response.headers.get('location')!);
    // The settings route itself, not a legacy URL that depends on a redirect.
    expect(landing.pathname).toBe('/msp/settings/integrations');
    expect(Object.fromEntries(landing.searchParams)).toMatchObject(
      { category: 'rmm', rmmProvider: 'ninjaone', ninjaone_status: 'success' });
    return landing;
  }

  async function storedIntegration(fixture: Fixture) {
    const row = await tenantDb(db, fixture.tenantId).table('rmm_integrations')
      .where({ provider: 'ninjaone' })
      .first('is_active', 'settings');
    return row as { is_active: boolean; settings: Record<string, string> };
  }

  /** Posts to the registered URL with the registered headers, overridden as given. */
  async function deliver(
    webhook: RegisteredWebhook,
    body: string,
    override?: (name: string, value: string) => [string, string] | null,
  ) {
    const headers = Object.fromEntries(webhook.headers.flatMap(({ name, value }) => {
      const header = override ? override(name, value) : [name, value] as [string, string];
      return header ? [header] : [];
    }));
    const response = await POST(new NextRequest(webhook.url, { method: 'POST', body, headers }));
    return { status: response.status, body: await response.json() };
  }

  it('accepts a delivery made with exactly what was registered', async () => {
    const fixture = await seed({ storedSecret: undefined });

    const landing = await authorize(fixture);

    expect(landing.searchParams.has('webhook_error')).toBe(false);
    const { settings } = await storedIntegration(fixture);
    expect(settings.webhookRegisteredAt).toBeTruthy();
    expect(isNinjaOneWebhookSetupRequired(settings)).toBe(false);
    // Without this the settings page shows the provider list and no status.
    expect(landing.searchParams.get('rmmProvider')).toBe('ninjaone');
    await expectDeviceDeleted(fixture, await deliver(registered!, nodeDeleted(fixture)));
  });

  it.each([
    ['no', () => null],
    ['a wrong', (name: string): [string, string] => [name, `Bearer ${'0'.repeat(64)}`]],
    ['a scheme-less', (name: string, value: string): [string, string] =>
      [name, value.replace(/^Bearer /, '')]],
  ])('rejects %s Authorization header', async (_label, override) => {
    const fixture = await seed({ storedSecret: undefined });
    await authorize(fixture);
    expect(registered!.headers.map((header) => header.name)).toEqual(['Authorization']);
    published.publishWorkflowEvent.mockClear();

    await expectRejected(fixture, () => deliver(registered!, nodeDeleted(fixture), override));
  });

  it.each([
    ['refuses the header name (400)', HEADER_REFUSED, 'registration_failed'],
    ['needs a system administrator (403)', NOT_ADMINISTRATOR, 'not_system_administrator'],
  ])('keeps the connection and reports a code when NinjaOne %s', async (_label, reply, code) => {
    const fixture = await seed({ storedSecret: undefined });
    refusal = reply;

    const landing = await authorize(fixture);

    expect(landing.searchParams.get('webhook_error')).toBe(code);
    const stored = await storedIntegration(fixture);
    expect(landing.toString()).not.toContain(stored.settings.webhookSecret);
    expect(landing.toString()).not.toMatch(/administrators|Header/);
    expect(stored.is_active).toBe(true);
    expect(stored.settings.webhookRegisteredAt).toBeUndefined();
    expect(isNinjaOneWebhookSetupRequired(stored.settings)).toBe(true);
  });

  it('keeps an earlier registration when registering again fails', async () => {
    const fixture = await seed({ storedSecret: undefined });
    await authorize(fixture);
    const earlier = (await storedIntegration(fixture)).settings;
    refusal = NOT_ADMINISTRATOR;

    const landing = await authorize(fixture);

    expect(landing.searchParams.get('webhook_error')).toBe('not_system_administrator');
    expect((await storedIntegration(fixture)).settings).toEqual(earlier);
  });

  it('reports an exception during registration as a failure', async () => {
    const fixture = await seed({ storedSecret: undefined });
    vi.mocked(registerNinjaOneWebhook).mockRejectedValueOnce(new Error('boom'));

    const landing = await authorize(fixture);

    expect(landing.searchParams.get('webhook_error')).toBe('registration_failed');
  });
});

describe('NinjaOne webhook payload validation', () => {
  it.each([
    ['an empty body', ''],
    ['invalid JSON', '{'],
    ['no organizationId', '{}'],
    ['a JSON null', 'null'],
  ])('answers %s with 401 before authentication and 400 after it', async (_label, body) => {
    const fixture = await seed();

    await expectRejected(fixture, () => post(fixture.tenantId, body));

    const response = await post(fixture.tenantId, body, legacyHeader(fixture.secret));
    expect(response.status).toBe(400);
  });
});
