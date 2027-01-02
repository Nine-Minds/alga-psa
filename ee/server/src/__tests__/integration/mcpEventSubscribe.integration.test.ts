/**
 * `events/*` on the MCP server, from the JSON-RPC request to the signed delivery: real schema, credentials,
 * authorization, fan-out and delivery. Stand-ins: the client's callback, the secret store, the tenant IdP
 * and the event and delivery queues, whose jobs are handed to the real processor.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';

const state = vi.hoisted(() => {
  process.env.EDITION = 'ee';
  process.env.NEXT_PUBLIC_BASE_URL = 'https://alga.example.org';
  return {
    send: vi.fn(),
    agent: null as any,
    handlers: new Map<string, (event: unknown) => Promise<void>>(),
    jobs: [] as any[],
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/core/secrets', async () => (await import('./helpers/secretStoreMock')).secretsModuleMock());
vi.mock('@enterprise/lib/authorization/kernel', () => import('../../lib/authorization/kernel'));
vi.mock('@/lib/webhooks/transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('@/lib/mcp/loadRegistry', () => ({ loadMcpRegistry: async () => ({ entries: [] }) }));
vi.mock('@/lib/eventBus', () => ({
  getEventBus: () => ({
    subscribe: async (type: string, handler: any) => { state.handlers.set(type, handler); },
    unsubscribe: async () => undefined,
  }),
}));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: async (job: unknown) => { state.jobs.push(job); } }) },
}));
vi.mock('../../lib/mcp/idpToken', () => ({
  looksLikeJwt: (token: string) => token.startsWith('idp.'),
  authenticateAgentToken: async () => ({ ok: true, ctx: { resolved: state.agent, claims: {} } }),
}));

import { tenantDb } from '@alga-psa/db';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import Comment from '@alga-psa/tickets/models/comment';
import { NextRequest } from 'next/server';
import { registerWebhookSubscriber } from 'server/src/lib/eventBus/subscribers/webhookSubscriber';
import { processWebhookDeliveryJob } from 'server/src/lib/webhooks/processWebhookDeliveryJob';
import { signStandardWebhook } from 'server/src/lib/webhooks/sign';
import { webhookModel, type WebhookRecord } from 'server/src/lib/webhooks/webhookModel';
import { createAgent } from '../../lib/mcp/agents';
import { DIALECTS } from '../../lib/mcp/events/dialects';
import type { McpEventsOwner } from '../../lib/mcp/events/owner';
import { getMcpEventsSettings, setMcpEventsEnabled } from '../../lib/mcp/events/settings';
import { subscribe } from '../../lib/mcp/events/subscriptions';
import { handleMcpJsonRpc } from '../../lib/mcp/jsonRpcServer';
import { revokeGrant, upsertGrant } from '../../lib/mcp/oauth/grants';
import { mintAccessToken } from '../../lib/mcp/oauth/tokens';
import { insertBoard, registerOAuthClient, useHarnessDatabase } from './helpers/mcpSubscriptions';
import { secrets } from './helpers/secretStoreMock';
import { boot, createHuman, createPrincipal, harness, sha256, teardown } from './helpers/spHarness';

const DATABASE = 'mcp_event_subscribe_test';
const BASE = 'https://alga.example.org';
const DAY = 86_400_000;
const FORBIDDEN = -32024;
const [SECRET, NEXT_SECRET] = [1, 2].map((fill) => `whsec_${Buffer.alloc(32, fill).toString('base64')}`);

const scoped = () => tenantDb(harness().db, harness().tenant);
const newUrl = () => `https://client.example.org/callback/${crypto.randomUUID()}`;

interface Client {
  headers: Record<string, string>;
  owner: McpEventsOwner;
}

async function oauthClient(userId?: string): Promise<Client> {
  const { tenant } = harness();
  const ownerUserId = userId ?? await createHuman();
  const clientId = await registerOAuthClient();
  const grantId = await upsertGrant({ tenant, userId: ownerUserId, clientId });
  const token = await mintAccessToken({ base: BASE, tenant, userId: ownerUserId, clientId, grantId });
  return {
    headers: { authorization: `Bearer ${token}` },
    owner: { tenant, ownerKind: 'mcp_user', ownerUserId, ownerConnectionId: grantId },
  };
}

async function agentClient(): Promise<Client> {
  const { tenant, adminRoleId } = harness();
  const agent = await createAgent({ tenant, name: `agent ${crypto.randomUUID()}`, roleIds: [adminRoleId], createdBy: await createHuman() });
  state.agent = { tenant, agent, backingUserId: agent.service_user_id };
  return {
    headers: { authorization: 'Bearer idp.agent.token' },
    owner: { tenant, ownerKind: 'mcp_agent', ownerUserId: agent.service_user_id!, ownerConnectionId: agent.agent_id },
  };
}

async function apiKeyClient(roleId?: string): Promise<Client> {
  const principal = await createPrincipal({ roleId });
  return {
    headers: { 'x-api-key': principal.apiKey },
    owner: {
      tenant: harness().tenant, ownerKind: 'mcp_api_key', ownerUserId: principal.userId, ownerConnectionId: principal.apiKeyId,
    },
  };
}

async function rpc(client: Client, method: string, params?: unknown): Promise<any> {
  const response = await handleMcpJsonRpc(new NextRequest(`${BASE}/api/mcp`, {
    method: 'POST',
    headers: { ...client.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }) as never);
  expect(response.status).toBe(200);
  return response.json();
}

const subscribeParams = (over: Record<string, unknown> = {}, delivery: Record<string, unknown> = {}) => ({
  name: 'ticket.created',
  arguments: { board_id: harness().ticket.boardId },
  delivery: { mode: 'webhook', url: newUrl(), secret: SECRET, ...delivery },
  cursor: null,
  ...over,
});
const asChatGpt = { _meta: { 'io.modelcontextprotocol/clientCapabilities': { events: {} } } };

const rowByKey = (key: string) => scoped().table('webhooks').where({ subscription_key: key }).first();
const rowsOf = (client: Client) => scoped().table('webhooks').where({ owner_user_id: client.owner.ownerUserId });
const auditOf = (client: Client) => scoped().table('audit_logs')
  .where({ user_id: client.owner.ownerUserId, table_name: 'webhooks' }).orderBy('timestamp');

/** The client's callback: echoes challenges, takes events. */
const bodyOf = (call: any[]) => JSON.parse(call[0].body);
const challenges = () => state.send.mock.calls.filter((call) => bodyOf(call).type === 'verification');
const events = () => state.send.mock.calls.filter((call) => bodyOf(call).type !== 'verification').map(([request]) => request);
const respond = (status: number, body: unknown = '') =>
  ({ ok: status < 300, status, headers: {}, text: typeof body === 'string' ? body : JSON.stringify(body) });

