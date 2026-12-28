/** @vitest-environment node */
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import scrubMigration from '../../../../migrations/20261227190100_scrub_inbound_delivery_credentials.cjs';

const fixture = vi.hoisted(() => ({
  trx: null as Knex.Transaction | null,
  tenant: '',
  role: 'read',
  values: new Map<string, string>(),
  dispatch: vi.fn(async () => ({ success: true })),
}));
vi.mock('@alga-psa/core/rateLimit', async original => ({
  ...(await original<typeof import('@alga-psa/core/rateLimit')>()),
  limitPublicIngress: async () => null,
}));
vi.mock('@alga-psa/core/secrets', async original => ({
  ...(await original<typeof import('@alga-psa/core/secrets')>()),
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (tenant: string, name: string) => fixture.values.get(`${tenant}/${name}`),
    setTenantSecret: async (tenant: string, name: string, value: string) => fixture.values.set(`${tenant}/${name}`, value),
  }),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => fixture.trx }));
vi.mock('@/lib/db', () => ({ runWithTenant: async (_: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/inboundWebhooks/tenantResolver', () => ({
  resolveInboundWebhookTenantSlug: async () => fixture.tenant,
}));
vi.mock('@alga-psa/db', async original => ({
  ...(await original<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: fixture.trx, tenant: fixture.tenant }),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) => fn({}, { tenant: fixture.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_: unknown, resource: string, action: string) => resource === 'inbound_webhook' && action === fixture.role,
}));
vi.mock('@/lib/inboundWebhooks/dispatcher', () => ({
  dispatchInboundWebhookHandler: fixture.dispatch,
  InboundWebhookActionError: Error,
  InboundWebhookMappingError: Error,
}));
vi.mock('@/lib/inboundWebhooks/rateLimitConfig', () => ({
  checkInboundWebhookRateLimit: async () => ({ allowed: true }),
}));
vi.mock('server/src/lib/api/middleware/runWithApiKeyOrSession', () => ({
  runWithApiKeyOrSession: async (_request: Request, action: () => unknown) => action(),
}));

import { processInboundWebhookRequest } from '@/lib/inboundWebhooks/requestProcessor';
import { getInboundDelivery, listInboundDeliveries, replayInboundDelivery, rotateExposedInboundWebhookSecret, upsertInboundWebhook } from '@/lib/actions/inboundWebhookActions';
import { GET as getDeliveryRoute } from '@/app/api/v1/inbound-webhooks/[id]/deliveries/[deliveryId]/route';
import { GET as listDeliveriesRoute } from '@/app/api/v1/inbound-webhooks/[id]/deliveries/route';

let db: Knex;
let tenantA: string;
let tenantB: string;

beforeAll(async () => { db = await createTestDbConnection({ recreate: false }); }, 600_000);
afterAll(async () => { await db?.destroy(); });

beforeEach(async () => {
  fixture.trx = await db.transaction();
  fixture.role = 'read';
  fixture.values.clear();
  fixture.dispatch.mockClear();
  tenantA = randomUUID();
  tenantB = randomUUID();
  fixture.tenant = tenantA;
  for (const tenant of [tenantA, tenantB]) {
    await fixture.trx('tenants').insert({ tenant, client_name: 'Credential fixture', email: `${tenant}@example.test` });
  }
});
afterEach(async () => { await fixture.trx?.rollback(); });

const rows = (tenant: string) => fixture.trx!('inbound_webhook_deliveries').where({ tenant });
const body = JSON.stringify({ event: 'fixture' });

async function seedWebhook(tenant: string, type: 'path_token' | 'hmac_sha256' | 'bearer') {
  const id = randomUUID();
  const secret = randomBytes(24).toString('hex');
  const secretName = `fixture-${id}`;
  fixture.values.set(`${tenant}/${secretName}`, secret);
  await fixture.trx!('inbound_webhooks').insert({
    tenant, inbound_webhook_id: id, slug: type, name: 'Fixture',
    auth_type: type, handler_type: 'direct_action',
    auth_config: {
      path_token: { token_vault_path: secretName, query_param: 'access' },
      bearer: { token_vault_path: secretName },
      hmac_sha256: { secret_vault_path: secretName, signature_header: 'x-custom-auth' },
    }[type],
  });
  return { id, secret };
}

