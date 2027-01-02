/**
 * Owner access at delivery for MCP event subscriptions: the real processor, seam, authorization functions
 * and schema. Stand-ins: the outbound HTTP target, the secret store and the email service.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';

const state = vi.hoisted(() => {
  // Read once at import: without it every tier check passes and the key gate is not the real one.
  process.env.EDITION = 'ee';
  return { send: vi.fn(), sendEmail: vi.fn() };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/core/secrets', async () => (await import('./helpers/secretStoreMock')).secretsModuleMock());
// The shared test aliases bind `@enterprise` to the CE stub, whose kernel ignores bundle rules; EE builds use this one.
vi.mock('@enterprise/lib/authorization/kernel', () => import('../../lib/authorization/kernel'));
vi.mock('@/lib/webhooks/transport', () => ({ sendWithValidatedRedirects: state.send }));
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getSystemEmailService: async () => ({ sendEmail: state.sendEmail }),
}));

import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { authorizeTicketRecordAccess, TicketRecordNotFoundError } from '@alga-psa/authorization/ticketRecordAuthorization';
import { unregisterBuiltinRuleResolver } from '@alga-psa/authorization/kernel/builtinRuleResolvers';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { createCoManagedSeatArrangement, setCoManagedSeatBoardScope } from '@alga-psa/co-managed';
import { CO_MANAGED_SEAT_RESOLVER_ID, registerCoManagedSeatAuthority } from '@alga-psa/co-managed/seatAuthority';
import { checkOwnerAccess } from 'server/src/lib/webhooks/ownerAccess';
import { processWebhookDeliveryJob } from 'server/src/lib/webhooks/processWebhookDeliveryJob';
import { webhookModel, type WebhookRecord } from 'server/src/lib/webhooks/webhookModel';
import type { WebhookDeliveryJob } from 'server/src/lib/webhooks/WebhookDeliveryQueue';
import { setMcpEventsEnabled } from '../../lib/mcp/events/settings';
import { upsertGrant } from '../../lib/mcp/oauth/grants';
import { archiveOrDeleteServicePrincipal } from '../../lib/service-principals/service';
import { evaluateServicePrincipalKeyGate, servicePrincipalKeyGate } from '../../lib/service-principals/boundary';
import { boot, createHuman, createPrincipal, harness, teardown } from './helpers/spHarness';
import { insertBoard, insertSubscription, insertTenantWebhook, registerOAuthClient, useHarnessDatabase } from './helpers/mcpSubscriptions';

const DATABASE = 'mcp_event_owner_access_test';
const DAY = 86_400_000;

const scoped = () => tenantDb(harness().db, harness().tenant);
const setPlan = (plan: string) => scoped().table('tenants').update({ plan });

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

async function insertComment(ticketId: string, userId: string, isInternal: boolean): Promise<string> {
  const { tenant } = harness();
  const [commentId, threadId] = [crypto.randomUUID(), crypto.randomUUID()];
  await harness().db.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    await db.table('comment_threads').insert({
      tenant, thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId, is_internal: isInternal, created_by: userId,
    });
    await db.table('comments').insert({
      tenant, comment_id: commentId, thread_id: threadId, ticket_id: ticketId, user_id: userId, author_type: 'internal',
      note: '[]', is_internal: isInternal, is_resolution: false,
    });
  });
  return commentId;
}

/** A published bundle rule on ticket reads, assigned to the user. */
async function narrowReads(userId: string, templateKey: string, config: Record<string, unknown>): Promise<void> {
  const { db, tenant } = harness();
  const { bundleId, revisionId } = await createAuthorizationBundle(db, { tenant, name: `mcp ${crypto.randomUUID()}`, actorUserId: userId });
  await upsertBundleRule(db, {
    tenant, bundleId, revisionId, resourceType: 'ticket', action: 'read', templateKey: templateKey as never, config, actorUserId: userId,
  });
  await publishBundleRevision(db as never, { tenant, bundleId, revisionId, actorUserId: userId });
  await createBundleAssignment(db, { tenant, bundleId, targetType: 'user', targetId: userId, actorUserId: userId });
}