async function insertTicket(boardId = harness().ticket.boardId): Promise<string> {
  const { tenant, ticket } = harness();
  const ticketId = crypto.randomUUID();
  await scoped().table('tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: `MCP-${ticketId.slice(0, 8)}`, title: 'Printer on fire',
    client_id: ticket.clientId, board_id: boardId, status_id: ticket.statusId, priority_id: ticket.priorityId,
    entered_at: new Date(),
  });
  return ticketId;
}

/** Publishes a bus event through the real fan-out and processes whatever it queued. */
async function emit(eventType: string, payload: Record<string, unknown>): Promise<void> {
  state.jobs = [];
  await state.handlers.get(eventType)!({
    id: crypto.randomUUID(), timestamp: new Date().toISOString(), eventType, payload: { tenantId: harness().tenant, ...payload },
  });
  for (const job of state.jobs) await processWebhookDeliveryJob(job);
}
const emitCreated = async () => {
  const ticketId = await insertTicket();
  await emit('TICKET_CREATED', { ticketId });
  return ticketId;
};

function expectSignedBy(request: any, signingSecrets: string[]): void {
  const { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature } = request.headers;
  expect(signature).toBe(signStandardWebhook(signingSecrets, id, timestamp, request.body));
}

beforeAll(async () => {
  useHarnessDatabase(DATABASE);
  await boot(DATABASE);
  await scoped().table('tenants').update({ plan: 'pro', service_principal_limit: 1000, licensed_user_count: 1000 });
  await registerWebhookSubscriber();
}, 600_000);
afterAll(teardown);

beforeEach(async () => {
  vi.restoreAllMocks();
  // Verification refuses to call out without a working limiter, and this suite has no Redis.
  vi.spyOn(TokenBucketRateLimiter.getInstance(), 'tryConsumeAtomic').mockResolvedValue({ allowed: true, remaining: 9 });
  state.jobs = [];
  state.send.mockReset().mockImplementation(async ({ body }: { body: string }) => {
    const { type, challenge } = JSON.parse(body);
    return type === 'verification' ? respond(200, { challenge }) : respond(204);
  });
  // Rows of other tests would match this test's events and count against the tenant.
  for (const { webhookId } of await webhookModel.listByTenant(harness().tenant)) {
    await webhookModel.delete(webhookId, harness().tenant);
  }
  await setMcpEventsEnabled(harness().tenant, true, null);
});