async function send(slug: string, query: string, headers: Record<string, string> = {}) {
  const request = new NextRequest(`https://example.test/api/inbound/fixture/${slug}${query}`, {
    method: 'POST', body, headers,
  });
  return processInboundWebhookRequest({ request, tenantSlug: 'fixture', webhookSlug: slug });
}

async function seedLegacy(tenant: string, webhookId: string, secret: string) {
  const deliveryId = randomUUID();
  await fixture.trx!('inbound_webhook_deliveries').insert({
    tenant, delivery_id: deliveryId, inbound_webhook_id: webhookId, request_method: 'POST',
    request_path: `/api/inbound/fixture/path_token?access=${secret}`,
    request_headers: { 'x-alga-signature': 'old-signature', 'content-type': 'application/json' },
    request_body: JSON.parse(body), auth_status: 'verified', dispatch_status: 'dispatched',
  });
  return deliveryId;
}

it('T005/T006 scrubs verified, rejected and unknown ingress before persistence', async () => {
  const path = await seedWebhook(tenantA, 'path_token');
  expect((await send('path_token', `?access=${path.secret}&keep=ok`)).status).toBe(200);
  expect((await send('path_token', '?access=rejected-fixture')).status).toBe(401);
  expect((await send('unknown', '?opaque=unknown-fixture')).status).toBe(401);

  const hmac = await seedWebhook(tenantA, 'hmac_sha256');
  const signature = createHmac('sha256', hmac.secret).update(body).digest('hex');
  expect((await send('hmac_sha256', '', {
    'x-custom-auth': signature, 'x-alga-signature': 'fixture-default', 'content-type': 'application/json',
  })).status).toBe(200);

  const persisted = await rows(tenantA);
  expect(persisted).toHaveLength(4);
  expect(persisted.map(row => row.request_path)).toContain('/api/inbound/fixture/path_token');
  expect(persisted.map(row => row.request_path)).toContain('/api/inbound/fixture/path_token?keep=ok');
  expect(persisted.find(row => row.inbound_webhook_id === hmac.id)?.request_headers).toEqual({
    'content-type': 'application/json',
  });
  for (const value of [path.secret, 'rejected-fixture', 'unknown-fixture', signature, 'fixture-default']) {
    expect(JSON.stringify(persisted)).not.toContain(value);
  }
  const saved = persisted.find(row => row.request_path.endsWith('?keep=ok'));
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await getInboundDelivery(saved.delivery_id)).toMatchObject({
    requestPath: '/api/inbound/fixture/path_token?keep=ok',
  });
  const response = await listDeliveriesRoute(new Request('https://example.test/api/v1/inbound-webhooks/fixture/deliveries'), {
    params: Promise.resolve({ id: path.id }),
  });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toMatchObject({
    data: expect.arrayContaining([expect.objectContaining({
      requestPath: '/api/inbound/fixture/path_token?keep=ok',
    })]),
  });
  expect(JSON.stringify(result)).not.toContain(path.secret);
});

it('T007/T009 scrubs legacy results for read permission and replays the original body', async () => {
  const webhook = await seedWebhook(tenantA, 'path_token');
  const deliveryId = await seedLegacy(tenantA, webhook.id, webhook.secret);
  for (const result of [await getInboundDelivery(deliveryId), await listInboundDeliveries()]) {
    expect(result).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain(webhook.secret);
    expect(JSON.stringify(result)).not.toContain('old-signature');
    expect(JSON.stringify(result)).toContain('application/json');
  }
  const response = await getDeliveryRoute(new Request('https://example.test/api/v1/inbound-webhooks/fixture/deliveries/legacy'), {
    params: Promise.resolve({ id: webhook.id, deliveryId }),
  });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toMatchObject({
    data: {
      requestPath: '/api/inbound/fixture/path_token',
      requestHeaders: { 'content-type': 'application/json' },
    },
  });
  expect(JSON.stringify(result)).not.toContain(webhook.secret);
  expect(JSON.stringify(result)).not.toContain('old-signature');
  fixture.role = 'replay';
  expect(await replayInboundDelivery(deliveryId)).toMatchObject({ isReplay: true, replayedFrom: deliveryId });
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ body: JSON.parse(body) }));
  expect(JSON.stringify(await rows(tenantA).where({ is_replay: true }))).not.toContain(webhook.secret);
});

