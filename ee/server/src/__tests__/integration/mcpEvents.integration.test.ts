import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { createRequire } from 'node:module';

let db: Knex;
const schema = 'mcp_events_' + randomUUID().replaceAll('-', '');
const oauth = createRequire(import.meta.url)('../../../migrations/20260627170000_create_mcp_oauth.cjs');
const migration = createRequire(import.meta.url)('../../../migrations/20261220010000_mcp_events.cjs');
const tenant = randomUUID(), grantId = randomUUID(), userId = randomUUID();
const owner = { tenant, userId, kind: 'oauth' as const, connectionId: grantId };
const ticketId = randomUUID(), board_id = randomUUID(), commentId = randomUUID();
const mocks = vi.hoisted(() => ({ principal: vi.fn(), send: vi.fn(), authorize: vi.fn(), allowed: vi.fn(), permission: vi.fn(), project: vi.fn(), readable: vi.fn(), reply: vi.fn() }));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => db }));
vi.mock('@alga-psa/event-bus', () => ({ getEventBus: vi.fn() }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: async () => 'test-key' }));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({
  isTenantSuspended: async () => false,
  runWithTenant: (_: string, fn: () => unknown) => fn(),
  getUserWithRoles: async (user_id: string, tenant: string) =>
    db('users').where({ tenant, user_id }).first(),
}));
vi.mock('../../lib/service-principals/boundary', () => ({ servicePrincipalKeyGate: mocks.principal }));
vi.mock('@alga-psa/licensing/lifecycle', () => ({ isCoManagedAwaitingAcceptanceLazily: async () => false }));
vi.mock('@/lib/productAccess', () => ({ getTenantProduct: async () => 'psa' }));
vi.mock('@/lib/productSurfaceRegistry', () => ({ resolveProductApiBehavior: () => 'allowed' }));
vi.mock('@alga-psa/authorization/subject/principalKind', () => ({ mayHoldApiCredentials: () => true }));
vi.mock('@alga-psa/authorization/operationScope', () => ({ resolveOperationBoardIds: mocks.allowed }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({ authorizeTicketRecordAccess: mocks.authorize }));
vi.mock('@/lib/api/controllers/authorizationKernel', () => ({
  projectApiResourceRead: mocks.project, isAuthorizedProjectionFieldReadable: mocks.readable,
  reprojectUnderDecision: mocks.reply,
}));
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: mocks.permission }));
vi.mock('@/lib/webhooks/transport', () => ({ sendWithValidatedRedirects: mocks.send }));
import {
  issueRefreshToken, revokeByRefreshToken, revokeGrant, rotateRefreshToken, upsertGrant,
} from '../../lib/mcp/oauth/grants';
import { handleEventRpc } from '../../lib/mcp/events/rpc';
import { catalog } from '../../lib/mcp/events/protocol';
import { enqueue, drain } from '../../lib/mcp/events/worker';
import { listSubscriptions, manageSubscription } from '../../lib/mcp/events/subscriptions';

