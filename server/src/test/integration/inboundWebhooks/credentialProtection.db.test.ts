/** @vitest-environment node */
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import verifiedHeaderMigration from '../../../../migrations/20270101061820_scrub_verified_inbound_delivery_signature_aliases.cjs';
import rejectedHeaderMigration from '../../../../migrations/20261229200000_scrub_rejected_inbound_delivery_headers.cjs';
import rejectedPathMigration from '../../../../migrations/20261229190000_scrub_rejected_inbound_delivery_paths.cjs';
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

it('protects rejected and historical query credentials after a parameter rename', async () => {
  const settings = {
    slug: 'renamed-query',
    name: 'Rename fixture',
    auth_type: 'path_token',
    handler_type: 'direct_action',
    handler_config: { type: 'direct_action', action: 'createTicket' },
  };
  fixture.role = 'create';
  const created = await upsertInboundWebhook({
    ...settings, auth_config: { type: 'path_token', query_param: 'former_access' },
  });
  if (!('webhook' in created) || !created.secret) throw new Error('Fixture webhook creation failed');
  const id = created.webhook.inboundWebhookId;
  const token = created.secret;
  const webhook = () => fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: id });
  const original = await webhook().first('auth_config');

  fixture.role = 'update';
  expect(await upsertInboundWebhook({
    ...settings, inbound_webhook_id: id, auth_config: { type: 'path_token', query_param: 'current_access' },
  })).toMatchObject({ secret: null });
  expect(await webhook().first('auth_config')).toMatchObject({
    auth_config: { query_param: 'current_access', token_vault_path: original.auth_config.token_vault_path },
  });

  await webhook().update({ sample_capture_expires_at: new Date(Date.now() + 60_000) });
  const configBeforeRejection = await webhook().first();
  const encodedToken = '%' + token.charCodeAt(0).toString(16) + token.slice(1);
  const rejectedQuery = `?former_access=other&former%5Faccess=${encodedToken}&unexpected=${token}&keep=ok`;
  const pathname = '/api/inbound/fixture/renamed-query';
  expect((await send(settings.slug, rejectedQuery)).status).toBe(401);
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(await webhook().first()).toEqual(configBeforeRejection);

  const [rejected] = await rows(tenantA);
  expect(rejected).toMatchObject({
    auth_status: 'rejected_no_auth', dispatch_status: 'failed', request_path: pathname, request_body: null,
  });
  expect(JSON.stringify(rejected)).not.toContain(token);

  const historicalId = randomUUID();
  const otherTenant = await seedWebhook(tenantB, 'path_token');
  // Model records already marked scrubbed by the previous migrations.
  const historicalRow = {
    delivery_id: historicalId, inbound_webhook_id: id, request_method: 'POST',
    request_path: pathname + rejectedQuery, request_credentials_scrubbed: true,
    request_signature_headers: '[]', auth_status: 'rejected_no_auth', dispatch_status: 'failed',
  };
  await fixture.trx!('inbound_webhook_deliveries').insert([
    { ...historicalRow, tenant: tenantA },
    { ...historicalRow, tenant: tenantB, inbound_webhook_id: otherTenant.id },
  ]);

  fixture.role = 'read';
  const listRequest = new Request('https://example.test/api/v1/inbound-webhooks/fixture/deliveries');
  const list = await listInboundDeliveries();
  const restList = await listDeliveriesRoute(listRequest, { params: Promise.resolve({ id }) });
  expect(restList.status).toBe(200);
  const { data: restRows } = await restList.json();
  for (const deliveryId of [rejected.delivery_id, historicalId]) {
    const expected = { deliveryId, requestPath: pathname, authStatus: 'rejected_no_auth' };
    expect(list).toMatchObject({ data: expect.arrayContaining([expect.objectContaining(expected)]) });
    expect(restRows).toEqual(expect.arrayContaining([expect.objectContaining(expected)]));
    const detail = await getInboundDelivery(deliveryId);
    expect(detail).toMatchObject(expected);
    const restDetail = await getDeliveryRoute(listRequest, { params: Promise.resolve({ id, deliveryId }) });
    expect(restDetail.status).toBe(200);
    expect(await restDetail.json()).toEqual({ data: detail });
    expect(JSON.stringify(detail)).not.toContain(token);
  }
  expect(JSON.stringify([list, restRows])).not.toContain(token);
  expect(JSON.stringify([list, restRows])).not.toContain(encodedToken);

  const valid = await send(settings.slug,
    `?current%5Faccess=${encodedToken}&current_access=discard&former_access=${token}&keep=one&keep=two`);
  expect(valid.status).toBe(200);
  expect(fixture.dispatch).toHaveBeenCalledTimes(1);
  expect(await webhook().first('sample_payload')).toEqual({ sample_payload: JSON.parse(body) });
  const { delivery_id: verifiedId } = await valid.json();
  const verified = await rows(tenantA).where({ delivery_id: verifiedId }).first();
  expect(verified).toMatchObject({ request_path: pathname + '?keep=one&keep=two', auth_status: 'verified' });
  expect(JSON.stringify(verified)).not.toContain(token);
  expect(await getInboundDelivery(verifiedId)).toMatchObject({ requestPath: pathname + '?keep=one&keep=two' });

  const otherBefore = await rows(tenantB);
  await rejectedPathMigration.scrubTenant(fixture.trx!, tenantA);
  const repaired = await rows(tenantA).where({ delivery_id: historicalId }).first();
  expect(repaired.request_path).toBe(pathname);
  expect(await rows(tenantA).where({ delivery_id: verifiedId }).first()).toEqual(verified);
  expect(await rows(tenantB)).toEqual(otherBefore);
  expect(await webhook().first('auth_config')).toMatchObject({ auth_config: { credential_rotation_required: true } });

  fixture.role = 'update';
  expect(await rotateExposedInboundWebhookSecret(id)).toHaveProperty('secret', expect.any(String));
  expect((await send(settings.slug, `?current_access=${token}`)).status).toBe(401);
  await rejectedPathMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await rows(tenantA).where({ delivery_id: historicalId }).first()).toEqual(repaired);
  expect(await rotateExposedInboundWebhookSecret(id)).toEqual({ secret: null });
  expect(fixture.dispatch).toHaveBeenCalledTimes(1);
});

