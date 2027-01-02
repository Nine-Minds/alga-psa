/**
 * S27 dual-bundle integration tests. Isolated in their own file because each test calls
 * `vi.resetModules()` to simulate Next.js loading a second copy of the conversation engine,
 * which would otherwise split dynamic imports from top-level imports for unrelated tests.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import knexFactory, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../../server/test-utils/dbConfig';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { invalidateCapability } from '@alga-psa/core/capability';
import { tenantDb } from '@alga-psa/db';
import {
  unregisterConversationKind, type ConversationDraftPayload,
} from '@alga-psa/conversations/server';
import type { ConversationFileStorage } from '@alga-psa/conversations/files';
import { messageFiles } from '@alga-psa/tickets/lib/conversations/conversationView';
import {
  createTicketEmailConversation,
  EMAIL_RECIPIENTS_DRAFT_FIELD,
  prepareEmailConversationSend,
  registerEmailConversationMatcherAvailability,
} from '@alga-psa/ee-email-conversations';
import {
  registerEmailConversationInboundRuntime,
  registerEmailConversationKind,
} from '../../lib/conversations/registerEmailConversationKind';
import { processInboundEmailInApp } from '@alga-psa/shared/services/email/processInboundEmailInApp';
import { parseStagedMimeIntoEmailDetails } from '@alga-psa/shared/services/email/inboundEmailSourceStager';
import { startSmtpCapture, type SmtpCapture } from './helpers/smtpCapture';

const harness = vi.hoisted(() => {
  process.env.EDITION = 'enterprise';
  return {
    admin: undefined as Knex | undefined,
    publishWorkflow: vi.fn(),
    publishTransition: vi.fn(),
    objects: new Map<string, Buffer>(),
    acknowledge: vi.fn(),
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishStoredWorkflowEvent: harness.publishWorkflow,
  publishWorkflowEvent: harness.publishTransition,
}));
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueue', async (load) => ({
  ...await load() as typeof import('@alga-psa/shared/services/email/unifiedInboundEmailQueue'),
  getInboundEmailRedisClient: async () => ({
    incr: async () => 1,
    expire: async () => 1,
    ttl: async () => 3600,
  }),
}));
vi.mock('@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider', () => ({
  resolveInboundReplyAcknowledgementDecider: async () => ({ decide: harness.acknowledge }),
}));
vi.mock('@alga-psa/db/admin.js', () => ({ getAdminConnection: async () => harness.admin }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => harness.admin }));
vi.mock('@alga-psa/db', async (load) => ({
  ...await load() as typeof import('@alga-psa/db'),
  getConnection: async () => harness.admin,
  getAdminConnection: async () => harness.admin,
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async (load) => ({
  ...await load() as typeof import('@alga-psa/storage/StorageProviderFactory'),
  StorageProviderFactory: {
    createProvider: async () => ({
      download: async (key: string) => {
        const body = harness.objects.get(key);
        if (!body) throw new Error('object not found');
        return body;
      },
      upload: async (body: Buffer, key: string) => {
        harness.objects.set(key, Buffer.from(body));
        return { path: key, size: body.length, mime_type: 'application/octet-stream' };
      },
      delete: async (key: string) => {
        harness.objects.delete(key);
      },
    }),
  },
}));

const operations = 'email_conversation_send_operations';
const routes = 'email_conversation_outbound_routes';
const receipts = 'email_conversation_inbound_receipts';
const enabled = { outcome: 'conversation_accepted' } as const;

let db: Knex;
let app: Knex;
let smtp: SmtpCapture;
let removeMatcher: (() => void) | undefined;

beforeAll(async () => {
  wireLocalTestDbEnv();
  app = await createTestDbConnection({ runSeeds: false, recreate: false });
  db = knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER_ADMIN,
      password: process.env.DB_PASSWORD_ADMIN,
      database: process.env.DB_NAME_SERVER,
    },
    pool: { min: 0, max: 12 },
  });
  harness.admin = db;
  smtp = await startSmtpCapture();
}, 600_000);

afterAll(async () => {
  await smtp?.close();
  await app?.destroy();
  await db?.destroy();
});

beforeEach(() => {
  registerEmailConversationKind();
  registerFeatureFlagChecker(async (flag) => flag === 'ticket-conversations');
  invalidateCapability('ticket-conversations');
  harness.objects.clear();
  smtp.messages.length = 0;
  harness.publishWorkflow.mockClear();
  harness.publishTransition.mockClear();
  harness.acknowledge.mockReset().mockResolvedValue({
    decision: 'NOT_ACK', source: 'ee_ai', attempted: true, reason: 'ai_classified',
  });
});

afterEach(() => {
  removeMatcher?.();
  removeMatcher = undefined;
  unregisterConversationKind('email');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function createConversationFixture() {
  const tenant = randomUUID();
  const clientId = randomUUID();
  const ticketId = randomUUID();
  const userId = randomUUID();
  const roleId = randomUUID();
  const address = 'support@example.test';
  await db('tenants').insert({ tenant, email: `${tenant}@example.test`, client_name: 'S27', plan: 'pro' });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'S27' });
  await db('tickets').insert({ tenant, ticket_id: ticketId, client_id: clientId, ticket_number: ticketId.slice(0, 12), title: 'S27' });
  await db('users').insert({ tenant, user_id: userId, username: userId, email: `${userId}@example.test`, hashed_password: 'x', user_type: 'internal' });
  await db('roles').insert({ tenant, role_id: roleId, role_name: 'Technician', msp: true, client: false });
  for (const action of ['read', 'update']) {
    const permission_id = randomUUID();
    await db('permissions').insert({ tenant, permission_id, resource: 'ticket', action, msp: true, client: false });
    await db('role_permissions').insert({ tenant, role_id: roleId, permission_id });
  }
  await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });

  const transport = async (endpoint = smtp) => {
    await db('tenant_email_settings').where({ tenant }).update({
      email_provider: 'smtp',
      provider_configs: JSON.stringify([{
        providerId: randomUUID(),
        providerType: 'smtp',
        isEnabled: true,
        config: { host: endpoint.host, port: endpoint.port, secure: false, from: address },
      }]),
    });
  };
  await db('tenant_email_settings').insert({ tenant, email_provider: 'smtp' });
  await transport();

  const mailboxId = randomUUID();
  const providerId = randomUUID();
  await db('email_providers').insert({
    tenant, id: providerId, provider_type: 'imap', provider_name: 'Receiving mailbox', mailbox: address,
    is_active: true, status: 'connected',
  });
  await db('imap_email_provider_config').insert({
    tenant, email_provider_id: providerId, host: '127.0.0.1', port: 993, username: address, auth_type: 'password',
    trusted_authserv_ids: JSON.stringify(['inbound.example.test']),
  });
  await db('email_sender_addresses').insert({
    tenant, sender_id: mailboxId, email_address: address, verification_status: 'verified', microsoft_provider_id: null,
  });

  const actor = { tenant, userId };
  const owner = { tenant, ownerId: ticketId, ownerType: 'ticket' };
  const table = (name: string) => tenantDb(db, tenant).table(name);
  const stopAvailability = registerEmailConversationMatcherAvailability((id) => id === tenant);
  const { conversationId } = await createTicketEmailConversation(app, actor, ticketId, {
    mailboxId, subject: 'Vendor follow-up', name: 'Vendor', audience: 'organization_private', creationOperationId: randomUUID(),
  });
  stopAvailability();

  const objects = new Map<string, Uint8Array>();
  const storage: ConversationFileStorage = {
    async upload(path, buffer) { objects.set(path, Buffer.from(buffer)); },
    async download(path) {
      const buffer = objects.get(path);
      if (!buffer) throw new Error('File not found');
      return Buffer.from(buffer);
    },
    async delete(path) { objects.delete(path); },
  };
  const payload: ConversationDraftPayload = {
    content: 'Vendor update\nExact text & punctuation.',
    parentCommentId: null,
    selectedFileIds: [],
    extensionFields: { [EMAIL_RECIPIENTS_DRAFT_FIELD]: { to: ['vendor@example.test'], cc: ['tech@example.test'] } },
  };
  return { tenant, actor, owner, conversationId, address, sender: { mailboxId, providerId }, table, transport, storage, payload };
}

describe('S27 dual-bundle email conversation isolation', () => {
  it('S27 works when the server actions load a second copy of the engine', async () => {
    // Boot (instrumentation) registers the kind and the inbound publisher through this copy.
    const f = await createConversationFixture();
    removeMatcher = registerEmailConversationInboundRuntime();

    vi.resetModules();
    const second = await import('@alga-psa/ee-email-conversations');
    const engine = await import('@alga-psa/conversations/server');
    expect(second.prepareEmailConversationSend).not.toBe(prepareEmailConversationSend);

    const relay = await startSmtpCapture();
    try {
      await f.transport(relay);
      const run = async (revision: number) => {
        await engine.saveConversationDraft(app, f.actor, f.owner, f.conversationId,
          { expectedRevision: revision, payload: f.payload });
        const review = await second.prepareEmailConversationSend(app, f.actor,
          { conversationId: f.conversationId, revision: revision + 1 }, f.storage);
        await second.confirmEmailConversationSend(app, f.actor,
          { operationId: review.operationId, envelopeHash: review.envelopeHash }, f.storage);
        return second.deliverEmailConversationSend(app, f.tenant, review.operationId, f.storage);
      };
      expect(await run(0)).toMatchObject({ status: 'sent' });
      second.registerEmailConversationKind();
      expect(await run(2)).toMatchObject({ status: 'sent' });
      // The publisher bound at boot still publishes after the second copy registered.
      const tokenMatch = /\[ALGA-REPLY-TOKEN (tc1:[a-f0-9]{64})\]/.exec(relay.messages[0].text);
      expect(tokenMatch).not.toBeNull();
      const id = `${randomUUID()}@vendor.example.test`;
      const rawMime = Buffer.from([
        'From: <vendor@example.test>',
        `To: <${f.address}>`,
        'Subject: Re: [Ticket #1234]',
        `Message-ID: <${id}>`,
        'Authentication-Results: inbound.example.test; dkim=pass header.d=example.test; dmarc=pass header.from=example.test',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'A vendor reply.',
        '',
        `[ALGA-REPLY-TOKEN ${tokenMatch?.[1] ?? ''}]`,
        '',
      ].join('\r\n'));
      const { emailData } = await parseStagedMimeIntoEmailDetails({
        tenant: f.tenant, providerId: f.sender.providerId, providerType: 'imap', rawMime,
        imapTrustedAuthservIds: ['inbound.example.test'],
      });
      expect(await processInboundEmailInApp({ tenantId: f.tenant, providerId: f.sender.providerId, emailData })).toEqual(enabled);
      expect(await f.table('comments')).toHaveLength(3);
    } finally {
      await relay.close();
    }
  });

  it('S27 stores reply files when a second copy of the engine registers the inbound runtime', async () => {
    const f = await createConversationFixture();
    const operationId = randomUUID();
    const issued = `alga-tc1.${randomUUID()}@example.test`;
    const token = `tc1:${randomBytes(32).toString('hex')}`;
    const now = new Date();
    await f.table(operations).insert({
      tenant: f.tenant, operation_id: operationId, conversation_id: f.conversationId, author_id: f.actor.userId,
      draft_revision: 1, reviewed_envelope: '{}', envelope_hash: 'a'.repeat(64), state: 'reviewed',
      created_at: now, updated_at: now,
    });
    await f.table(routes).insert({
      tenant: f.tenant, operation_id: operationId, conversation_id: f.conversationId,
      mailbox_id: f.sender.mailboxId, receiving_provider_id: f.sender.providerId, created_at: now,
      issued: true, message_id: issued, reply_token_hash: createHash('sha256').update(token).digest('hex'),
      token_expires_at: new Date(now.getTime() + 86_400_000),
    });
    await f.table('email_providers').where({ id: f.sender.providerId }).update({ conversation_routes_issued_at: now });

    vi.resetModules();
    const second = await import('../../lib/conversations/registerEmailConversationKind');
    const inbound = await import('@alga-psa/shared/services/email/processInboundEmailInApp');
    expect(second.registerEmailConversationInboundRuntime).not.toBe(registerEmailConversationInboundRuntime);
    const removeSecond = second.registerEmailConversationInboundRuntime();
    try {
      const id = `${randomUUID()}@vendor.example.test`;
      const boundary = `b-${randomUUID()}`;
      const rawMime = Buffer.from([
        'From: <colleague@vendor.example.test>',
        `To: <${f.address}>`,
        'Subject: Re: case 4471',
        `Message-ID: <${id}>`,
        'Authentication-Results: inbound.example.test; dkim=pass header.d=vendor.example.test; dmarc=pass header.from=vendor.example.test',
        `References: <${issued}>`,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=utf-8',
        '',
        'See the attached files.',
        `--${boundary}`,
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename="quote.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('quote').toString('base64'),
        `--${boundary}--`,
        '',
      ].join('\r\n'));
      const { emailData } = await parseStagedMimeIntoEmailDetails({
        tenant: f.tenant, providerId: f.sender.providerId, providerType: 'imap', rawMime,
        imapTrustedAuthservIds: ['inbound.example.test'],
      });
      expect(await inbound.processInboundEmailInApp({ tenantId: f.tenant, providerId: f.sender.providerId, emailData })).toEqual(enabled);
      const receipt = await f.table(receipts).where({ message_id: id }).first();
      const publication = await f.table('conversation_message_publications').where({ operation_id: receipt.publication_id }).first();
      const files = (await messageFiles(db, f.tenant, [
        { commentId: publication.comment_id, conversationId: receipt.conversation_id },
      ])).get(publication.comment_id) ?? [];
      expect(files.map((file) => file.fileName)).toEqual(['quote.txt']);
    } finally {
      removeSecond();
    }
  });
});