async function humanSubscription(userId?: string): Promise<{ userId: string; grantId: string; row: WebhookRecord }> {
  const ownerUserId = userId ?? await createHuman();
  const grantId = await upsertGrant({ tenant: harness().tenant, userId: ownerUserId, clientId: await registerOAuthClient() });
  const row = await insertSubscription({ ownerKind: 'mcp_user', ownerUserId, ownerConnectionId: grantId });
  return { userId: ownerUserId, grantId, row };
}

async function deliver(row: WebhookRecord, payload: Record<string, unknown>, over: Partial<WebhookDeliveryJob> = {}) {
  return processWebhookDeliveryJob({
    webhookId: row.webhookId,
    eventId: crypto.randomUUID(),
    eventType: payload.comment_id ? 'ticket.comment.added' : 'ticket.created',
    occurredAt: new Date().toISOString(),
    tenantId: row.tenant,
    payload,
    attempt: 1,
    deliverAt: 0,
    ...over,
  });
}

const deliveries = (row: WebhookRecord) =>
  scoped().table('webhook_deliveries').where({ webhook_id: row.webhookId }).orderBy('attempted_at');
const reload = async (row: WebhookRecord) => (await webhookModel.getById(row.webhookId, row.tenant))!;

beforeAll(async () => {
  useHarnessDatabase(DATABASE);
  await boot(DATABASE);
  await setMcpEventsEnabled(harness().tenant, true, null);
  registerCoManagedSeatAuthority();
}, 600_000);
afterAll(teardown);

beforeEach(async () => {
  state.send.mockReset().mockResolvedValue({ ok: true, status: 204, headers: {}, text: '' });
  state.sendEmail.mockReset();
  await setPlan('pro');
});

describe('record refusals', () => {
  it('stops deliveries once the owner loses the board and keeps the row active', async () => {
    const { userId, row } = await humanSubscription();
    const ticketId = await insertTicket();
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'delivered' });

    await narrowReads(userId, 'selected_boards', { selectedBoardIds: [await insertBoard()] });
    for (let i = 0; i < 4; i += 1) {
      await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'skipped', reason: 'board_refused' });
    }

    expect(state.send).toHaveBeenCalledTimes(1);
    const log = await deliveries(row);
    expect(log.map((d) => d.status)).toEqual(['delivered', ...Array(4).fill('skipped_access')]);
    expect(log[1]).toMatchObject({ error_message: 'board_refused', request_headers: null, request_body: null, response_status_code: null });
    // Four in a row, yet the owner is still valid: the subscription is neither paused nor failing.
    expect(await reload(row)).toMatchObject({ isActive: true, failedDeliveries: 0, totalDeliveries: 1, autoDisabledAt: null });
  });

  it('skips a ticket that moved to a board the owner cannot read', async () => {
    const { userId, row } = await humanSubscription();
    await narrowReads(userId, 'selected_boards', { selectedBoardIds: [harness().ticket.boardId] });
    const ticketId = await insertTicket();
    // The event still names the board the ticket was on; the current row decides.
    const payload = { ticket_id: ticketId, board_id: harness().ticket.boardId };
    await expect(deliver(row, payload)).resolves.toEqual({ outcome: 'delivered' });

    await scoped().table('tickets').where({ ticket_id: ticketId }).update({ board_id: await insertBoard() });
    await expect(deliver(row, payload)).resolves.toEqual({ outcome: 'skipped', reason: 'board_refused' });
  });

  it('skips a ticket another relationship rule hides', async () => {
    const { userId, row } = await humanSubscription();
    await narrowReads(userId, 'own_or_assigned', {});
    const ticketId = await insertTicket();
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'skipped', reason: 'ticket_refused' });
    await scoped().table('tickets').where({ ticket_id: ticketId }).update({ assigned_to: userId });
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'delivered' });
  });

  it('delivers comments the owner may read and skips redacted, deleted, foreign and unnamed ones', async () => {
    const { userId, row } = await humanSubscription();
    const [ticketId, otherTicketId] = [await insertTicket(), await insertTicket()];
    const commentId = await insertComment(ticketId, userId, true);
    const refused = { outcome: 'skipped', reason: 'comment_refused' };

    await expect(deliver(row, { ticket_id: ticketId, comment_id: commentId })).resolves.toEqual({ outcome: 'delivered' });
    await expect(deliver(row, { ticket_id: otherTicketId, comment_id: commentId })).resolves.toEqual(refused);
    await expect(deliver(row, { ticket_id: ticketId }, { eventType: 'ticket.comment.added' }))
      .resolves.toEqual({ outcome: 'skipped', reason: 'unsupported_event' });

    await narrowReads(userId, 'selected_boards', { selectedBoardIds: [harness().ticket.boardId], redactedFields: ['comments'] });
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'delivered' });
    await expect(deliver(row, { ticket_id: ticketId, comment_id: commentId })).resolves.toEqual(refused);

    const { row: unrestricted } = await humanSubscription();
    await scoped().table('comments').where({ comment_id: commentId }).update({ deleted_at: new Date() });
    await expect(deliver(unrestricted, { ticket_id: ticketId, comment_id: commentId })).resolves.toEqual(refused);
  });

  it('refuses events that are not about a readable ticket', async () => {
    const { row } = await humanSubscription();
    await expect(deliver(row, { client_id: crypto.randomUUID() }, { eventType: 'client.created' }))
      .resolves.toEqual({ outcome: 'skipped', reason: 'unsupported_event' });
    await expect(deliver(row, { ticket_id: crypto.randomUUID() })).resolves.toEqual({ outcome: 'skipped', reason: 'ticket_missing' });
    expect(state.send).not.toHaveBeenCalled();
  });
});