it('rejects the former HMAC header after a rename and protects delivery history', async () => {
  const settings = {
    slug: 'renamed-hmac',
    name: 'Rename fixture',
    auth_type: 'hmac_sha256',
    handler_type: 'direct_action',
    handler_config: { type: 'direct_action', action: 'createTicket' },
    idempotency_source: { type: 'header', value: 'x-idempotency-key' },
  };
  fixture.role = 'create';
  const created = await upsertInboundWebhook({
    ...settings, auth_config: { type: 'hmac_sha256', signature_header: 'x-former-hmac' },
  });
  if (!('webhook' in created) || !created.secret) throw new Error('Fixture webhook creation failed');
  const id = created.webhook.inboundWebhookId;
  const webhook = () => fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: id });

  const beforeRename = JSON.stringify([...fixture.values]);
  const original = await webhook().first('auth_config');
  fixture.role = 'update';
  expect(await upsertInboundWebhook({
    ...settings, inbound_webhook_id: id, auth_config: { type: 'hmac_sha256', signature_header: 'x-current-hmac' },
  })).toMatchObject({ secret: null });
  expect(JSON.stringify([...fixture.values]) === beforeRename).toBe(true);
  expect(await webhook().first('auth_config')).toMatchObject({
    auth_config: { signature_header: 'x-current-hmac', secret_vault_path: original.auth_config.secret_vault_path },
  });
  await webhook().update({ sample_capture_expires_at: new Date(Date.now() + 60_000) });

  const signature = createHmac('sha256', created.secret).update(body).digest('hex');
  const withoutSignature = (value: unknown) => !JSON.stringify(value).toLowerCase().includes(signature);
  const pathname = '/api/inbound/fixture/renamed-hmac';
  const beforeRejection = await webhook().first();
  const response = await send(settings.slug, '?diagnostic=discard', {
    'x-former-hmac': 'sha256=' + signature,
    'x-request-id': signature,
    'user-agent': signature,
    'content-type': 'application/json',
  });
  expect(response.status).toBe(401);
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(await webhook().first()).toEqual(beforeRejection);
  const [rejected] = await rows(tenantA);
  expect(withoutSignature(rejected)).toBe(true);
  expect(rejected).toMatchObject({
    auth_status: 'rejected_signature', dispatch_status: 'failed', handler_outcome: null,
    request_path: pathname, request_body: null, user_agent: null,
    request_headers: { 'content-type': 'application/json' },
  });

  const historical = [null, JSON.stringify(['x-alga-signature', 'x-current-hmac'])].map(policy => ({
    tenant: tenantA, delivery_id: randomUUID(), inbound_webhook_id: id,
    request_method: 'POST', request_path: pathname,
    request_headers: { 'X-Former-Hmac': 'sha256=' + signature, 'x-request-id': signature, 'content-type': 'application/json' },
    idempotency_key: signature, user_agent: signature,
    request_credentials_scrubbed: true, request_signature_headers: policy,
    auth_status: 'rejected_signature', dispatch_status: 'failed',
  }));
  await fixture.trx!('inbound_webhook_deliveries').insert(historical);

  fixture.role = 'read';
  const request = new Request('https://example.test/api/v1/inbound-webhooks/fixture/deliveries');
  const restList = await listDeliveriesRoute(request, { params: Promise.resolve({ id }) });
  expect(restList.status).toBe(200);
  const { data: restRows } = await restList.json();
  const actionList = await listInboundDeliveries();
  expect(actionList).toMatchObject({ data: expect.arrayContaining(
    [rejected, ...historical].map(row => expect.objectContaining({ deliveryId: row.delivery_id })),
  ) });
  expect(restRows).toHaveLength(3);
  expect(withoutSignature([actionList, restRows])).toBe(true);
  for (const { delivery_id: deliveryId } of [rejected, ...historical]) {
    const detail = await getInboundDelivery(deliveryId);
    const restDetail = await getDeliveryRoute(request, { params: Promise.resolve({ id, deliveryId }) });
    expect(restDetail.status).toBe(200);
    const result = await restDetail.json();
    expect(withoutSignature([detail, result])).toBe(true);
    expect(result).toEqual({ data: detail });
    expect(detail).toMatchObject({
      deliveryId, authStatus: 'rejected_signature', userAgent: null,
      requestHeaders: { 'content-type': 'application/json' },
    });
  }

  const correlation = randomBytes(32).toString('hex');
  const idempotencyKey = randomBytes(32).toString('hex');
  const validHeaders = {
    'x-current-hmac': signature, 'X-Former-Hmac': signature,
    'x-extra-diagnostic': 'ok, SHA256=' + signature.toUpperCase() + ', ready',
    'user-agent': 'sha256=' + signature,
    'x-correlation-id': correlation, 'x-idempotency-key': idempotencyKey,
    'x-request-id': correlation, 'x-trace-checksum': correlation,
  };
  const valid = await send(settings.slug, '?keep=one&keep=two', validHeaders);
  expect(valid.status).toBe(200);
  expect(fixture.dispatch).toHaveBeenCalledTimes(1);
  expect(await webhook().first('sample_payload')).toEqual({ sample_payload: JSON.parse(body) });
  const { delivery_id: verifiedId } = await valid.json();
  const verified = await rows(tenantA).where({ delivery_id: verifiedId }).first();
  expect(withoutSignature(verified)).toBe(true);
  const diagnostics = {
    'x-correlation-id': correlation, 'x-idempotency-key': idempotencyKey,
    'x-request-id': correlation, 'x-trace-checksum': correlation, 'x-extra-diagnostic': 'ok, ready',
  };
  expect(verified).toMatchObject({
    auth_status: 'verified', request_path: pathname + '?keep=one&keep=two', idempotency_key: idempotencyKey,
    request_headers: diagnostics, user_agent: null,
  });
  const duplicate = await send(settings.slug, '', validHeaders);
  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toMatchObject({ duplicate: true, delivery_id: verifiedId });
  expect(fixture.dispatch).toHaveBeenCalledTimes(1);

  const copiedKey = await send(settings.slug, '', { ...validHeaders, 'x-idempotency-key': 'sha256=' + signature });
  expect(copiedKey.status).toBe(200);
  const { delivery_id: copiedKeyId } = await copiedKey.json();
  expect(await rows(tenantA).where({ delivery_id: copiedKeyId }).first()).toMatchObject({
    auth_status: 'verified', idempotency_key: null, user_agent: null,
  });
  expect(withoutSignature(await rows(tenantA).where({ delivery_id: copiedKeyId }).first())).toBe(true);

  const [withAuthenticator, withoutAuthenticator] = [true, false].map(withCurrent => ({
    ...historical[1], delivery_id: randomUUID(), auth_status: 'verified', dispatch_status: 'dispatched',
    request_body: JSON.parse(body), request_path: pathname + '?keep=history',
    request_headers: {
      'X-Former-Hmac': [signature, 'SHA256=' + signature.toUpperCase()],
      ...(withCurrent
        ? { 'X-Current-Hmac': ['sha256=' + signature] }
        : { 'X-Alga-Signature': randomBytes(32).toString('hex') }),
      'x-correlation-id': correlation, 'x-extra-diagnostic': ['keep', signature, 'also keep'],
    },
  }));
  await fixture.trx!('inbound_webhook_deliveries').insert([withAuthenticator, withoutAuthenticator]);

  const actionHistory = await listInboundDeliveries();
  const restHistoryResponse = await listDeliveriesRoute(request, { params: Promise.resolve({ id }) });
  expect(restHistoryResponse.status).toBe(200);
  const restHistory = await restHistoryResponse.json();
  for (const result of [actionHistory, restHistory]) {
    expect(result).toMatchObject({ data: expect.arrayContaining(
      [verified, withAuthenticator, withoutAuthenticator].map(row => expect.objectContaining({
        deliveryId: row.delivery_id,
      })),
    ) });
    expect(withoutSignature(result)).toBe(true);
  }

  const readHistory = async (deliveryId: string) => {
    const detail = await getInboundDelivery(deliveryId);
    const result = await getDeliveryRoute(request, { params: Promise.resolve({ id, deliveryId }) });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ data: detail });
    expect(withoutSignature(detail)).toBe(true);
    return detail;
  };
  expect(await readHistory(verifiedId)).toMatchObject({
    requestPath: pathname + '?keep=one&keep=two', idempotencyKey, requestHeaders: diagnostics,
  });
  const knownHistory = await readHistory(withAuthenticator.delivery_id);
  expect(knownHistory).toMatchObject({
    requestHeaders: { 'x-correlation-id': correlation, 'x-extra-diagnostic': ['keep', 'also keep'] },
    idempotencyKey: null, userAgent: null,
  });
  const fingerprint = expect.stringMatching(/^legacy-sha256:[a-f0-9]{64}$/);
  const ambiguousHistory = await readHistory(withoutAuthenticator.delivery_id);
  expect(ambiguousHistory).toMatchObject({
    requestHeaders: { 'x-correlation-id': fingerprint, 'x-extra-diagnostic': ['keep', 'also keep'] },
    idempotencyKey: fingerprint, userAgent: null,
  });

  fixture.role = 'replay';
  for (const original of [verified, withoutAuthenticator]) {
    expect(await replayInboundDelivery(original.delivery_id)).toMatchObject({
      isReplay: true, replayedFrom: original.delivery_id, dispatchStatus: 'dispatched',
    });
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ body: JSON.parse(body) }));
    expect(withoutSignature(fixture.dispatch.mock.lastCall)).toBe(true);
  }
  expect(withoutSignature(await rows(tenantA).where({ is_replay: true }))).toBe(true);
  fixture.role = 'read';

  await fixture.trx!('inbound_webhooks').insert({
    tenant: tenantB, inbound_webhook_id: id, slug: settings.slug, name: settings.name,
    auth_type: 'hmac_sha256', auth_config: { signature_header: 'x-current-hmac' }, handler_type: 'direct_action',
  });
  await fixture.trx!('inbound_webhook_deliveries').insert(
    [historical[1], withoutAuthenticator].map(row => ({ ...row, tenant: tenantB })),
  );
  const otherBefore = await rows(tenantB);
  const configBeforeScrub = await webhook().first('auth_config');
  await rejectedHeaderMigration.scrubTenant(fixture.trx!, tenantA);
  await verifiedHeaderMigration.scrubTenant(fixture.trx!, tenantA);

  const tenantRows = () => rows(tenantA).orderBy('delivery_id');
  const scrubbed = await tenantRows();
  expect(withoutSignature(scrubbed)).toBe(true);
  for (const row of historical) {
    expect(scrubbed.find(item => item.delivery_id === row.delivery_id)).toMatchObject({
      request_headers: { 'content-type': 'application/json', 'x-request-id': expect.stringMatching(/^legacy-sha256:/) },
      idempotency_key: expect.stringMatching(/^legacy-sha256:/),
      user_agent: null,
    });
  }
  expect(scrubbed.find(row => row.delivery_id === verifiedId)).toEqual(verified);
  for (const original of [withAuthenticator, withoutAuthenticator]) {
    expect(scrubbed.find(row => row.delivery_id === original.delivery_id)).toMatchObject({
      request_signature_aliases_scrubbed: true,
    });
  }
  expect(await readHistory(withAuthenticator.delivery_id)).toEqual(knownHistory);
  expect(await readHistory(withoutAuthenticator.delivery_id)).toEqual(ambiguousHistory);
  expect(await rows(tenantB)).toEqual(otherBefore);
  expect(await webhook().first('auth_config')).toEqual(configBeforeScrub);
  await rejectedHeaderMigration.scrubTenant(fixture.trx!, tenantA);
  await verifiedHeaderMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await tenantRows()).toEqual(scrubbed);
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
    request_signature_headers: null, request_signature_aliases_scrubbed: false,
  });
  const legacy = await getInboundDelivery(deliveryId);
  const fingerprint = expect.stringMatching(/^legacy-sha256:[a-f0-9]{64}$/);
  expect(legacy).toMatchObject({
    idempotencyKey: fingerprint,
    requestHeaders: { 'x-idempotency-key': fingerprint, 'x-correlation-id': fingerprint },
  });
  expect(JSON.stringify(legacy)).not.toContain(signature);
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await rows(tenantA).where({ delivery_id: deliveryId }).first()).toMatchObject({
    idempotency_key: (legacy as { idempotencyKey: string }).idempotencyKey,
    request_headers: (legacy as { requestHeaders: object }).requestHeaders,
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


it.each(['renamed', 'unavailable'] as const)('protects legacy signatures with %s config across reads and backfill', async provenance => {
  const webhook = await seedWebhook(tenantA, 'hmac_sha256');
  const setup = fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: webhook.id });
  const stored = await setup.clone().first('auth_config');
  await setup.update({ auth_config: { ...stored.auth_config, signature_header: 'x-new-signature' } });
  const signature = createHmac('sha256', webhook.secret).update(body).digest('hex');
  const correlation = randomBytes(32).toString('hex');
  const deliveryId = randomUUID();
  const linkedWebhook = provenance === 'renamed' ? webhook.id : null;
  await fixture.trx!('inbound_webhook_deliveries').insert({
    tenant: tenantA, delivery_id: deliveryId, inbound_webhook_id: linkedWebhook,
    request_method: 'POST', request_path: '/fixture',
    request_headers: {
      'X-Old-Signature': 'sha256=' + signature,
      'x-correlation-id': correlation,
      'x-request-id': signature,
      'content-type': 'application/json',
    },
    user_agent: signature,
    idempotency_key: signature,
    request_body: JSON.parse(body), auth_status: 'verified', dispatch_status: 'dispatched',
    // An earlier version treated this row as fully scrubbed.
    request_credentials_scrubbed: true,
  });

  const getHistory = () => getInboundDelivery(deliveryId);
  const before = await getHistory();
  expect(before).toMatchObject({
    requestHeaders: {
      'content-type': 'application/json',
      'x-correlation-id': expect.stringMatching(/^legacy-sha256:/),
    },
    idempotencyKey: expect.stringMatching(/^legacy-sha256:/),
    userAgent: null,
  });
  expect(JSON.stringify(await listInboundDeliveries())).not.toContain(signature);
  expect(JSON.stringify(before)).not.toContain('old-signature');
  expect(JSON.stringify(before)).not.toContain(signature);

  if (linkedWebhook) {
    const response = await getDeliveryRoute(new Request('https://example.test/api/v1/inbound-webhooks/fixture/deliveries/legacy'), {
      params: Promise.resolve({ id: linkedWebhook, deliveryId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: before });
  }

  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  const sanitized = await rows(tenantA).where({ delivery_id: deliveryId }).first();
  expect(sanitized.request_signature_headers).toEqual(expect.arrayContaining(['x-alga-signature']));
  expect(JSON.stringify(sanitized)).not.toContain(signature);
  expect(await getHistory()).toEqual(before);
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await rows(tenantA).where({ delivery_id: deliveryId }).first()).toEqual(sanitized);

  fixture.role = 'replay';
  if (linkedWebhook) {
    expect(await replayInboundDelivery(deliveryId)).toMatchObject({ isReplay: true, replayedFrom: deliveryId });
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      body: JSON.parse(body), headers: sanitized.request_headers,
    }));
    expect(JSON.stringify(await rows(tenantA).where({ is_replay: true }))).not.toContain(signature);
  } else {
    expect(await replayInboundDelivery(deliveryId)).toHaveProperty('actionError');
    expect(fixture.dispatch).not.toHaveBeenCalled();
  }
});