describe.each([
  ['an OAuth user', oauthClient],
  ['an agent', agentClient],
  ['an API key', apiKeyClient],
])('%s', (_label, connect) => {
  it('subscribes, receives, renews, rotates, expires and unsubscribes', async () => {
    const client = await connect();
    const params = subscribeParams();

    const { result } = await rpc(client, 'events/subscribe', params);
    expect(result).toEqual({
      resultType: 'complete', id: expect.stringMatching(/^sub_/), refreshBefore: expect.any(String), cursor: null, truncated: false,
    });
    expect(Date.parse(result.refreshBefore) - Date.now()).toBeGreaterThan(6.9 * DAY);
    expect(await rowByKey(result.id)).toMatchObject({
      owner_kind: client.owner.ownerKind, owner_user_id: client.owner.ownerUserId, owner_connection_id: client.owner.ownerConnectionId,
      created_by_user_id: client.owner.ownerUserId, delivery_profile: 'mcp_events', payload_mode: 'ids_only', is_active: true,
      event_types: ['ticket.created'], subscription_meta: { event_name: 'ticket.created', dialect: 'spec', arguments: params.arguments },
    });

    expect(challenges()).toHaveLength(1);
    const [[challenge]] = challenges();
    expect(challenge).toMatchObject({ url: params.delivery.url, method: 'POST', strictCallback: true });
    expect(challenge.headers['X-MCP-Subscription-Id']).toBe(result.id);
    expect(challenge.headers['webhook-id']).toMatch(/^msg_verification_[A-Za-z0-9_-]+$/);
    expectSignedBy(challenge, [SECRET]);

    const ticketId = await emitCreated();
    expect(events()).toHaveLength(1);
    expect(events()[0].headers['X-MCP-Subscription-Id']).toBe(result.id);
    expect(JSON.parse(events()[0].body)).toMatchObject({
      name: 'ticket.created', cursor: null, data: { ticket_id: ticketId, board_id: harness().ticket.boardId },
    });
    expectSignedBy(events()[0], [SECRET]);

    const renewed = await rpc(client, 'events/subscribe', { ...params, ttlMs: null, delivery: { ...params.delivery, secret: NEXT_SECRET } });
    expect(renewed.result).toMatchObject({ id: result.id, deliveryStatus: { active: true } });
    expect(Date.parse(renewed.result.refreshBefore) - Date.now()).toBeGreaterThan(29.9 * DAY);
    expect(challenges(), 'the endpoint was proved less than a day ago').toHaveLength(1);
    expect(await rowsOf(client)).toHaveLength(1);
    await emitCreated();
    expectSignedBy(events()[1], [NEXT_SECRET, SECRET]);

    await scoped().table('webhooks').where({ subscription_key: result.id }).update({ expires_at: new Date(Date.now() - 1000) });
    await emitCreated();
    expect(events()).toHaveLength(2);
    const expiredId = (await rowByKey(result.id)).webhook_id;
    const again = await rpc(client, 'events/subscribe', params);
    expect(again.result).toMatchObject({ id: result.id });
    expect(again.result).not.toHaveProperty('deliveryStatus');
    expect((await rowByKey(result.id)).webhook_id).not.toBe(expiredId);
    expect([...secrets.keys()].filter((key) => key.includes(expiredId))).toEqual([]);

    const { webhook_id: webhookId } = await rowByKey(result.id);
    const { secret: _secret, ...target } = params.delivery;
    for (let i = 0; i < 2; i += 1) {
      expect((await rpc(client, 'events/unsubscribe', { ...params, delivery: target })).result).toEqual({});
    }
    expect(await rowByKey(result.id)).toBeUndefined();
    expect([...secrets.keys()].filter((key) => key.includes(webhookId))).toEqual([]);

    const audit = await auditOf(client);
    expect(audit.map((row) => row.operation)).toEqual([
      'mcp_events.subscribe', 'mcp_events.renew', 'mcp_events.subscribe', 'mcp_events.unsubscribe', 'mcp_events.unsubscribe',
    ]);
    expect(audit[0]).toMatchObject({
      details: { owner_kind: client.owner.ownerKind, connection_id: client.owner.ownerConnectionId, event_name: 'ticket.created', decision: 'allow' },
    });
    const agentAudit = await scoped().table('mcp_agent_audit').where({ agent_id: client.owner.ownerKind === 'mcp_agent' ? client.owner.ownerConnectionId : crypto.randomUUID() });
    expect(agentAudit).toHaveLength(client.owner.ownerKind === 'mcp_agent' ? 5 : 0);
    const written = JSON.stringify([audit, agentAudit]);
    for (const hidden of [params.delivery.url, SECRET, NEXT_SECRET, harness().ticket.boardId]) expect(written).not.toContain(hidden);
  });
});