describe('a co-managed seat technician', () => {
  let technicianId: string;

  beforeAll(async () => {
    const { db, tenant, ticket, adminRoleId } = harness();
    await scoped().table('co_managed_entitlements').insert({
      tenant, source: 'hosted', source_reference: `sub_${crypto.randomUUID()}`, capacity: 20,
      verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY),
    });
    const { arrangement_id: arrangementId } = await createCoManagedSeatArrangement(db, {
      sponsorTenant: tenant, clientId: ticket.clientId, operationId: crypto.randomUUID(), seats: 2,
    });
    await setCoManagedSeatBoardScope(db, { sponsorTenant: tenant, arrangementId, boards: [{ boardId: ticket.boardId, canCreate: true }] });
    technicianId = await createHuman(adminRoleId);
    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(trx, { tenant, userId: technicianId }, CO_MANAGED_SEAT_RESOLVER_ID);
      await tenantDb(trx, tenant).table('co_managed_seat_assignments').insert({
        tenant, assignment_id: crypto.randomUUID(), arrangement_id: arrangementId, user_id: technicianId, state: 'active',
      });
    });
  });

  it('holds no API credentials, so receives nothing', async () => {
    const { row } = await humanSubscription(technicianId);
    await expect(deliver(row, { ticket_id: await insertTicket() })).resolves.toEqual({ outcome: 'skipped', reason: 'credentials_refused' });
  });

  it('is refused an internal comment by the audience rule alone', async () => {
    const { row } = await humanSubscription(technicianId);
    const ticketId = await insertTicket();
    const author = await createHuman();
    const [internal, open] = [await insertComment(ticketId, author, true), await insertComment(ticketId, author, false)];
    // Without the seat resolver the credential rule cannot stop the technician; the comment check still must.
    unregisterBuiltinRuleResolver(CO_MANAGED_SEAT_RESOLVER_ID);
    try {
      await expect(deliver(row, { ticket_id: ticketId, comment_id: open })).resolves.toEqual({ outcome: 'delivered' });
      await expect(deliver(row, { ticket_id: ticketId, comment_id: internal })).resolves.toEqual({ outcome: 'skipped', reason: 'comment_refused' });
    } finally {
      registerCoManagedSeatAuthority();
    }
  });
});

