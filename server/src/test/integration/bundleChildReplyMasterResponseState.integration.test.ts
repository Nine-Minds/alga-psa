/**
 * Plan pl-bd84b2ef — Bundled Child Reply Master Response State (T001–T004).
 *
 * DB-backed integration tests exercising:
 *  - T001: Inbound email (durable outbox) and client portal public replies on a
 *    sync_updates child move an open master from awaiting_client (and null) to
 *    awaiting_internal, emit exactly one master TICKET_RESPONSE_STATE_CHANGED
 *    event (with non-colliding outbox row on inbound email) that resumes an
 *    awaiting_client SLA pause, and emit no duplicate master event on a second
 *    child reply while the master is already awaiting_internal.
 *  - T002: Guard cases — link_only child, bundle with no settings row, internal
 *    note on a sync_updates child, and tenant with responseStateTrackingEnabled
 *    = false all leave the master response_state unchanged and emit no master
 *    TICKET_RESPONSE_STATE_CHANGED event.
 *  - T003: Closed master edge cases — inbound email and portal client replies
 *    on a sync_updates child leave a closed master closed with response_state =
 *    null when reopen_on_child_reply = false, and reopen only the master
 *    (leaving closed siblings closed) with response_state = awaiting_internal
 *    when reopen_on_child_reply = true.
 *  - T004: Return-trip symmetry — public staff reply on a sync_updates master
 *    mirrored via mirrorCommentToChild moves open children from awaiting_internal
 *    to awaiting_client while leaving closed children with response_state = null.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID, createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import {
  flushDeferredDeliveries,
  type WebhookHarnessState,
} from '../../../test-utils/webhookSinkHarness';

const state = vi.hoisted(() => ({
  db: null as any,
  handlers: new Map<string, (event: unknown) => Promise<void>>(),
  published: [] as Array<{ eventType: string; payload: any }>,
  jobs: [] as any[],
  pending: [] as Array<Promise<void>>,
  deferredErrors: [] as unknown[],
  secrets: new Map<string, string>(),
})) as WebhookHarnessState;

const authState = vi.hoisted(() => ({
  user: null as any,
  tenant: null as string | null,
  liveUpdates: [] as any[],
}));

const storageObjects = vi.hoisted(() => new Map<string, Buffer>());

vi.mock('@alga-psa/core/secrets', async () =>
  (await import('../../../test-utils/webhookSinkHarness')).secretsMockFactory(state));
vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));
vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('server/src/lib/analytics/posthog', () => ({ analytics: { capture: vi.fn() } }));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) =>
  (await import('../../../test-utils/webhookSinkHarness')).publishersMockFactory(state, await importOriginal()));
vi.mock('@/lib/eventBus', async () =>
  (await import('../../../test-utils/webhookSinkHarness')).eventBusMockFactory(state));

vi.mock('@alga-psa/shared/lib/email/senderAuthVerification', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  allowsContactSenderAttribution: () => true,
}));

vi.mock('@alga-psa/sla/services/slaBackendActions', () => ({
  dispatchSlaBackendActions: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getConnection: async () => state.db,
    createTenantKnex: async () => ({ knex: state.db, tenant: authState.tenant }),
  };
});
vi.mock('@/lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, getConnection: async () => state.db };
});
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: vi.fn(async () => state.db),
  destroyAdminConnection: vi.fn(async () => {}),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) => action(authState.user, { tenant: authState.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/auth/rbac', async () =>
  (await import('../../../test-utils/rbacStandIn')).rbacStandIn(vi.fn(async () => true)));

vi.mock('@alga-psa/tickets/lib/liveUpdates', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishTicketUpdate: vi.fn(async (update: any) => { authState.liveUpdates.push(update); }),
}));
vi.mock('@alga-psa/formatting/avatarUtils', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getClientLogoUrl: vi.fn().mockResolvedValue(null),
  getContactAvatarUrl: vi.fn().mockResolvedValue(null),
  getUserAvatarUrl: vi.fn().mockResolvedValue(null),
  getEntityImageUrlsBatch: vi.fn().mockResolvedValue(new Map()),
  getContactAvatarUrlsBatchAction: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(async () => ({
      exists: async (path: string) => storageObjects.has(path),
      upload: async (buffer: Buffer, path: string) => {
        storageObjects.set(path, Buffer.from(buffer));
        return { path, size: buffer.length, mime_type: 'message/rfc822' };
      },
      download: async (path: string) => {
        const buffer = storageObjects.get(path);
        if (!buffer) throw new Error(`object not found: ${path}`);
        return buffer;
      },
    })),
  },
  generateStoragePath: (_tenant: string, basePath: string, name: string) => `${basePath}/${Date.now()}-${name}`,
}));
vi.mock('@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider', () => ({
  resolveInboundReplyAcknowledgementDecider: vi.fn(async () => ({
    decide: async () => ({
      decision: 'NOT_ACK', source: 'default', attempted: false, reason: 'test', model: null, rawOutput: null, error: null,
    }),
  })),
}));

import { registerSlaSubscriber } from '../../lib/eventBus/subscribers/slaSubscriber';
import { addClientTicketComment } from '@alga-psa/client-portal/actions/client-portal-actions/client-tickets';
import { createComment as createMspComment } from '@alga-psa/tickets/actions/comment-actions/commentActions';
import { mirrorCommentToChild } from '@alga-psa/tickets/actions/ticketBundleUtils';
import { getConsolidatedTicketData } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY } from '@alga-psa/shared/lib/tickets/responseState';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { createCommentFromEmail } from '@alga-psa/shared/workflow/actions/emailWorkflowActions';

const paragraph = (text: string) => JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

describe('Bundled child reply master response_state & return-trip symmetry (T001–T004)', () => {
  const HOOK_TIMEOUT = 180_000;
  let db: Knex;
  let tenantId: string;
  let clientId: string;
  let staffUserId: string;
  let contactId: string;
  let clientUserId: string;
  let bareContactId: string;
  let bareContactEmail: string;
  let boardId: string;
  let openStatusId: string;
  let closedStatusId: string;
  let priorityId: string;
  let slaPolicyId: string;
  let providerId: string;

  const table = (name: string) => tenantDb(db, tenantId).table(name);
  const stateEvents = (ticketId?: string) =>
    state.published.filter(
      (e) => e.eventType === 'TICKET_RESPONSE_STATE_CHANGED' && (!ticketId || e.payload.ticketId === ticketId),
    );

  async function setTrackingEnabled(enabled: boolean) {
    const column = { responseStateTrackingEnabled: enabled };
    await db('tenant_settings')
      .insert({
        tenant: tenantId,
        ticket_display_settings: JSON.stringify(column),
        settings: JSON.stringify({}),
      })
      .onConflict('tenant')
      .merge({ ticket_display_settings: JSON.stringify(column), settings: JSON.stringify({}) });
  }

  async function createTicket(responseState: string | null, overrides: Record<string, unknown> = {}) {
    const ticketId = uuidv4();
    await table('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `BN-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title: 'Bundled test ticket',
      client_id: clientId,
      board_id: boardId,
      status_id: openStatusId,
      is_closed: false,
      priority_id: priorityId,
      response_state: responseState,
      entered_at: new Date(),
      updated_at: new Date(),
      ...overrides,
    });
    return ticketId;
  }

  async function getTicketRow(ticketId: string) {
    return table('tickets')
      .where({ ticket_id: ticketId })
      .first('ticket_id', 'status_id', 'is_closed', 'response_state', 'sla_paused_at', 'sla_total_pause_minutes');
  }

  async function setBundleSettings(masterTicketId: string, mode: 'sync_updates' | 'link_only', reopenOnChildReply = false) {
    await table('ticket_bundle_settings').insert({
      tenant: tenantId,
      master_ticket_id: masterTicketId,
      mode,
      reopen_on_child_reply: reopenOnChildReply,
    });
  }

  async function portalReply(ticketId: string, body = 'portal child reply') {
    authState.user = {
      user_id: clientUserId,
      user_type: 'client',
      email: `casey.${contactId}@example.com`,
      tenant: tenantId,
    };
    authState.tenant = tenantId;
    const result = await addClientTicketComment(ticketId, paragraph(body));
    expect(result).toBe(true);
  }

  async function setupProvider(): Promise<string> {
    const defaultsId = uuidv4();
    const id = uuidv4();
    await table('inbound_ticket_defaults').insert({
      id: defaultsId,
      tenant: tenantId,
      short_name: `bn-${defaultsId.slice(0, 6)}`,
      display_name: `BN Defaults ${defaultsId.slice(0, 6)}`,
      description: 'Bundle test defaults',
      board_id: boardId,
      status_id: openStatusId,
      priority_id: priorityId,
      client_id: clientId,
      entered_by: staffUserId,
      is_active: true,
      is_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await table('email_providers').insert({
      id,
      tenant: tenantId,
      provider_type: 'google',
      provider_name: `BN Provider ${id.slice(0, 6)}`,
      mailbox: `support-${id.slice(0, 6)}@example.com`,
      is_active: true,
      status: 'connected',
      inbound_ticket_defaults_id: defaultsId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await table('google_email_provider_config').insert({
      email_provider_id: id,
      tenant: tenantId,
      client_id: 'client-id',
      client_secret: 'secret',
      project_id: 'project-id',
      pubsub_topic_name: 'topic',
      pubsub_subscription_name: `sub-${id.slice(0, 6)}`,
      access_token: 'token',
      refresh_token: 'refresh',
      history_id: '1',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return id;
  }

  async function stageReply(ticketId: string, from: string, text = 'client email reply on child', headers: string[] = []) {
    const { stageInboundSourceMime } = await import('@alga-psa/shared/services/email/inboundEmailSourceStager');
    const { upsertInbox, upsertIngress } = await import('@alga-psa/shared/services/email/inboundEmailDurableStore');
    const { normalizeInboundMessageIdentity } = await import('@alga-psa/shared/services/email/inboundEmailIdentity');

    const originalMessageId = `orig-${randomUUID()}@example.com`;
    await table('email_sending_logs').insert({
      tenant: tenantId,
      message_id: `<${originalMessageId}>`,
      provider_id: providerId,
      provider_type: 'google',
      from_address: 'support@example.com',
      to_addresses: JSON.stringify([{ email: from }]),
      status: 'sent',
      sent_at: db.fn.now(),
      entity_type: 'ticket',
      entity_id: ticketId,
      rfc_message_id: `<${originalMessageId}>`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const messageId = `reply-${randomUUID()}@example.com`;
    // The staged source carries its wire headers to the sender-auth gate, so the reply
    // arrives the way a DKIM-aligned client mail does: the receiving MTA's own block.
    const fromDomain = from.split('@')[1];
    const rawMime = Buffer.from([
      `Authentication-Results: mx.google.com; dkim=pass header.d=${fromDomain}; spf=pass smtp.mailfrom=${fromDomain}; dmarc=pass header.from=${fromDomain}`,
      `From: Sender <${from}>`,
      'To: Support <support@example.com>',
      'Subject: Re: Bundled ticket',
      `Message-ID: <${messageId}>`,
      `In-Reply-To: <${originalMessageId}>`,
      `References: <${originalMessageId}>`,
      ...headers,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      text,
      '',
    ].join('\r\n'));

    const identity = normalizeInboundMessageIdentity({
      providerType: 'google',
      rfcMessageId: messageId,
      providerMessageId: messageId,
    })!;
    const ingress = await upsertIngress(db, {
      tenant: tenantId,
      provider_id: providerId,
      provider_type: 'google',
      ingress_key: `test:${messageId}`,
      provider_pointer: { messageId },
    });
    const staged = await stageInboundSourceMime({
      tenant: tenantId,
      providerId,
      providerType: 'google',
      normalizedMessageId: identity.normalized,
      rawMime,
    });
    const row = await upsertInbox(db, {
      tenant: tenantId,
      ingress_id: ingress.ingress_id,
      provider_id: providerId,
      provider_type: 'google',
      normalized_message_id: identity.normalized,
      provider_message_id: messageId,
      rfc_message_id: identity.rfcMessageId,
      source_object_key: staged.objectKey,
      source_sha256: createHash('sha256').update(rawMime).digest('hex'),
      source_size_bytes: staged.sizeBytes,
      source_staged_at: new Date(),
      envelope: { messageId },
    });
    return row.inbox_id as string;
  }

  async function processInbox(inboxId: string, owner = `owner-${randomUUID()}`) {
    const { processInboundInbox } = await import('@alga-psa/shared/services/email/inboundEmailCoreProcessor');
    return processInboundInbox({ tenantId, inboxId, owner, leaseTtlMs: 30_000, mode: 'enforce' } as any);
  }

  const outboxRows = (inboxId: string, eventKey?: string) =>
    eventKey
      ? table('inbound_email_outbox').where({ inbox_id: inboxId, event_key: eventKey })
      : table('inbound_email_outbox').where({ inbox_id: inboxId });

  async function dispatchOutboxRow(inboxId: string, outboxId: string) {
    const { processInboundOutboxJob } = await import('@alga-psa/shared/services/email/inboundEmailOutboxDispatcher');
    const result = await processInboundOutboxJob(
      {
        schemaVersion: 2,
        workType: 'publish_outbox',
        tenantId,
        recordId: outboxId,
        inboxId,
        jobId: `bn-${randomUUID()}`,
        enqueuedAt: new Date().toISOString(),
        attempt: 0,
        maxAttempts: 5,
      } as any,
      { signal: new AbortController().signal, renew: async () => true, registerPostgresLease: () => undefined },
    );
    expect(result.disposition).toBe('ack');
  }

  beforeAll(async () => {
    process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    db = await createTestDbConnection();
    state.db = db;

    tenantId = await createTenant(db, 'Bundle Master State Tenant');
    authState.tenant = tenantId;
    clientId = await createClient(db, tenantId, 'Bundle Client');
    staffUserId = await createUser(db, tenantId, { first_name: 'Sam', last_name: 'Staff', user_type: 'internal' });

    contactId = uuidv4();
    await table('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Casey Contact',
      email: `casey.${contactId}@example.com`,
      client_id: clientId,
    });
    clientUserId = await createUser(db, tenantId, {
      first_name: 'Casey',
      last_name: 'Contact',
      user_type: 'client',
      contact_id: contactId,
      email: `casey.${contactId}@example.com`,
    });

    bareContactId = uuidv4();
    bareContactEmail = `bare.${bareContactId}@example.com`;
    await table('contacts').insert({
      tenant: tenantId,
      contact_name_id: bareContactId,
      full_name: 'Bare Contact',
      email: bareContactEmail,
      client_id: clientId,
    });

    boardId = uuidv4();
    await table('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'Bundle Board' });
    openStatusId = uuidv4();
    await table('statuses').insert({
      tenant: tenantId,
      board_id: boardId,
      status_id: openStatusId,
      name: 'Open',
      status_type: 'ticket',
      is_closed: false,
      is_default: true,
      order_number: 1,
    });
    closedStatusId = uuidv4();
    await table('statuses').insert({
      tenant: tenantId,
      board_id: boardId,
      status_id: closedStatusId,
      name: 'Closed',
      status_type: 'ticket',
      is_closed: true,
      order_number: 100,
    });
    priorityId = uuidv4();
    await table('priorities').insert({
      tenant: tenantId,
      priority_id: priorityId,
      priority_name: 'Normal',
      color: '#808080',
      order_number: 1,
      created_by: staffUserId,
    });
    slaPolicyId = uuidv4();
    await table('sla_policies').insert({
      tenant: tenantId,
      sla_policy_id: slaPolicyId,
      policy_name: 'Bundle SLA Policy',
    });
    providerId = await setupProvider();

    await registerSlaSubscriber();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    state.published.length = 0;
    state.jobs.length = 0;
    authState.liveUpdates.length = 0;
    authState.tenant = tenantId;
    await setTrackingEnabled(true);
  });

  afterEach(async () => {
    await flushDeferredDeliveries(state);
  });

  // ---- T001: Open sync_updates master propagation, SLA resume, idempotency ----

  it('T001a: durable inbound email reply on sync_updates child transitions open master to awaiting_internal with non-colliding outbox row, resumes awaiting_client SLA pause, and suppresses duplicate master events', async () => {
    const pausedAt = new Date(Date.now() - 10 * 60 * 1000);
    const resolutionDue = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const masterId = await createTicket('awaiting_client', {
      sla_policy_id: slaPolicyId,
      sla_paused_at: pausedAt,
      sla_started_at: new Date(Date.now() - 30 * 60 * 1000),
      sla_resolution_due_at: resolutionDue,
    });
    const child1Id = await createTicket('awaiting_client', { master_ticket_id: masterId });
    const child2Id = await createTicket('awaiting_client', { master_ticket_id: masterId });
    await setBundleSettings(masterId, 'sync_updates', false);

    // 1. First child replies via durable inbound email
    const inbox1 = await stageReply(child1Id, bareContactEmail, 'First child email reply');
    const result1 = await processInbox(inbox1);
    expect(result1, JSON.stringify(result1)).toMatchObject({ outcome: 'replied' });

    expect((await getTicketRow(child1Id)).response_state).toBe('awaiting_internal');
    expect((await getTicketRow(masterId)).response_state).toBe('awaiting_internal');

    // Both outbox rows persisted cleanly without colliding on event_key
    const childOutbox = await outboxRows(inbox1, 'response-state-changed');
    const masterOutbox = await outboxRows(inbox1, BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY);
    expect(childOutbox).toHaveLength(1);
    expect(masterOutbox).toHaveLength(1);
    expect(childOutbox[0].payload).toMatchObject({
      tenantId,
      ticketId: child1Id,
      previousResponseState: 'awaiting_client',
      newResponseState: 'awaiting_internal',
    });
    expect(masterOutbox[0].payload).toMatchObject({
      tenantId,
      ticketId: masterId,
      previousResponseState: 'awaiting_client',
      newResponseState: 'awaiting_internal',
    });

    // Dispatch both outbox rows -> SLA subscriber resumes the master's awaiting_client pause
    await dispatchOutboxRow(inbox1, String(childOutbox[0].outbox_id));
    await dispatchOutboxRow(inbox1, String(masterOutbox[0].outbox_id));
    await flushDeferredDeliveries(state);

    expect(stateEvents(child1Id)).toHaveLength(1);
    expect(stateEvents(masterId)).toHaveLength(1);
    const masterAfterResume = await getTicketRow(masterId);
    expect(masterAfterResume.sla_paused_at).toBeNull();

    // 2. Second child replies while master is already awaiting_internal -> no duplicate master event/outbox row
    const inbox2 = await stageReply(child2Id, bareContactEmail, 'Second child email reply');
    const result2 = await processInbox(inbox2);
    expect(result2, JSON.stringify(result2)).toMatchObject({ outcome: 'replied' });

    expect((await getTicketRow(child2Id)).response_state).toBe('awaiting_internal');
    expect((await getTicketRow(masterId)).response_state).toBe('awaiting_internal');
    expect(await outboxRows(inbox2, 'response-state-changed')).toHaveLength(1);
    expect(await outboxRows(inbox2, BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY)).toHaveLength(0);
    expect(stateEvents(masterId)).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('T001b: client portal reply on sync_updates child transitions open master from awaiting_client (and null) to awaiting_internal, resumes SLA pause, and is idempotent on repeat replies', async () => {
    // Open master starting in awaiting_client with active SLA pause
    const masterA = await createTicket('awaiting_client', {
      sla_policy_id: slaPolicyId,
      sla_paused_at: new Date(Date.now() - 5 * 60 * 1000),
      sla_started_at: new Date(Date.now() - 20 * 60 * 1000),
      sla_resolution_due_at: new Date(Date.now() + 60 * 60 * 1000),
    });
    const childA = await createTicket('awaiting_client', { master_ticket_id: masterA });
    await setBundleSettings(masterA, 'sync_updates', false);

    await portalReply(childA, 'First portal reply');
    await flushDeferredDeliveries(state);

    expect((await getTicketRow(childA)).response_state).toBe('awaiting_internal');
    const masterARow = await getTicketRow(masterA);
    expect(masterARow.response_state).toBe('awaiting_internal');
    expect(masterARow.sla_paused_at).toBeNull();
    expect(stateEvents(masterA)).toHaveLength(1);
    expect(stateEvents(masterA)[0].payload).toMatchObject({
      tenantId,
      ticketId: masterA,
      previousResponseState: 'awaiting_client',
      newResponseState: 'awaiting_internal',
    });

    // Second portal reply emits no duplicate master event
    await portalReply(childA, 'Follow-up portal reply');
    await flushDeferredDeliveries(state);
    expect(stateEvents(masterA)).toHaveLength(1);

    // Open master starting at null -> awaiting_internal
    const masterNull = await createTicket(null);
    const childNull = await createTicket('awaiting_client', { master_ticket_id: masterNull });
    await setBundleSettings(masterNull, 'sync_updates', false);

    await portalReply(childNull, 'Portal reply with null master state');
    await flushDeferredDeliveries(state);

    expect((await getTicketRow(masterNull)).response_state).toBe('awaiting_internal');
    expect(stateEvents(masterNull)).toHaveLength(1);
    expect(stateEvents(masterNull)[0].payload).toMatchObject({
      previousResponseState: null,
      newResponseState: 'awaiting_internal',
    });
  }, HOOK_TIMEOUT);

  // ---- T002: Guard cases ----

  it('T002: link_only child, bundle with no settings row, internal note on sync_updates child, and disabled tracking leave master unchanged with no master event', async () => {
    // 1. link_only bundle (portal + durable email)
    const linkMaster = await createTicket('awaiting_client');
    const linkChild = await createTicket('awaiting_client', { master_ticket_id: linkMaster });
    await setBundleSettings(linkMaster, 'link_only', false);

    await portalReply(linkChild, 'Portal reply on link_only child');
    await flushDeferredDeliveries(state);
    expect((await getTicketRow(linkChild)).response_state).toBe('awaiting_internal');
    expect((await getTicketRow(linkMaster)).response_state).toBe('awaiting_client');
    expect(stateEvents(linkMaster)).toHaveLength(0);

    const linkChild2 = await createTicket('awaiting_client', { master_ticket_id: linkMaster });
    const linkInbox = await stageReply(linkChild2, bareContactEmail, 'Email reply on link_only child');
    expect(await processInbox(linkInbox)).toMatchObject({ outcome: 'replied' });
    expect((await getTicketRow(linkMaster)).response_state).toBe('awaiting_client');
    expect(await outboxRows(linkInbox, BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY)).toHaveLength(0);
    expect(stateEvents(linkMaster)).toHaveLength(0);

    // 2. Missing ticket_bundle_settings row
    const noSettingsMaster = await createTicket('awaiting_client');
    const noSettingsChild = await createTicket('awaiting_client', { master_ticket_id: noSettingsMaster });
    await portalReply(noSettingsChild, 'Portal reply with missing bundle settings');
    await flushDeferredDeliveries(state);
    expect((await getTicketRow(noSettingsChild)).response_state).toBe('awaiting_internal');
    expect((await getTicketRow(noSettingsMaster)).response_state).toBe('awaiting_client');
    expect(stateEvents(noSettingsMaster)).toHaveLength(0);

    // 3. Internal note on sync_updates child
    const internalMaster = await createTicket('awaiting_client');
    const internalChild = await createTicket('awaiting_client', { master_ticket_id: internalMaster });
    await setBundleSettings(internalMaster, 'sync_updates', false);

    authState.user = { user_id: staffUserId, user_type: 'internal', tenant: tenantId };
    authState.tenant = tenantId;
    await runWithTenant(tenantId, () =>
      createMspComment({
        ticket_id: internalChild,
        user_id: staffUserId,
        author_type: 'internal',
        note: paragraph('Internal note on child'),
        is_internal: true,
        is_resolution: false,
      } as any),
    );
    await flushDeferredDeliveries(state);
    expect((await getTicketRow(internalMaster)).response_state).toBe('awaiting_client');
    expect(stateEvents(internalMaster)).toHaveLength(0);

    // 4. Tenant with responseStateTrackingEnabled = false
    await setTrackingEnabled(false);
    const disabledMaster = await createTicket('awaiting_client');
    const disabledChild = await createTicket('awaiting_client', { master_ticket_id: disabledMaster });
    await setBundleSettings(disabledMaster, 'sync_updates', false);

    await portalReply(disabledChild, 'Portal reply while tracking disabled');
    await flushDeferredDeliveries(state);
    expect((await getTicketRow(disabledChild)).response_state).toBe('awaiting_client');
    expect((await getTicketRow(disabledMaster)).response_state).toBe('awaiting_client');
    expect(stateEvents(disabledMaster)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  // ---- T003: Closed master edge cases ----

  it('T003a: closed master with reopen_on_child_reply=false stays closed with response_state=null on both durable email and portal replies', async () => {
    const masterId = await createTicket(null, { status_id: closedStatusId, is_closed: true, closed_at: new Date() });
    const emailChild = await createTicket('awaiting_client', { master_ticket_id: masterId });
    const portalChild = await createTicket('awaiting_client', { master_ticket_id: masterId });
    await setBundleSettings(masterId, 'sync_updates', false);

    // Durable inbound email reply
    const inboxId = await stageReply(emailChild, bareContactEmail, 'Email on closed master without reopen');
    expect(await processInbox(inboxId)).toMatchObject({ outcome: 'replied' });
    let masterRow = await getTicketRow(masterId);
    expect(masterRow.status_id).toBe(closedStatusId);
    expect(masterRow.is_closed).toBe(true);
    expect(masterRow.response_state).toBeNull();
    expect(await outboxRows(inboxId, BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY)).toHaveLength(0);

    // Client portal reply
    await portalReply(portalChild, 'Portal reply on closed master without reopen');
    await flushDeferredDeliveries(state);
    masterRow = await getTicketRow(masterId);
    expect(masterRow.status_id).toBe(closedStatusId);
    expect(masterRow.is_closed).toBe(true);
    expect(masterRow.response_state).toBeNull();
    expect(stateEvents(masterId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('T003b: closed master with reopen_on_child_reply=true reopens only the master (leaving closed siblings closed) and sets master response_state=awaiting_internal on both durable email and portal replies', async () => {
    // 1. Durable inbound email path
    const emailMaster = await createTicket(null, { status_id: closedStatusId, is_closed: true, closed_at: new Date() });
    const emailChild = await createTicket('awaiting_client', { master_ticket_id: emailMaster });
    const emailClosedSibling = await createTicket(null, {
      master_ticket_id: emailMaster,
      status_id: closedStatusId,
      is_closed: true,
      closed_at: new Date(),
    });
    await setBundleSettings(emailMaster, 'sync_updates', true);

    const inboxId = await stageReply(emailChild, bareContactEmail, 'Email reply reopening closed master');
    expect(await processInbox(inboxId)).toMatchObject({ outcome: 'replied' });

    const reopenedEmailMaster = await getTicketRow(emailMaster);
    expect(reopenedEmailMaster.status_id).toBe(openStatusId);
    expect(reopenedEmailMaster.is_closed).toBe(false);
    expect(reopenedEmailMaster.response_state).toBe('awaiting_internal');

    // Closed sibling stays closed and cleared
    const siblingAfterEmail = await getTicketRow(emailClosedSibling);
    expect(siblingAfterEmail.status_id).toBe(closedStatusId);
    expect(siblingAfterEmail.is_closed).toBe(true);
    expect(siblingAfterEmail.response_state).toBeNull();

    // Non-colliding outbox row recorded for master transition
    const masterOutbox = await outboxRows(inboxId, BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY);
    expect(masterOutbox).toHaveLength(1);
    expect(masterOutbox[0].payload).toMatchObject({
      tenantId,
      ticketId: emailMaster,
      previousResponseState: null,
      newResponseState: 'awaiting_internal',
    });

    // 2. Client portal path
    const portalMaster = await createTicket(null, { status_id: closedStatusId, is_closed: true, closed_at: new Date() });
    const portalChild = await createTicket('awaiting_client', { master_ticket_id: portalMaster });
    const portalClosedSibling = await createTicket(null, {
      master_ticket_id: portalMaster,
      status_id: closedStatusId,
      is_closed: true,
      closed_at: new Date(),
    });
    await setBundleSettings(portalMaster, 'sync_updates', true);

    await portalReply(portalChild, 'Portal reply reopening closed master');
    await flushDeferredDeliveries(state);

    const reopenedPortalMaster = await getTicketRow(portalMaster);
    expect(reopenedPortalMaster.status_id).toBe(openStatusId);
    expect(reopenedPortalMaster.is_closed).toBe(false);
    expect(reopenedPortalMaster.response_state).toBe('awaiting_internal');
    expect(stateEvents(portalMaster)).toHaveLength(1);
    expect(stateEvents(portalMaster)[0].payload).toMatchObject({
      ticketId: portalMaster,
      previousResponseState: null,
      newResponseState: 'awaiting_internal',
    });

    const siblingAfterPortal = await getTicketRow(portalClosedSibling);
    expect(siblingAfterPortal.status_id).toBe(closedStatusId);
    expect(siblingAfterPortal.is_closed).toBe(true);
    expect(siblingAfterPortal.response_state).toBeNull();
  }, HOOK_TIMEOUT);

  it.each([
    ['inside', 1],
    ['past', 48],
  ])('T003d: an automatic reply on a closed child %s the reopen cutoff creates no ticket and leaves the master closed', async (_side, hoursClosed) => {
    const closedAt = new Date(Date.now() - hoursClosed * 3_600_000);
    const closed = { status_id: closedStatusId, is_closed: true, closed_at: closedAt };
    const masterId = await createTicket(null, closed);
    const childId = await createTicket(null, { ...closed, master_ticket_id: masterId });
    await setBundleSettings(masterId, 'sync_updates', true);
    await table('boards').where({ board_id: boardId })
      .update({ inbound_reply_reopen_enabled: true, inbound_reply_reopen_cutoff_hours: 24 });

    try {
      const ticketsBefore = (await table('tickets').select('ticket_id')).length;
      const inboxId = await stageReply(childId, bareContactEmail, 'I am out of the office.', ['Auto-Submitted: auto-replied']);
      expect(await processInbox(inboxId)).toMatchObject({ outcome: 'replied' });

      expect(await table('tickets').select('ticket_id')).toHaveLength(ticketsBefore);
      expect(await table('comments').where({ ticket_id: childId })).toHaveLength(1);
      for (const ticketId of [childId, masterId]) {
        expect(await getTicketRow(ticketId)).toMatchObject({ status_id: closedStatusId, is_closed: true });
      }
    } finally {
      await table('boards').where({ board_id: boardId })
        .update({ inbound_reply_reopen_enabled: false, inbound_reply_reopen_cutoff_hours: 168 });
    }
  }, HOOK_TIMEOUT);

  // ---- T004: Return-trip symmetry in mirrorCommentToChild ----

  it('T004: mirrorCommentToChild transitions open children to awaiting_client while leaving closed children cleared and respecting tracking/closing guards', async () => {
    const masterId = await createTicket('awaiting_internal');
    const openChild = await createTicket('awaiting_internal', { master_ticket_id: masterId });
    const closedChild = await createTicket(null, {
      master_ticket_id: masterId,
      status_id: closedStatusId,
      is_closed: true,
      closed_at: new Date(),
    });
    await setBundleSettings(masterId, 'sync_updates', false);

    // Seed a master staff comment to mirror
    const sourceCommentId = uuidv4();
    const sourceThreadId = uuidv4();
    const nowIso = new Date().toISOString();
    await table('comment_threads').insert({
      tenant: tenantId,
      thread_id: sourceThreadId,
      ticket_id: masterId,
      root_comment_id: sourceCommentId,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: staffUserId,
    });
    await table('comments').insert({
      tenant: tenantId,
      comment_id: sourceCommentId,
      thread_id: sourceThreadId,
      ticket_id: masterId,
      user_id: staffUserId,
      author_type: 'internal',
      note: paragraph('Staff public reply from master'),
      markdown_content: 'Staff public reply from master',
      is_internal: false,
      is_resolution: false,
      created_at: nowIso,
    });

    await withTransaction(db, async (trx) => {
      const sourceComment = {
        comment_id: sourceCommentId,
        note: paragraph('Staff public reply from master'),
        markdown_content: 'Staff public reply from master',
        user_id: staffUserId,
        contact_id: null,
        author_type: 'internal',
      };
      await mirrorCommentToChild(trx, tenantId, {
        sourceComment,
        childTicketId: openChild,
        isResolution: false,
      });
      await mirrorCommentToChild(trx, tenantId, {
        sourceComment,
        childTicketId: closedChild,
        isResolution: false,
      });
    });
    await flushDeferredDeliveries(state);

    expect((await getTicketRow(openChild)).response_state).toBe('awaiting_client');
    expect(stateEvents(openChild)).toHaveLength(1);
    expect(stateEvents(openChild)[0].payload).toMatchObject({
      ticketId: openChild,
      previousResponseState: 'awaiting_internal',
      newResponseState: 'awaiting_client',
    });

    expect((await getTicketRow(closedChild)).response_state).toBeNull();
    expect(stateEvents(closedChild)).toHaveLength(0);

    // Mirroring a closing resolution comment never sets awaiting_client on an open child
    const closingChild = await createTicket('awaiting_internal', { master_ticket_id: masterId });
    const closingCommentId = uuidv4();
    const closingThreadId = uuidv4();
    await table('comment_threads').insert({
      tenant: tenantId,
      thread_id: closingThreadId,
      ticket_id: masterId,
      root_comment_id: closingCommentId,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: staffUserId,
    });
    await table('comments').insert({
      tenant: tenantId,
      comment_id: closingCommentId,
      thread_id: closingThreadId,
      ticket_id: masterId,
      user_id: staffUserId,
      author_type: 'internal',
      note: paragraph('Resolution closing comment'),
      markdown_content: 'Resolution closing comment',
      is_internal: false,
      is_resolution: true,
      created_at: nowIso,
    });
    await withTransaction(db, async (trx) => {
      await mirrorCommentToChild(trx, tenantId, {
        sourceComment: {
          comment_id: closingCommentId,
          note: paragraph('Resolution closing comment'),
          markdown_content: 'Resolution closing comment',
          user_id: staffUserId,
          contact_id: null,
          author_type: 'internal',
        },
        childTicketId: closingChild,
        isResolution: true,
        closesTicket: true,
      });
    });
    await flushDeferredDeliveries(state);
    expect((await getTicketRow(closingChild)).response_state).toBe('awaiting_internal');
    expect(stateEvents(closingChild)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('T004b: getConsolidatedTicketData excludes mirrored master echoes and soft-deleted child replies while hydrating child author userMap and contactMap', async () => {
    const masterId = await createTicket('awaiting_client');
    const childId = await createTicket('awaiting_internal', {
      master_ticket_id: masterId,
      contact_name_id: contactId,
    });
    await setBundleSettings(masterId, 'sync_updates', false);

    // Client reply on child (user who never commented on the master)
    await portalReply(childId, 'Child client reply needing real author display');
    await flushDeferredDeliveries(state);

    // Bare-contact reply on child (contact with no user who never commented on the master)
    const bareReplyId = uuidv4();
    const bareReplyThreadId = uuidv4();
    const nowIso = new Date().toISOString();
    await table('comment_threads').insert({
      tenant: tenantId,
      thread_id: bareReplyThreadId,
      ticket_id: childId,
      root_comment_id: bareReplyId,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: null,
    });
    await table('comments').insert({
      tenant: tenantId,
      comment_id: bareReplyId,
      thread_id: bareReplyThreadId,
      ticket_id: childId,
      user_id: null,
      contact_id: bareContactId,
      author_type: 'client',
      note: paragraph('Bare contact inbound email reply on child'),
      markdown_content: 'Bare contact inbound email reply on child',
      is_internal: false,
      is_resolution: false,
      created_at: nowIso,
    });

    // Soft-deleted public reply on child must never appear
    const deletedCommentId = uuidv4();
    const deletedThreadId = uuidv4();
    await table('comment_threads').insert({
      tenant: tenantId,
      thread_id: deletedThreadId,
      ticket_id: childId,
      root_comment_id: deletedCommentId,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: clientUserId,
    });
    await table('comments').insert({
      tenant: tenantId,
      comment_id: deletedCommentId,
      thread_id: deletedThreadId,
      ticket_id: childId,
      user_id: clientUserId,
      contact_id: contactId,
      author_type: 'client',
      note: paragraph('Deleted child comment'),
      markdown_content: 'Deleted child comment',
      is_internal: false,
      is_resolution: false,
      created_at: nowIso,
      deleted_at: nowIso,
    });

    // Staff public reply on master mirrored to child via mirrorCommentToChild
    const masterCommentId = uuidv4();
    const masterThreadId = uuidv4();
    await table('comment_threads').insert({
      tenant: tenantId,
      thread_id: masterThreadId,
      ticket_id: masterId,
      root_comment_id: masterCommentId,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: staffUserId,
    });
    await table('comments').insert({
      tenant: tenantId,
      comment_id: masterCommentId,
      thread_id: masterThreadId,
      ticket_id: masterId,
      user_id: staffUserId,
      author_type: 'internal',
      note: paragraph('Master reply mirrored to child'),
      markdown_content: 'Master reply mirrored to child',
      is_internal: false,
      is_resolution: false,
      created_at: nowIso,
    });
    await withTransaction(db, async (trx) => {
      await mirrorCommentToChild(trx, tenantId, {
        sourceComment: {
          comment_id: masterCommentId,
          note: paragraph('Master reply mirrored to child'),
          markdown_content: 'Master reply mirrored to child',
          user_id: staffUserId,
          contact_id: null,
          author_type: 'internal',
        },
        childTicketId: childId,
        isResolution: false,
      });
    });

    authState.user = { user_id: staffUserId, user_type: 'internal', tenant: tenantId };
    authState.tenant = tenantId;
    const consolidated = await getConsolidatedTicketData(masterId);
    const aggregated = (consolidated.aggregatedChildClientComments || []) as Array<{
      comment_id: string;
      note: string;
      user_id?: string | null;
      contact_id?: string | null;
    }>;

    // Only the live non-mirrored child client replies appear — no mirror echo, no deleted comment
    expect(aggregated).toHaveLength(2);
    expect(aggregated.some((c) => c.note.includes('Child client reply needing real author display'))).toBe(true);
    expect(aggregated.some((c) => c.note.includes('Bare contact inbound email reply on child'))).toBe(true);
    expect(aggregated.some((c) => c.note.includes('Master reply mirrored to child'))).toBe(false);
    expect(aggregated.some((c) => c.comment_id === deletedCommentId)).toBe(false);

    // Child author user and bare contact are hydrated so UI renders real names instead of "Unknown User"
    expect(consolidated.userMap?.[clientUserId]).toMatchObject({
      user_id: clientUserId,
      user_type: 'client',
    });
    expect(consolidated.contactMap?.[bareContactId]).toMatchObject({
      contact_id: bareContactId,
    });
  }, HOOK_TIMEOUT);

  it('T003c: public workflow-style system comment leaves a closed reopen_on_child_reply=true master closed while inbound email reply in the same setup reopens it to awaiting_internal', async () => {
    const masterId = await createTicket(null, { status_id: closedStatusId, is_closed: true, closed_at: new Date() });
    const childId = await createTicket('awaiting_client', { master_ticket_id: masterId });
    await setBundleSettings(masterId, 'sync_updates', true);

    // 1. Public workflow-style comment through TicketModel.createComment (opt-in omitted / false)
    await withTransaction(db, (trx) =>
      TicketModel.createComment(
        {
          ticket_id: childId,
          content: paragraph('Automated workflow public note on child'),
          is_internal: false,
          author_type: 'system',
          metadata: { source: 'workflow' },
        },
        tenantId,
        trx,
      ),
    );
    await flushDeferredDeliveries(state);

    const masterAfterWorkflow = await getTicketRow(masterId);
    expect(masterAfterWorkflow.status_id).toBe(closedStatusId);
    expect(masterAfterWorkflow.is_closed).toBe(true);
    expect(masterAfterWorkflow.response_state).toBeNull();
    expect(stateEvents(masterId)).toHaveLength(0);

    // 2. Inbound email reply in the exact same setup reopens the closed master and sets awaiting_internal
    const inboxId = await stageReply(childId, bareContactEmail, 'Client email reply after workflow note');
    expect(await processInbox(inboxId)).toMatchObject({ outcome: 'replied' });

    const masterAfterEmail = await getTicketRow(masterId);
    expect(masterAfterEmail.status_id).toBe(openStatusId);
    expect(masterAfterEmail.is_closed).toBe(false);
    expect(masterAfterEmail.response_state).toBe('awaiting_internal');

    const masterOutbox = await outboxRows(inboxId, BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY);
    expect(masterOutbox).toHaveLength(1);
    expect(masterOutbox[0].payload).toMatchObject({
      tenantId,
      ticketId: masterId,
      previousResponseState: null,
      newResponseState: 'awaiting_internal',
    });

    // 3. Unmatched-sender inbound email reply (maps to author_type='system') still reopens via explicit opt-in,
    // proving reopen is controlled by reopenBundleMasterOnChildReply rather than author_type
    const unmatchedMaster = await createTicket(null, { status_id: closedStatusId, is_closed: true, closed_at: new Date() });
    const unmatchedChild = await createTicket('awaiting_client', { master_ticket_id: unmatchedMaster });
    await setBundleSettings(unmatchedMaster, 'sync_updates', true);

    await runWithTenant(tenantId, () =>
      createCommentFromEmail(
        {
          ticket_id: unmatchedChild,
          content: paragraph('Unmatched email sender reply on child'),
          author_type: 'unknown',
          metadata: { source: 'email' },
        },
        tenantId,
      ),
    );
    await flushDeferredDeliveries(state);

    const reopenedUnmatchedMaster = await getTicketRow(unmatchedMaster);
    expect(reopenedUnmatchedMaster.status_id).toBe(openStatusId);
    expect(reopenedUnmatchedMaster.is_closed).toBe(false);
  }, HOOK_TIMEOUT);

  it('T004c: getConsolidatedTicketData excludes named-conversation comments on child tickets from aggregatedChildClientComments', async () => {
    const masterId = await createTicket('awaiting_client');
    const childId = await createTicket('awaiting_internal', {
      master_ticket_id: masterId,
      contact_name_id: contactId,
    });
    await setBundleSettings(masterId, 'sync_updates', false);

    // Main-stream public client reply on child (must appear)
    await portalReply(childId, 'Main stream child client reply');
    await flushDeferredDeliveries(state);

    // Named conversation on child ticket with a public (is_internal=false) comment (must NOT appear)
    const conversationId = uuidv4();
    const namedThreadId = uuidv4();
    const namedCommentId = uuidv4();
    const nowIso = new Date().toISOString();

    await table('conversations').insert({
      tenant: tenantId,
      conversation_id: conversationId,
      owner_type: 'ticket',
      owner_id: childId,
      name: 'Vendor Escalation Thread',
      kind: 'internal',
      audience: 'organization_private',
      created_by: staffUserId,
      creation_operation_id: uuidv4(),
    });
    await table('comment_threads').insert({
      tenant: tenantId,
      thread_id: namedThreadId,
      ticket_id: childId,
      root_comment_id: namedCommentId,
      conversation_id: conversationId,
      collaboration_audience: null,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: staffUserId,
    });
    await table('comments').insert({
      tenant: tenantId,
      comment_id: namedCommentId,
      thread_id: namedThreadId,
      ticket_id: childId,
      user_id: clientUserId,
      contact_id: contactId,
      author_type: 'client',
      note: paragraph('Named conversation message on child must not leak'),
      markdown_content: 'Named conversation message on child must not leak',
      is_internal: false,
      is_resolution: false,
      created_at: nowIso,
    });

    authState.user = { user_id: staffUserId, user_type: 'internal', tenant: tenantId };
    authState.tenant = tenantId;
    const consolidated = await getConsolidatedTicketData(masterId);
    const aggregated = (consolidated.aggregatedChildClientComments || []) as Array<{
      comment_id: string;
      note: string;
    }>;

    expect(aggregated).toHaveLength(1);
    expect(aggregated[0].note).toContain('Main stream child client reply');
    expect(aggregated.some((c) => c.comment_id === namedCommentId)).toBe(false);
    expect(aggregated.some((c) => c.note.includes('Named conversation message on child must not leak'))).toBe(false);
  }, HOOK_TIMEOUT);
});
