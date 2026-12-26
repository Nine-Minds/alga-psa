import crypto from 'crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { POST } from '@ee/app/api/webhooks/ninjaone/route';

/**
 * Authentication of POST /api/webhooks/ninjaone, against the real `jsonb`
 * settings column: a mock handing back a JSON string would hide the defect where
 * the stored secret was never read. Only event publishing is mocked.
 */

const published = vi.hoisted(() => ({
  publishEvent: vi.fn(async () => 'event-id'),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@shared/events/publisher', () => ({ publishEvent: published.publishEvent }));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: published.publishWorkflowEvent,
}));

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

const secretHeader = (secret: string) => ({ 'X-Alga-Webhook-Secret': secret });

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
      post(fixture.tenantId, nodeDeleted(fixture), secretHeader(String(storedSecret))));
  });

  it('3: rejects a request without credentials when a secret is stored', async () => {
    const fixture = await seed();

    await expectRejected(fixture, () => post(fixture.tenantId, nodeDeleted(fixture)));
  });

  it('4: rejects a wrong header and a wrong HMAC', async () => {
    const fixture = await seed();
    const body = nodeDeleted(fixture);

    await expectRejected(fixture, () =>
      post(fixture.tenantId, body, secretHeader('0'.repeat(64))));
    await expectRejected(fixture, () =>
      post(fixture.tenantId, body, { 'X-Ninja-Signature': sign(body, 'not-the-secret') }));
  });

  it('5: processes a request with the correct header', async () => {
    const fixture = await seed();

    const response = await post(
      fixture.tenantId, nodeDeleted(fixture), secretHeader(fixture.secret));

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

    await expectRejected(b, () => post(b.tenantId, nodeDeleted(a), secretHeader(a.secret)));
  });

  it("8: changes only tenant A for A's secret and URL", async () => {
    const a = await seed();
    const b = await seed({ organizationId: a.organizationId, deviceId: a.deviceId });
    const beforeB = await assetState(b);

    const response = await post(a.tenantId, nodeDeleted(a), secretHeader(a.secret));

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
      post(tenant, nodeDeleted(fixture), secretHeader(fixture.secret)));
  });

  it('10: rejects an unmapped organization until authenticated, then does not process it', async () => {
    const fixture = await seed();
    const body = nodeDeleted(fixture, 999_999_999);

    await expectRejected(fixture, () => post(fixture.tenantId, body));

    const before = await assetState(fixture);
    const response = await post(fixture.tenantId, body, secretHeader(fixture.secret));

    expect(response).toMatchObject({ status: 200, body: { processed: false } });
    expect(await assetState(fixture)).toEqual(before);
    expect(published.publishEvent).not.toHaveBeenCalled();
    expect(published.publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('11: rejects an inactive integration', async () => {
    const fixture = await seed({ isActive: false });

    await expectRejected(fixture, () =>
      post(fixture.tenantId, nodeDeleted(fixture), secretHeader(fixture.secret)));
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

    const response = await post(fixture.tenantId, body, secretHeader(fixture.secret));
    expect(response.status).toBe(400);
  });
});