describe('the tenant switch', () => {
  it('hides and refuses everything while off, and never resumes what it paused', async () => {
    const client = await oauthClient();
    const params = subscribeParams();
    const capabilities = { tools: {}, events: {}, extensions: { 'io.modelcontextprotocol/events': {} } };
    expect((await rpc(client, 'initialize', {})).result.capabilities).toEqual(capabilities);
    expect((await rpc(client, 'server/discover')).result).toMatchObject({ resultType: 'complete', capabilities });
    expect((await rpc(client, 'events/list')).result.events).toHaveLength(14);
    const { result: { id } } = await rpc(client, 'events/subscribe', params);
    const { result: { id: failing } } = await rpc(client, 'events/subscribe', subscribeParams());
    await scoped().table('webhooks').where({ subscription_key: failing }).update({ is_active: false, auto_disabled_at: new Date() });
    const tenantRow = await webhookModel.insert({
      tenant: harness().tenant, name: 'own', url: 'https://customer.example.org', eventTypes: ['ticket.created'],
      signingSecret: 'x', createdByUserId: client.owner.ownerUserId,
    });

    await setMcpEventsEnabled(harness().tenant, false, client.owner.ownerUserId);
    expect(await getMcpEventsSettings(harness().tenant)).toEqual({ enabled: false });
    expect((await rowByKey(id)).is_active).toBe(false);
    expect((await webhookModel.getById(tenantRow.webhookId, tenantRow.tenant))!.isActive).toBe(true);
    expect((await rpc(client, 'initialize', {})).result.capabilities).toEqual({ tools: {} });
    for (const method of ['server/discover', 'events/list', 'events/subscribe', 'events/unsubscribe']) {
      expect((await rpc(client, method, params)).error).toEqual({ code: -32601, message: `Method not found: ${method}` });
    }
    expect(await scoped().table('audit_logs').where({ operation: 'mcp_events.switch_changed', user_id: client.owner.ownerUserId }).first())
      .toMatchObject({ changed_data: { mcp_events_enabled: false }, details: { paused_subscriptions: 2 } });

    await setMcpEventsEnabled(harness().tenant, true, client.owner.ownerUserId);
    expect((await rowByKey(id)).is_active).toBe(false);
    expect((await rpc(client, 'events/subscribe', params)).result.deliveryStatus).toEqual({ active: false });
    // Not even the row whose automatic pause a renewal would have lifted.
    const failingUrl = (await rowByKey(failing)).url;
    expect((await rpc(client, 'events/subscribe', subscribeParams({}, { url: failingUrl }))).result)
      .toMatchObject({ id: failing, deliveryStatus: { active: false } });
  });

  it('refuses a subscription when it goes off during the challenge', async () => {
    const client = await oauthClient();
    state.send.mockImplementation(async ({ body }: { body: string }) => {
      await setMcpEventsEnabled(harness().tenant, false, null);
      return respond(200, { challenge: JSON.parse(body).challenge });
    });
    expect((await rpc(client, 'events/subscribe', subscribeParams())).error.code).toBe(-32601);
    expect(await rowsOf(client)).toEqual([]);
  });

  it('holds back a row somebody resumed while it is off, without pausing it', async () => {
    const { result: { id } } = await rpc(await oauthClient(), 'events/subscribe', subscribeParams());
    const { webhook_id: webhookId } = await rowByKey(id);
    await setMcpEventsEnabled(harness().tenant, false, null);
    await webhookModel.update(webhookId, harness().tenant, { isActive: true });

    for (let i = 0; i < 4; i += 1) await emitCreated();
    expect(state.jobs).toHaveLength(1);
    expect(events()).toEqual([]);
    const log = await scoped().table('webhook_deliveries').where({ webhook_id: webhookId });
    expect(log.map((row) => [row.status, row.error_message])).toEqual(Array(4).fill(['skipped_access', 'events_disabled']));
    expect((await rowByKey(id)).is_active).toBe(true);

    await setMcpEventsEnabled(harness().tenant, true, null);
    await emitCreated();
    expect(events()).toHaveLength(1);
  });

  it('keeps the other settings of the workspace', async () => {
    const stored = JSON.stringify({ billing: { a: 1 }, mcp: { b: 2 } });
    // Second form: the object stored as a JSON string.
    for (const settings of [stored, JSON.stringify(stored)]) {
      await scoped().table('tenant_settings').update({ settings });
      await setMcpEventsEnabled(harness().tenant, true, null);
      expect((await scoped().table('tenant_settings').first('settings')).settings)
        .toEqual({ billing: { a: 1 }, mcp: { b: 2, events: { enabled: true } } });
    }
  });
});