describe('service principals and the real key gate', () => {
  const subscribe = async () => {
    const principal = await createPrincipal();
    const row = await insertSubscription({
      ownerKind: 'mcp_api_key', ownerUserId: principal.userId, ownerConnectionId: principal.apiKeyId,
    });
    return { principal, row, owner: { user_id: principal.userId, tenant: harness().tenant, user_type: 'service', is_inactive: false } };
  };

  it('follows the tenant tier', async () => {
    const { row, owner } = await subscribe();
    const ticketId = await insertTicket();
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'delivered' });
    await setPlan('essentials');
    await expect(evaluateServicePrincipalKeyGate(owner)).resolves.toEqual({ allowed: false, reason: 'tier' });
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'skipped', reason: 'principal_tier' });
    await setPlan('pro');
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'delivered' });
  });

  it('refuses an archived principal even while its user and key look active', async () => {
    const { principal, row, owner } = await subscribe();
    await scoped().table('service_principals').where({ user_id: principal.userId }).update({ archived_at: new Date() });
    await expect(evaluateServicePrincipalKeyGate(owner)).resolves.toEqual({ allowed: false, reason: 'archived' });
    await expect(servicePrincipalKeyGate(owner)).resolves.toBe(false);
    await expect(deliver(row, { ticket_id: await insertTicket() })).resolves.toEqual({ outcome: 'skipped', reason: 'principal_archived' });
  });

  it('refuses a key that is expired or used up', async () => {
    const { principal, row } = await subscribe();
    const ticketId = await insertTicket();
    const key = () => scoped().table('api_keys').where({ api_key_id: principal.apiKeyId });
    const refused = { outcome: 'skipped', reason: 'connection_inactive' };
    await key().update({ expires_at: new Date(Date.now() - 1000) });
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual(refused);
    await key().update({ expires_at: null, usage_limit: 5, usage_count: 5 });
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual(refused);
    await key().update({ usage_count: 4 });
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'delivered' });
  });

  it('a removed principal has nothing left to deliver to', async () => {
    const { principal, row } = await subscribe();
    await archiveOrDeleteServicePrincipal(harness().db, harness().tenant, principal.userId);
    await expect(deliver(row, { ticket_id: await insertTicket() })).resolves.toMatchObject({ outcome: 'abandoned' });
  });
});

describe('owner refusals', () => {
  it('pause the row after three in a row, without failures or an email, and a resumed row starts over', async () => {
    const { userId, row } = await humanSubscription();
    const ticketId = await insertTicket();
    await scoped().table('users').where({ user_id: userId }).update({ is_inactive: true });
    const refused = { outcome: 'skipped', reason: 'user_inactive' };

    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual(refused);
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual(refused);
    expect((await reload(row)).isActive).toBe(true);
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual(refused);

    const paused = await reload(row);
    expect(paused).toMatchObject({ isActive: false, autoDisabledAt: null, failedDeliveries: 0, totalDeliveries: 0 });
    expect(paused.subscriptionMeta).toMatchObject({ event_name: 'ticket_created', access_paused_at: expect.any(String) });
    expect(state.sendEmail).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toMatchObject({ outcome: 'abandoned' });

    await webhookModel.update(row.webhookId, row.tenant, { isActive: true });
    await deliver(row, { ticket_id: ticketId });
    expect((await reload(row)).isActive).toBe(true);
  });

  it('do not pause when a delivery came between them', async () => {
    const { userId, row } = await humanSubscription();
    const ticketId = await insertTicket();
    const setInactive = (is_inactive: boolean) => scoped().table('users').where({ user_id: userId }).update({ is_inactive });
    for (const inactive of [true, true, false, true, true]) {
      await setInactive(inactive);
      await deliver(row, { ticket_id: ticketId });
    }
    expect((await reload(row)).isActive).toBe(true);
  });

  it('cover a role without ticket:read and a user who is not internal', async () => {
    const ticketId = await insertTicket();
    const { row } = await humanSubscription(await createHuman(harness().emptyRoleId));
    await expect(deliver(row, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'skipped', reason: 'ticket_read_refused' });
    const { row: clientRow } = await humanSubscription(await createHuman(undefined, 'client'));
    await expect(deliver(clientRow, { ticket_id: ticketId })).resolves.toEqual({ outcome: 'skipped', reason: 'user_type_refused' });
  });

  it('do not include a suspended tenant', async () => {
    const { row } = await humanSubscription();
    const payload = { ticket_id: await insertTicket() };
    await scoped().table('tenants').update({ suspended_at: new Date() });
    try {
      // A held tenant runs no webhook at all: the processor drops the job before it reaches the owner.
      for (let i = 0; i < 3; i += 1) {
        await expect(deliver(row, payload)).resolves.toMatchObject({ outcome: 'abandoned' });
      }
      // The owner check still refuses on its own, and as a tenant refusal it never counts towards a pause.
      const job: WebhookDeliveryJob = {
        webhookId: row.webhookId, eventId: crypto.randomUUID(), eventType: 'ticket.created',
        occurredAt: new Date().toISOString(), tenantId: row.tenant, payload, attempt: 1, deliverAt: 0,
      };
      await expect(checkOwnerAccess(row, job))
        .resolves.toEqual({ outcome: 'deny', reason: 'tenant_suspended', scope: 'tenant' });
    } finally {
      await scoped().table('tenants').update({ suspended_at: null });
    }
    expect(state.send).not.toHaveBeenCalled();
    expect(await deliveries(row)).toEqual([]);
    expect((await reload(row)).isActive).toBe(true);
  });
});