it('uses the capture-time signature policy after renaming or deleting the webhook', async () => {
  const webhook = await seedWebhook(tenantA, 'hmac_sha256');
  const signature = createHmac('sha256', webhook.secret).update(body).digest('hex');
  const correlation = randomBytes(32).toString('hex');
  const response = await send('hmac_sha256', '', { 'x-custom-auth': signature, 'x-correlation-id': correlation });
  expect(response.status).toBe(200);
  const { delivery_id: deliveryId } = await response.json();
  await fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: webhook.id })
    .update({ auth_config: { signature_header: 'x-correlation-id' } });
  await rows(tenantA).where({ delivery_id: deliveryId }).update({
    request_credentials_scrubbed: false, request_signature_aliases_scrubbed: false,
    request_headers: { 'x-custom-auth': signature, 'x-correlation-id': correlation },
  });
  expect(await getInboundDelivery(deliveryId)).toMatchObject({ requestHeaders: { 'x-correlation-id': correlation } });
  await verifiedHeaderMigration.scrubTenant(fixture.trx!, tenantA);
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  expect(await rows(tenantA).where({ delivery_id: deliveryId }).first()).toMatchObject({
    request_headers: { 'x-correlation-id': correlation },
  });

  await rows(tenantA).where({ delivery_id: deliveryId }).update({ inbound_webhook_id: null });
  await fixture.trx!('inbound_webhooks').where({ tenant: tenantA, inbound_webhook_id: webhook.id }).delete();
  await scrubMigration.scrubTenant(fixture.trx!, tenantA);
  const read = await getInboundDelivery(deliveryId);
  expect(read).toMatchObject({ requestHeaders: { 'x-correlation-id': correlation } });
  expect(JSON.stringify(read)).not.toContain(signature);
});