describe('the settings route', () => {
  const call = async (method: 'GET' | 'PUT', userId: string, body?: unknown) => {
    const key = crypto.randomBytes(32).toString('hex');
    await scoped().table('api_keys').insert({
      tenant: harness().tenant, user_id: userId, api_key: sha256(key), description: 'settings', active: true,
    });
    const route = await import('server/src/app/api/v1/mcp/events/settings/route');
    const response = await route[method](new NextRequest(`${BASE}/api/v1/mcp/events/settings`, {
      method, headers: { 'x-api-key': key }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) as never);
    return { status: response.status, body: await response.json() };
  };

  it('lets an Admin read and change the switch, and nobody else', async () => {
    const [admin, other] = [await createHuman(), await createHuman(harness().emptyRoleId)];
    expect(await call('PUT', admin, { enabled: false })).toEqual({ status: 200, body: { data: { enabled: false } } });
    expect(await call('GET', admin)).toEqual({ status: 200, body: { data: { enabled: false } } });
    expect((await call('PUT', admin, { enabled: 'yes' })).status).toBe(400);
    expect((await call('PUT', other, { enabled: true })).status).toBe(401);
    expect((await call('GET', other)).status).toBe(401);
    expect(await getMcpEventsSettings(harness().tenant)).toEqual({ enabled: false });
  });
});

describe('refusals', () => {
  async function narrowToBoard(userId: string, boardId: string): Promise<void> {
    const { db, tenant } = harness();
    const { bundleId, revisionId } = await createAuthorizationBundle(db, { tenant, name: `mcp ${crypto.randomUUID()}`, actorUserId: userId });
    await upsertBundleRule(db, {
      tenant, bundleId, revisionId, resourceType: 'ticket', action: 'read', templateKey: 'selected_boards',
      config: { selectedBoardIds: [boardId] }, actorUserId: userId,
    });
    await publishBundleRevision(db as never, { tenant, bundleId, revisionId, actorUserId: userId });
    await createBundleAssignment(db, { tenant, bundleId, targetType: 'user', targetId: userId, actorUserId: userId });
  }

  async function roleWithout(resource: string): Promise<string> {
    const roleId = crypto.randomUUID();
    const { tenant, adminRoleId } = harness();
    await scoped().table('roles').insert({ tenant, role_id: roleId, role_name: `No ${resource} ${roleId.slice(0, 6)}`, msp: true, client: false });
    const kept = await scoped().table('role_permissions').where({ role_id: adminRoleId })
      .whereNotIn('permission_id', scoped().table('permissions').where({ resource }).select('permission_id')).pluck('permission_id');
    await scoped().table('role_permissions').insert(kept.map((permission_id: string) => ({ tenant, role_id: roleId, permission_id })));
    return roleId;
  }

  async function expectNothingSaved(client: Client): Promise<void> {
    expect(await rowsOf(client)).toEqual([]);
    expect(secrets.size).toBe(0);
  }

  it('needs mcp_event:subscribe, on every credential', async () => {
    const roleId = await roleWithout('mcp_event');
    for (const client of [await oauthClient(await createHuman(roleId)), await apiKeyClient(roleId)]) {
      for (const dialect of [{}, asChatGpt]) {
        expect((await rpc(client, 'events/subscribe', subscribeParams(dialect))).error)
          .toEqual({ code: FORBIDDEN, message: 'Not permitted for this event and arguments' });
      }
      expect((await auditOf(client))[0]).toMatchObject({
        operation: 'mcp_events.subscribe', details: { decision: 'deny', error_code: FORBIDDEN },
      });
      await expectNothingSaved(client);
    }
    expect(state.send).not.toHaveBeenCalled();
  });

  it('answers the same for an unreadable, a missing and an inactive board, and an unreadable ticket', async () => {
    const client = await oauthClient();
    const [readable, inactive] = [harness().ticket.boardId, await insertBoard()];
    const hiddenTicket = await insertTicket(inactive);
    const refused = async (args: Record<string, unknown>) => (await rpc(client, 'events/subscribe', subscribeParams({ arguments: args }))).error;
    const answer = { code: FORBIDDEN, message: 'Not permitted for this event and arguments' };

    await scoped().table('boards').where({ board_id: inactive }).update({ is_inactive: true });
    expect(await refused({ board_id: inactive })).toEqual(answer);
    await scoped().table('boards').where({ board_id: inactive }).update({ is_inactive: false });
    expect(await refused({ board_id: readable, ticket_id: hiddenTicket })).toMatchObject({ code: -32602 });

    await narrowToBoard(client.owner.ownerUserId, readable);
    expect(await refused({ board_id: inactive })).toEqual(answer);
    expect(await refused({ board_id: crypto.randomUUID() })).toEqual(answer);
    expect(await refused({ board_id: readable, ticket_id: hiddenTicket })).toEqual(answer);
    expect(await refused({ board_id: readable, ticket_id: crypto.randomUUID() })).toEqual(answer);
    await expectNothingSaved(client);
    expect(await refused({ board_id: readable, ticket_id: await insertTicket() })).toBeUndefined();
  });

  it.each([
    ['a wrong echo', respond(200, { challenge: 'nope' }), 'challenge_failed'],
    ['no JSON', respond(200, '<html>'), 'challenge_failed'],
    ['a 404', respond(404, 'private detail'), 'http_4xx'],
    ['a 500', respond(500, 'private detail'), 'http_5xx'],
    ['a timeout', new Error('The operation timed out'), 'timeout'],
    ['a bad certificate', Object.assign(new Error('x'), { code: 'CERT_HAS_EXPIRED' }), 'tls_error'],
    ['a private address', Object.assign(new Error('10.0.0.1 blocked'), { name: 'UnsafeWebhookTargetError' }), 'connection_refused'],
  ])('saves nothing after %s', async (_label, answer, reason) => {
    const client = await oauthClient();
    state.send.mockImplementation(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const failure = { message: 'Callback verification failed', data: { reason } };
    expect((await rpc(client, 'events/subscribe', subscribeParams())).error).toEqual({ code: -32027, ...failure });
    expect((await rpc(client, 'events/subscribe', subscribeParams(asChatGpt))).error).toEqual({ code: -32015, ...failure });
    await expectNothingSaved(client);
  });

  it('limits how often a caller can make the server call out', async () => {
    const client = await oauthClient();
    vi.spyOn(TokenBucketRateLimiter.getInstance(), 'tryConsumeAtomic').mockResolvedValue({ allowed: false, remaining: 0, retryAfterMs: 60_000 });
    expect((await rpc(client, 'events/subscribe', subscribeParams())).error)
      .toMatchObject({ code: -32025, data: { limit: 'verifications', retryAfterMs: 60_000 } });
    expect(state.send).not.toHaveBeenCalled();
  });

  it('removes the subscription when the connection is revoked during the challenge', async () => {
    const client = await oauthClient();
    state.send.mockImplementation(async ({ body }: { body: string }) => {
      await revokeGrant({ tenant: client.owner.tenant, userId: client.owner.ownerUserId });
      return respond(200, { challenge: JSON.parse(body).challenge });
    });
    expect((await rpc(client, 'events/subscribe', subscribeParams())).error.code).toBe(FORBIDDEN);
    await expectNothingSaved(client);
  });
});

describe('caps under concurrent subscribes', () => {
  const race = async (owners: McpEventsOwner[], caps: { perOwnerUser: number; perTenant: number }) => {
    const calls = await Promise.allSettled(owners.map((owner) =>
      subscribe(owner, subscribeParams(), { dialect: DIALECTS.spec, signalled: null, caps })));
    return {
      admitted: calls.filter((call) => call.status === 'fulfilled').length,
      refusals: calls.flatMap((call) => (call.status === 'rejected' ? [call.reason] : [])),
    };
  };

  it('admit exactly the free places of the owner', async () => {
    const { owner } = await oauthClient();
    const { admitted, refusals } = await race(Array(6).fill(owner), { perOwnerUser: 2, perTenant: 500 });
    expect(admitted).toBe(2);
    for (const refusal of refusals) expect(refusal).toMatchObject({ code: -32025, data: { limit: 'subscriptions', max: 2 } });
    expect(await scoped().table('webhooks').where({ owner_user_id: owner.ownerUserId })).toHaveLength(2);
    expect(secrets.size).toBe(2);
  });

  it('admit exactly the free places of the tenant, across owners', async () => {
    const owners = [(await oauthClient()).owner, (await oauthClient()).owner];
    const { admitted } = await race([...owners, ...owners, ...owners], { perOwnerUser: 50, perTenant: 3 });
    expect(admitted).toBe(3);
  });

  it('count paused rows, ignore expired ones and never block a renewal', async () => {
    const client = await oauthClient();
    const caps = { perOwnerUser: 1, perTenant: 500 };
    const params = subscribeParams();
    const call = (value: unknown) => subscribe(client.owner, value, { dialect: DIALECTS.spec, signalled: null, caps });
    const { id } = await call(params);
    await scoped().table('webhooks').where({ subscription_key: id }).update({ is_active: false });
    await expect(call(subscribeParams())).rejects.toMatchObject({ code: -32025 });
    await expect(call(params)).resolves.toMatchObject({ id });
    await scoped().table('webhooks').where({ subscription_key: id }).update({ expires_at: new Date(0) });
    await expect(call(subscribeParams())).resolves.toMatchObject({ cursor: null });
  });

  it('create one row when the same subscription is requested twice at once', async () => {
    const { owner } = await oauthClient();
    const params = subscribeParams();
    const results = await Promise.all([1, 2].map(() => subscribe(owner, params, { dialect: DIALECTS.spec, signalled: null })));
    expect(results[0].id).toBe(results[1].id);
    expect(await scoped().table('webhooks').where({ owner_user_id: owner.ownerUserId })).toHaveLength(1);
  });
});

describe('isolation', () => {
  it('keeps owners apart', async () => {
    const [one, two] = [await oauthClient(), await oauthClient()];
    const params = subscribeParams();
    const { result } = await rpc(one, 'events/subscribe', params);
    expect((await rpc(two, 'events/unsubscribe', params)).result).toEqual({});
    expect(await rowByKey(result.id)).toBeDefined();
    const second = await rpc(two, 'events/subscribe', params);
    expect(second.result.id).not.toBe(result.id);
    expect(challenges(), 'one owner\'s proof never counts for another').toHaveLength(2);
  });

  it('keeps tenants apart', async () => {
    const other = crypto.randomUUID();
    await harness().db('tenants').insert({ tenant: other, client_name: 'Other MSP', email: 'other@example.com', plan: 'pro' });
    const boardId = crypto.randomUUID();
    await tenantDb(harness().db, other).table('boards').insert({ tenant: other, board_id: boardId, board_name: 'Theirs', is_default: false, is_inactive: false, display_order: 1 });
    const client = await oauthClient();
    expect((await getMcpEventsSettings(other)).enabled).toBe(false);
    expect((await rpc(client, 'events/subscribe', subscribeParams({ arguments: { board_id: boardId } }))).error.code).toBe(FORBIDDEN);

    const { result } = await rpc(client, 'events/subscribe', subscribeParams());
    await setMcpEventsEnabled(other, false, null);
    expect((await rowByKey(result.id)).is_active).toBe(true);
  });
});

it('keeps a manual pause on renewal and lifts the one after failed deliveries', async () => {
  const client = await oauthClient();
  const params = subscribeParams();
  const { result: { id } } = await rpc(client, 'events/subscribe', params);
  const { webhook_id: webhookId } = await rowByKey(id);
  const status = async () => (await rpc(client, 'events/subscribe', params)).result.deliveryStatus;

  await webhookModel.update(webhookId, harness().tenant, { isActive: false });
  expect(await status()).toEqual({ active: false });
  await webhookModel.update(webhookId, harness().tenant, { isActive: true });
  await scoped().table('webhooks').where({ webhook_id: webhookId }).update({ is_active: false, auto_disabled_at: new Date() });
  expect(await status()).toEqual({ active: true });
});

it.each([
  ['a renewal', (client: Client, params: unknown) => rpc(client, 'events/subscribe', params)],
  ['a person', (_client: Client, _params: unknown, webhookId: string) =>
    webhookModel.update(webhookId, harness().tenant, { isActive: true })],
])('gives a row resumed by %s another day of failures before the next automatic pause', async (_label, resume) => {
  const client = await oauthClient();
  const params = subscribeParams();
  const { result: { id } } = await rpc(client, 'events/subscribe', params);
  const { webhook_id: webhookId } = await rowByKey(id);
  state.send.mockResolvedValue(respond(503));
  const age = (hours: number) => scoped().table('webhook_deliveries').where({ webhook_id: webhookId })
    .update({ attempted_at: new Date(Date.now() - hours * 3_600_000) });

  await emitCreated();
  await age(30);
  await emitCreated();
  expect(await rowByKey(id)).toMatchObject({ is_active: false, auto_disabled_at: expect.any(Date) });

  await resume(client, params, webhookId);
  await emitCreated();
  expect(await rowByKey(id)).toMatchObject({ is_active: true, auto_disabled_at: null });

  // An endpoint that stays broken is paused again, and a renewal of an active row does not put that off.
  await scoped().table('webhooks').where({ webhook_id: webhookId }).update({
    subscription_meta: harness().db.raw('subscription_meta || ?::jsonb', [
      JSON.stringify({ failures_counted_from: new Date(Date.now() - 26 * 3_600_000).toISOString() }),
    ]),
  });
  await age(25);
  await rpc(client, 'events/subscribe', params);
  await emitCreated();
  expect((await rowByKey(id)).is_active).toBe(false);
});

it('challenges again after a day', async () => {
  const client = await oauthClient();
  const params = subscribeParams();
  const { result: { id } } = await rpc(client, 'events/subscribe', params);
  const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
  await scoped().table('webhooks').where({ subscription_key: id })
    .update({ subscription_meta: harness().db.raw('subscription_meta || ?::jsonb', [JSON.stringify({ verified_at: old })]) });
  await rpc(client, 'events/subscribe', params);
  expect(challenges()).toHaveLength(2);
  expect(Date.parse((await rowByKey(id)).subscription_meta.verified_at)).toBeGreaterThan(Date.now() - 60_000);
});

it('sends webhook-id = eventId to a ChatGPT client, also after a renewal that does not say who it is', async () => {
  const client = await oauthClient();
  const params = subscribeParams();
  await rpc(client, 'events/subscribe', { ...params, ...asChatGpt });
  await rpc(client, 'events/subscribe', params);
  await emitCreated();
  expect(events()[0].headers['webhook-id']).toBe(JSON.parse(events()[0].body).eventId);
});

it('narrows events by the arguments', async () => {
  const client = await oauthClient();
  const ticketId = await insertTicket();
  await rpc(client, 'events/subscribe', subscribeParams({
    name: 'ticket.updated', arguments: { board_id: harness().ticket.boardId, ticket_id: ticketId, client_id: harness().ticket.clientId.toUpperCase() },
  }));
  await emit('TICKET_UPDATED', { ticketId: await insertTicket() });
  await emit('TICKET_UPDATED', { ticketId: await insertTicket(await insertBoard()) });
  expect(events()).toHaveLength(0);
  await emit('TICKET_UPDATED', { ticketId });
  expect(events()).toHaveLength(1);
});

it('sends ids only for an SLA breach', async () => {
  await rpc(await oauthClient(), 'events/subscribe', subscribeParams({ name: 'ticket.sla_stage_breached' }));
  const ticketId = await insertTicket();
  await emit('TICKET_SLA_STAGE_BREACHED', {
    ticketId, slaPolicyId: crypto.randomUUID(), stage: 'resolution',
    targetAt: '2026-05-07T10:00:00.000Z', breachedAt: '2026-05-07T11:30:00.000Z', overdueBySeconds: 5400,
  });
  expect(events()).toHaveLength(1);
  const body = JSON.parse(events()[0].body);
  expect(body.name).toBe('ticket.sla_stage_breached');
  expect(body.data).toEqual({ ticket_id: ticketId, board_id: harness().ticket.boardId, origin: null });
});

it('narrows ticket.unassigned to the removed user', async () => {
  const [removed, other] = [await createHuman(), await createHuman()];
  await rpc(await oauthClient(), 'events/subscribe', subscribeParams({
    name: 'ticket.unassigned', arguments: { board_id: harness().ticket.boardId, assigned_to: removed },
  }));
  const ticketId = await insertTicket();
  await emit('TICKET_UNASSIGNED', { ticketId, previousAssigneeId: other, previousAssigneeType: 'user' });
  expect(events()).toHaveLength(0);
  await emit('TICKET_UNASSIGNED', { ticketId, previousAssigneeId: removed, previousAssigneeType: 'user' });
  expect(events()).toHaveLength(1);
});

describe('a comment subscription without comment arguments', () => {
  /** As the bus carries it: the text and visibility come from the event, the author type from the stored row. */
  const emitComment = async (ticketId: string, commentId: string) => {
    const comment = await scoped().table('comments').where({ comment_id: commentId }).first();
    await emit('TICKET_COMMENT_ADDED', {
      ticketId, commentId, comment: { id: commentId, content: 'text', author: 'A', isInternal: comment.is_internal },
    });
    return comment.author_type;
  };

  it('delivers customer replies from the portal and by email, never staff replies or internal notes', async () => {
    const { db, tenant, ticket } = harness();
    const client = await oauthClient();
    await rpc(client, 'events/subscribe', subscribeParams({ name: 'ticket.comment.added' }));
    const ticketId = await insertTicket();
    const [staff, customer] = [await createHuman(), await createHuman(undefined, 'client')];
    const write = (user_id: string, is_internal: boolean) => Comment.insert(db, tenant, {
      ticket_id: ticketId, user_id, author_type: 'internal', is_internal, is_resolution: false, note: '[]',
    } as never);

    expect(await emitComment(ticketId, await write(staff, false))).toBe('internal');
    expect(await emitComment(ticketId, await write(staff, true))).toBe('internal');
    expect(events()).toHaveLength(0);

    const portalReply = await write(customer, false);
    expect(await emitComment(ticketId, portalReply)).toBe('client');
    expect(events()).toHaveLength(1);
    expect(JSON.parse(events()[0].body).data).toEqual({ ticket_id: ticketId, board_id: ticket.boardId, comment_id: portalReply, origin: null });

    // The inbound email path names an unmatched sender `contact`.
    const { comment_id: emailReply } = await db.transaction((trx) =>
      TicketModel.createComment({ ticket_id: ticketId, content: 'By email', author_type: 'contact' }, tenant, trx));
    expect(await emitComment(ticketId, emailReply)).toBe('client');
    expect(events()).toHaveLength(2);
  });
});