it('skips an expired subscription', async () => {
  const { row } = await humanSubscription();
  await scoped().table('webhooks').where({ webhook_id: row.webhookId }).update({ expires_at: new Date(Date.now() - 1000) });
  await expect(deliver(row, { ticket_id: await insertTicket() })).resolves.toEqual({ outcome: 'skipped', reason: 'subscription_expired' });
  expect((await deliveries(row)).map((d) => d.status)).toEqual(['skipped_access']);
  expect(await reload(row)).toMatchObject({ isActive: true, failedDeliveries: 0 });
});

it('tells a refusal from a fault by error class', async () => {
  const user = await getUserWithRoles(await createHuman(), harness().tenant);
  await expect(authorizeTicketRecordAccess({
    trx: harness().db, tenant: harness().tenant, user: user as never, ticketId: crypto.randomUUID(), action: 'read',
  })).rejects.toBeInstanceOf(TicketRecordNotFoundError);

  const unreadable = { user_id: 'not-a-uuid', tenant: harness().tenant, user_type: 'service', is_inactive: false };
  await expect(evaluateServicePrincipalKeyGate(unreadable)).rejects.toThrow();
  await expect(servicePrincipalKeyGate(unreadable), 'authentication still fails closed').resolves.toBe(false);
});

it('retries a broken check up to the profile limit and writes no delivery row', async () => {
  const { row } = await humanSubscription();
  // Not a uuid, so the lookup itself fails: a fault, not a refusal.
  await scoped().table('webhooks').where({ webhook_id: row.webhookId }).update({ owner_connection_id: 'not-a-uuid' });
  const payload = { ticket_id: await insertTicket() };
  await expect(deliver(row, payload)).resolves.toMatchObject({ outcome: 'retry', errorMessage: 'Owner access check failed: DatabaseError' });
  await expect(deliver(row, payload, { attempt: 3 })).resolves.toMatchObject({ outcome: 'abandoned' });
  expect(await deliveries(row)).toEqual([]);
  expect(await reload(row)).toMatchObject({ isActive: true, failedDeliveries: 0 });
  expect(state.send).not.toHaveBeenCalled();
});

it('never matches another tenant\'s event', async () => {
  const { row } = await humanSubscription();
  const otherTenant = crypto.randomUUID();
  await harness().db('tenants').insert({ tenant: otherTenant, client_name: 'Other MSP', email: 'other@example.com', plan: 'pro' });
  expect((await webhookModel.listForEventType(row.tenant, 'ticket.created')).map((w) => w.webhookId)).toContain(row.webhookId);
  expect(await webhookModel.listForEventType(otherTenant, 'ticket.created')).toEqual([]);
  await expect(deliver(row, { ticket_id: await insertTicket() }, { tenantId: otherTenant })).resolves.toMatchObject({ outcome: 'abandoned' });
  expect(state.send).not.toHaveBeenCalled();
});

it('leaves tenant-owned webhooks alone', async () => {
  const row = await insertTenantWebhook(await createHuman());
  await expect(deliver(row, { ticket_id: crypto.randomUUID() })).resolves.toEqual({ outcome: 'delivered' });
});