it('T008/T030 reruns tenant-scoped cleanup and rotation safely and invalidates both old tokens', async () => {
  const a = await seedWebhook(tenantA, 'path_token');
  const b = await seedWebhook(tenantB, 'path_token');
  const first = await seedLegacy(tenantA, a.id, a.secret);
  await rows(tenantA).where({ delivery_id: first }).update({ idempotency_key: 'old-signature' });
  await seedLegacy(tenantB, b.id, b.secret);
  const bBefore = await rows(tenantB);
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  const aAfter = await rows(tenantA).where({ delivery_id: first }).first();
  expect(aAfter.request_path).not.toContain(a.secret);
  expect(aAfter.request_headers).toEqual({ 'content-type': 'application/json' });
  expect(aAfter.idempotency_key).toBeNull();
  expect(aAfter.request_body).toEqual(JSON.parse(body));
  expect(await rows(tenantB)).toEqual(bBefore);
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await rows(tenantA).where({ delivery_id: first }).first()).toEqual(aAfter);
  await scrubMigration.scrubTenant(fixture.trx!, tenantB);

  for (const [tenant, webhook] of [[tenantA, a], [tenantB, b]] as const) {
    fixture.tenant = tenant;
    fixture.role = 'read';
    expect(await rotateExposedInboundWebhookSecret(webhook.id)).toHaveProperty('permissionError');
    fixture.role = 'update';
    const rotated = await rotateExposedInboundWebhookSecret(webhook.id);
    expect(rotated).toHaveProperty('secret', expect.any(String));
    const replacement = (rotated as { secret: string }).secret;
    expect(replacement).not.toBe(webhook.secret);
    expect(await rotateExposedInboundWebhookSecret(webhook.id)).toEqual({ secret: null });
    fixture.dispatch.mockClear();
    expect((await send('path_token', `?access=${webhook.secret}`)).status).toBe(401);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect((await send('path_token', `?access=${replacement}`)).status).toBe(200);
    fixture.role = 'read';
    expect(JSON.stringify(await listInboundDeliveries())).not.toContain(replacement);
    expect(await fixture.trx!('audit_logs').where({ tenant, record_id: webhook.id }).count('* as total').first())
      .toMatchObject({ total: '1' });
  }
});

it('T030 rotates HMAC only when exposure is confirmed', async () => {
  const webhook = await seedWebhook(tenantA, 'hmac_sha256');
  const config = fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: webhook.id });
  const before = await config.clone().first('auth_config');
  const signature = (secret: string) => ({ 'x-custom-auth': createHmac('sha256', secret).update(body).digest('hex') });
  fixture.role = 'update';
  expect(await rotateExposedInboundWebhookSecret(webhook.id)).toEqual({ secret: null });
  expect((await send('hmac_sha256', '', signature(webhook.secret))).status).toBe(200);

  await config.update({ auth_config: { ...before.auth_config, hmac_exposure_confirmed: true } });
  const rotated = await rotateExposedInboundWebhookSecret(webhook.id);
  expect(rotated).toHaveProperty('secret', expect.any(String));
  expect((await send('hmac_sha256', '', signature(webhook.secret))).status).toBe(401);
  expect((await send('hmac_sha256', '', signature((rotated as { secret: string }).secret))).status).toBe(200);
  expect(await rotateExposedInboundWebhookSecret(webhook.id)).toEqual({ secret: null });
});