const params = {
  name: 'ticket.comment.added', arguments: { board_id },
  delivery: { mode: 'webhook', url: 'https://example.org/callback', secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
};
const rpc = async (method: string, args: Record<string, unknown> = {}) =>
  await handleEventRpc(owner, { id: 1, method, params: args }) as any;
const event = () => ({
  eventType: 'TICKET_COMMENT_ADDED', id: randomUUID(), timestamp: new Date(Date.now() + 5).toISOString(),
  payload: { tenantId: tenant, ticketId, comment: { id: commentId, isInternal: false } },
});
const subscribe = async () => {
  const result = await rpc('events/subscribe', params);
  expect(result.error).toBeUndefined();
  return result.result.id as string;
};

describe('MCP event subscriptions and delivery on PostgreSQL', () => {
  beforeAll(async () => {
    vi.stubEnv('VAULT_ADDR', '');
    vi.stubEnv('ALGA_VAULT_ADDR', '');
    // Only create and drop our unique schema, even on a shared test database.
    db = knex({ client: 'pg', connection: process.env.TEST_DATABASE_URL || process.env.DATABASE_URL, searchPath: [schema] });
    await db.raw('CREATE SCHEMA ??', [schema]);
    await db.raw(`
      CREATE TABLE users(tenant text, user_id uuid, user_type text, seat_reader boolean default false, is_inactive boolean default false);
      CREATE TABLE agents(tenant text, agent_id uuid, service_user_id uuid, active boolean);
      CREATE TABLE api_keys(tenant text, user_id uuid, api_key_id uuid, active boolean, expires_at timestamptz, usage_limit int, usage_count int);
      CREATE TABLE boards(tenant text, board_id uuid, board_name text, is_inactive boolean default false);
      CREATE TABLE tickets(tenant text, ticket_id uuid, board_id uuid, client_id uuid, status_id uuid, priority_id uuid,
        entered_by uuid, assigned_team_id uuid, assigned_to uuid, title text, ticket_number text, response_state text, attributes jsonb);
      CREATE TABLE comments(tenant text, ticket_id uuid, comment_id uuid, thread_id uuid, author_type text, is_internal boolean,
        publish_state text, note text, markdown_content text, deleted_at timestamptz);
      CREATE TABLE comment_threads(tenant text, ticket_id uuid, thread_id uuid, is_internal boolean);
    `);
    await oauth.up(db);
    await migration.up(db);
    await db('boards').insert({ tenant, board_id, board_name: 'Support' });
    await db('tickets').insert({ tenant, ticket_id: ticketId, board_id, title: 'Private ticket title' });
    await db('comment_threads').insert({ tenant, ticket_id: ticketId, thread_id: commentId, is_internal: false });
    await db('comments').insert({ tenant, ticket_id: ticketId, thread_id: commentId, comment_id: commentId,
      author_type: 'contact', is_internal: false, publish_state: 'published', note: 'Customer text' });
  });

  beforeEach(async () => {
    await db('mcp_event_subscriptions').del();
    await db('users').del();
    await db('users').insert({ tenant, user_id: userId, user_type: 'internal' });
    await db('agents').del();
    await db('api_keys').del();
    await db('mcp_oauth_refresh_tokens').del();
    await db('mcp_oauth_grants').del();
    await db('mcp_oauth_grants').insert({ tenant, user_id: userId, grant_id: grantId, client_id: 'test-client' });
    await db('comments').update({ author_type: 'contact', is_internal: false });
    await db('tickets').update({ board_id });
    vi.resetAllMocks();
    mocks.principal.mockResolvedValue(true);
    mocks.allowed.mockResolvedValue([board_id]);
    mocks.permission.mockResolvedValue(true);
    mocks.project.mockImplementation(({ record }) => record);
    mocks.readable.mockReturnValue(true);
    mocks.reply.mockImplementation((_, reply) => reply);
    mocks.send.mockImplementation(async ({ body }) => ({ status: 200, ok: true, text: body }));
  });

  afterAll(async () => {
    try { await migration.down(db); } finally {
      await db.raw('DROP SCHEMA ?? CASCADE', [schema]);
      await db.destroy();
      vi.unstubAllEnvs();
    }
  });

  it('can run the migration again without losing subscriptions or queued deliveries', async () => {
    await subscribe();
    await enqueue(event());
    await migration.up(db);
    expect(await db('mcp_event_subscriptions')).toHaveLength(1);
    expect(await db('mcp_event_deliveries')).toHaveLength(1);
  });

  it.each(['revocation', 'replay'])('cleans up after refresh token %s even after re-consent', async reason => {
    const token = await issueRefreshToken(grantId, tenant);
    await subscribe();
    await enqueue(event());
    if (reason === 'replay') {
      await rotateRefreshToken(token);
      await expect(rotateRefreshToken(token)).rejects.toMatchObject({ code: 'invalid_grant' });
    } else {
      await revokeByRefreshToken(token);
    }
    expect((await rpc('events/list')).error.code).toBe(-32003);
    await upsertGrant({ tenant, userId, clientId: 'test-client' });
    expect(await db('mcp_event_subscriptions')).toHaveLength(0);
    expect(await db('mcp_event_deliveries')).toHaveLength(0);
  });

  it('preserves other connections on disconnect', async () => {
    await subscribe();
    const other = await upsertGrant({ tenant, userId, clientId: 'other' });
    await handleEventRpc({ ...owner, connectionId: other }, { id: 2, method: 'events/subscribe', params });
    await enqueue(event());
    expect(await revokeGrant({ tenant, userId, grantId })).toBe(1);
    expect(await db('mcp_event_subscriptions').select('connection_id')).toEqual([{ connection_id: other }]);
    expect(await db('mcp_event_deliveries')).toHaveLength(1);
  });

  it('removes callbacks and queued deliveries when the grant is revoked', async () => {
    await subscribe();
    await enqueue(event());
    expect(await revokeGrant({ tenant, userId, grantId })).toBe(1);
    expect(await db('mcp_event_subscriptions')).toHaveLength(0);
    expect(await db('mcp_event_deliveries')).toHaveLength(0);
    expect((await rpc('events/list')).error.code).toBe(-32003);
  });

  it('discovers events, verifies a callback, refreshes, rotates and unsubscribes', async () => {
    expect((await rpc('events/list')).result.events.length).toBeGreaterThan(0);
    const id = await subscribe();
    const otherKey = 'whsec_' + Buffer.alloc(32, 2).toString('base64');
    const result = await rpc('events/subscribe', { ...params, delivery: { ...params.delivery, secret: otherKey } });
    expect(result.result.id).toBe(id);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const stored = JSON.stringify(await db('mcp_event_subscriptions'));
    expect(stored).not.toContain(params.delivery.url);
    expect(stored).not.toContain(otherKey);
    await enqueue(event());
    await drain(db);
    expect(mocks.send.mock.calls[1][0].headers['webhook-signature'].split(' ')).toHaveLength(2);
    expect(await listSubscriptions(tenant, randomUUID())).toHaveLength(0);
    expect(await manageSubscription(tenant, randomUUID(), id, 'stop')).toBe(0);
    for (let i = 0; i < 2; i++) expect((await rpc('events/unsubscribe', params)).result).toEqual({});
    expect(await db('mcp_event_deliveries')).toHaveLength(0);
  });

  it('sends identifiers only and deduplicates concurrent delivery', async () => {
    const subscription_id = await subscribe();
    const source = event();
    await Promise.all([enqueue(source), enqueue(source)]);
    await Promise.all([drain(db), drain(db)]);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    const body = JSON.parse(mocks.send.mock.calls[1][0].body);
    expect(body).toEqual({ name: params.name, eventId: source.id, timestamp: source.timestamp,
      data: { ticket_id: ticketId, subscription_id, comment_id: commentId } });
    const [summary] = await listSubscriptions(tenant, userId);
    expect(summary.recent).toHaveLength(1);
    expect(summary.recent[0].state).toBe('delivered');
    expect(summary).not.toHaveProperty('destination');
    expect(summary.recent[0]).not.toHaveProperty('ticket_id');
  });

  it.each(Object.entries(catalog).filter(([key]) => key !== 'TICKET_COMMENT_ADDED'))(
    'matches board and status filters before delivering %s', async (eventType, [name]) => {
      const status_id = randomUUID();
      const result = await rpc('events/subscribe', { ...params, name, arguments: { board_id, status_id } });
      const subscription_id = result.result.id;
      const source = { ...event(), eventType, payload: { tenantId: tenant, ticketId } };
      await enqueue(source);
      expect(await db('mcp_event_deliveries')).toHaveLength(0);
      await db('tickets').update({ status_id });
      await enqueue(source);
      await drain(db);
      expect(JSON.parse(mocks.send.mock.calls[1][0].body)).toEqual({
        eventId: source.id, name, timestamp: source.timestamp, data: { ticket_id: ticketId, subscription_id },
      });
    },
  );

  it.each(['ticket', 'filter', 'comment', 'role'])('suppresses delivery when access changes for %s', async reason => {
    await subscribe();
    await enqueue(event());
    if (reason === 'ticket') mocks.project.mockResolvedValue(null);
    if (reason === 'filter') mocks.readable.mockReturnValue(false);
    if (reason === 'comment') mocks.reply.mockReturnValue(null);
    if (reason === 'role') mocks.authorize.mockRejectedValue(new Error('Permission denied'));
    await drain(db);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect((await db('mcp_event_deliveries').first()).state).toBe('skipped');
  });

  it('keeps a manual pause through refresh and drops events from another tenant', async () => {
    const id = await subscribe();
    await manageSubscription(tenant, userId, id, 'pause');
    expect(await subscribe()).toBe(id);
    await enqueue(event());
    expect(await db('mcp_event_deliveries')).toHaveLength(0);
    await manageSubscription(tenant, userId, id, 'resume');
    const other = event();
    other.payload.tenantId = randomUUID();
    await enqueue(other);
    expect(await db('mcp_event_deliveries')).toHaveLength(0);
    await enqueue(event());
    expect(await db('mcp_event_deliveries')).toHaveLength(1);
    expect(await manageSubscription(tenant, userId, id, 'stop')).toBe(1);
    expect(await db('mcp_event_deliveries')).toHaveLength(0);
  });

  it.each(['pause', 'revoke', 'expire', 'move', 'internal', 'staff', 'denied', 'inactive'])('stops queued delivery on %s', async reason => {
    const id = await subscribe();
    await enqueue(event());
    if (reason === 'pause') await manageSubscription(tenant, userId, id, 'pause');
    if (reason === 'revoke') await revokeGrant({ tenant, userId, grantId });
    if (reason === 'expire') await db('mcp_event_subscriptions').update({ expires_at: new Date(0) });
    if (reason === 'move') await db('tickets').update({ board_id: randomUUID() });
    if (reason === 'internal') await db('comments').update({ is_internal: true });
    if (reason === 'staff') await db('comments').update({ author_type: 'internal' });
    if (reason === 'denied') mocks.permission.mockResolvedValue(false);
    if (reason === 'inactive') await db('users').update({ is_inactive: true });
    await drain(db);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    if (reason === 'revoke') expect(await db('mcp_event_subscriptions')).toHaveLength(0);
  });

  it.each([410, 413, 429, 503])('handles HTTP %s without changing the event ID', async status => {
    await subscribe();
    const source = event();
    await enqueue(source);
    mocks.send.mockResolvedValueOnce({ status, ok: false });
    await drain(db);
    await db('mcp_event_deliveries').update({ due_at: new Date(0) });
    await drain(db);
    const transient = status === 429 || status === 503;
    expect(mocks.send).toHaveBeenCalledTimes(transient ? 3 : 2);
    for (const [request] of mocks.send.mock.calls.slice(1)) expect(request.headers['webhook-id']).toBe(source.id);
    expect((await db('mcp_event_deliveries').first()).state).toBe(transient ? 'delivered' : 'failed');
  });

  it.each(['api_key', 'agent', 'oauth'] as const)('supports an existing %s connection, with isolated ownership and live revocation', async kind => {
    const connectionId = kind === 'oauth' ? grantId : randomUUID();
    if (kind === 'agent') {
      await db('users').update({ user_type: 'service' });
      await db('agents').insert({ tenant, agent_id: connectionId, service_user_id: userId, active: true });
    }
    if (kind === 'api_key') await db('api_keys').insert({ tenant, user_id: userId, api_key_id: connectionId, active: true });
    const identity = { ...owner, kind, connectionId };
    const request = { method: 'events/subscribe', params, id: 20 };
    const result = await handleEventRpc(identity, request);
    expect(result).toHaveProperty('result.id');
    await handleEventRpc({ ...identity, connectionId: randomUUID() }, { ...request, method: 'events/unsubscribe' });
    await handleEventRpc({ ...identity, tenant: randomUUID() }, { ...request, method: 'events/unsubscribe' });
    expect(await db('mcp_event_subscriptions')).toHaveLength(1);
    await enqueue(event());
    await drain(db);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    await enqueue(event());
    if (kind === 'agent') await db('agents').update({ active: false });
    if (kind === 'api_key') await db('api_keys').update({ expires_at: new Date(0) });
    if (kind === 'oauth') await revokeGrant({ tenant, userId, grantId });
    await drain(db);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(await handleEventRpc(identity, request)).toHaveProperty('error.code', -32003);
  });

  it('limits admin management to service accounts in the same tenant', async () => {
    const adminId = randomUUID();
    const id = await subscribe();
    expect(await listSubscriptions(tenant, adminId, true)).toHaveLength(0);
    expect(await manageSubscription(tenant, adminId, id, 'pause', true)).toBe(0);

    const serviceId = randomUUID();
    const connectionId = randomUUID();
    await db('users').insert({ tenant, user_id: serviceId, user_type: 'service' });
    await db('agents').insert({ tenant, agent_id: connectionId, service_user_id: serviceId, active: true });
    const service = { tenant, userId: serviceId, kind: 'agent' as const, connectionId };
    await handleEventRpc(service, { id: 2, method: 'events/subscribe', params });
    expect(mocks.principal).toHaveBeenCalled();
    const rows = await listSubscriptions(tenant, adminId, true);
    expect(rows).toHaveLength(1);
    expect(rows[0].connection_id).toBe(connectionId);
    expect(await manageSubscription(tenant, adminId, rows[0].id, 'pause')).toBe(0);
    expect(await manageSubscription(randomUUID(), adminId, rows[0].id, 'pause', true)).toBe(0);
    expect(await manageSubscription(tenant, adminId, rows[0].id, 'pause', true)).toBe(1);
  });

  it('rejects inaccessible boards and invalid callback verification before saving', async () => {
    mocks.allowed.mockResolvedValueOnce([]);
    expect((await rpc('events/subscribe', params)).error.code).toBe(-32003);
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.send.mockResolvedValueOnce({ status: 200, ok: true, text: '{}' });
    expect((await rpc('events/subscribe', params)).error.code).toBe(-32015);
    expect(await db('mcp_event_subscriptions')).toHaveLength(0);
  });
});