it.each(['bearer', 'hmac_sha256'] as const)('%s preserves hexadecimal deduplication and correlation keys', async type => {
  const webhook = await seedWebhook(tenantA, type);
  const signature = createHmac('sha256', webhook.secret).update(body).digest('hex');
  const idempotencyKey = randomBytes(32).toString('hex');
  const correlationKey = randomBytes(32).toString('hex');
  const publicHeaders = { 'x-idempotency-key': idempotencyKey, 'x-correlation-id': correlationKey };
  const authHeaders = type === 'bearer'
    ? { authorization: 'Bearer ' + webhook.secret }
    : { 'x-custom-auth': signature };
  const headers = { ...publicHeaders, ...authHeaders, 'x-alga-signature': signature } as Record<string, string>;
  await fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: webhook.id })
    .update({ idempotency_source: { type: 'header', value: 'X-Idempotency-Key' } });

  const first = await send(type, '', headers);
  expect(first.status).toBe(200);
  const { delivery_id: deliveryId } = await first.json();
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
    idempotencyKey, headers: expect.objectContaining(publicHeaders),
  }));
  expect(await getInboundDelivery(deliveryId)).toMatchObject({
    idempotencyKey, requestHeaders: expect.objectContaining(publicHeaders),
  });

  // Model history written before the scrubber first ran.
  await rows(tenantA).where({ delivery_id: deliveryId }).update({
    request_headers: headers, request_credentials_scrubbed: false,
  });
  const legacy = await getInboundDelivery(deliveryId);
  expect(legacy).toMatchObject({ idempotencyKey, requestHeaders: publicHeaders });
  expect(JSON.stringify(legacy)).not.toContain(signature);
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await rows(tenantA).where({ delivery_id: deliveryId }).first()).toMatchObject({
    idempotency_key: idempotencyKey, request_headers: publicHeaders,
  });

  const duplicate = await send(type, '', headers);
  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toMatchObject({ delivery_id: deliveryId, duplicate: true });
  expect(fixture.dispatch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await rows(tenantA))).not.toContain(signature);
});

it.each(['path_token', 'hmac_sha256'] as const)('%s settings edits preserve pending remediation and its replacement', async type => {
  const webhook = await seedWebhook(tenantA, type);
  const flag = type === 'path_token' ? 'credential_rotation_required' : 'hmac_exposure_confirmed';
  const reference = type === 'path_token' ? 'token_vault_path' : 'secret_vault_path';
  const dbWebhook = () => fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: webhook.id });
  const storedAuth = async () => (await dbWebhook().first('auth_config')).auth_config;
  const original = await storedAuth();
  if (type === 'path_token') {
    await seedLegacy(tenantA, webhook.id, webhook.secret);
    await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  } else {
    await dbWebhook().update({ auth_config: { ...original, [flag]: true } });
  }
  fixture.role = 'update';
  const staleSettings = {
    inbound_webhook_id: webhook.id,
    slug: 'fixture-' + type.replaceAll('_', '-'),
    name: 'Edited before rotation',
    auth_type: type,
    auth_config: { type, ...original },
    handler_type: 'direct_action',
    handler_config: { type: 'direct_action', action: 'createTicket' },
  };
  expect(await upsertInboundWebhook(staleSettings)).toMatchObject({
    webhook: { name: 'Edited before rotation' }, secret: null,
  });
  expect(await storedAuth()).toMatchObject({ [flag]: true, [reference]: original[reference] });
  const credentialField = type === 'path_token' ? 'token' : 'secret';
  expect(await upsertInboundWebhook({
    ...staleSettings,
    auth_config: { ...staleSettings.auth_config, [credentialField]: webhook.secret },
  })).toHaveProperty('webhook');
  expect(await storedAuth()).toMatchObject({ [flag]: true, [reference]: original[reference] });

  const rotated = await rotateExposedInboundWebhookSecret(webhook.id);
  expect(rotated).toHaveProperty('secret', expect.any(String));
  const replacement = (rotated as { secret: string }).secret;
  const current = await storedAuth();
  expect(current[reference]).not.toBe(original[reference]);
  expect(await upsertInboundWebhook({ ...staleSettings, name: 'Edited after rotation' })).toMatchObject({
    webhook: { name: 'Edited after rotation' }, secret: null,
  });
  expect((await storedAuth())[reference]).toBe(current[reference]);
  expect(await storedAuth()).not.toHaveProperty(flag);
  expect(await rotateExposedInboundWebhookSecret(webhook.id)).toEqual({ secret: null });

  const sendWithSecret = (secret: string) => type === 'path_token'
    ? send(staleSettings.slug, '?access=' + secret)
    : send(staleSettings.slug, '', { 'x-custom-auth': createHmac('sha256', secret).update(body).digest('hex') });
  expect((await sendWithSecret(webhook.secret)).status).toBe(401);
  expect((await sendWithSecret(replacement)).status).toBe(200);
});
