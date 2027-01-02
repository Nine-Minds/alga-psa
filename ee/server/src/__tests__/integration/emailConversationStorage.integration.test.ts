import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import knexFactory, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../../server/test-utils/dbConfig';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { invalidateCapability } from '@alga-psa/core/capability';
import { EmailProviderManager, TenantEmailService } from '@alga-psa/email';
import { DelayedEmailQueue } from '../../../../../packages/email/src/DelayedEmailQueue';
import { SystemEmailProviderFactory } from '../../../../../packages/email/src/system/SystemEmailProviderFactory';
import { StorageError } from '@alga-psa/storage/providers/StorageProvider';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { tenantDeletionOrder, tenantExportOrder } from '@alga-psa/db/tenantTableManifest';
import {
  bindReviewedConversationPublisher, createConversation, getConversation, getConversationDraft, getConversationKind, listConversationShareFiles, publishConversationDraft,
  prepareConversationMessageFiles, prepareConversationShare, publishConversationMessage, reconcileConversationMessageEvents, setConversationStatus, saveConversationDraft, unregisterConversationKind, type ConversationDraftPayload,
} from '@alga-psa/conversations/server';
import {
  CONVERSATION_FILE_OWNER_TYPE, conversationFilePath, lockPreparedSharedCopies, publicationCopyId, readConversationFile,
  uploadConversationFile, type ConversationFileStorage,
} from '@alga-psa/conversations/files';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { viewTicketConversation } from '@alga-psa/tickets/lib/conversations/conversationView';
import { deleteTicketChildRecords } from '@alga-psa/tickets/lib/deleteTicketChildRecords';
import {
  addEmailConversationCorrespondents, closeEmailConversationSend, confirmEmailConversationSend,
  readEmailConversationComposer, readEmailConversationCreation, readEmailConversationSendStates, retryEmailConversationSend, createTicketEmailConversation, deliverEmailConversationSend,
  reconcileEmailConversationSends,
  EMAIL_RECIPIENTS_DRAFT_FIELD, hashEmailConversationEnvelope, prepareEmailConversationSend, registerEmailConversationMatcherAvailability,
  type EmailConversationSendReview, HELD_REPLY_SOURCE_RETENTION_DAYS, readHeldReplySource, releaseHeldReply, dismissHeldReply,
} from '@alga-psa/ee-email-conversations';
import { registerEmailConversationInboundRuntime, registerEmailConversationKind } from '../../lib/conversations/registerEmailConversationKind';
import { exportTenantData } from '../../lib/tenant-management/tenant-export';
import { exportTenantData as exportTenantDataActivity } from '../../../../temporal-workflows/src/activities/tenant-export-activities';
import { deleteTenantData, removeTenantConversationFileObjects } from '../../../../temporal-workflows/src/activities/tenant-deletion-activities';
import { purgeHeldReplySources, tenantsWithHeldReplySources } from '../../lib/conversations/heldReplySourceCleanup';
import { recoverFileUploads } from '@alga-psa/storage/fileUploadTransaction';
import { registerInboundQuarantineNotifier, clearInboundQuarantineNotifier } from '@alga-psa/shared/services/email/inboundQuarantine';
import { QUARANTINE_DAILY_ROW_CAP_PER_MAILBOX } from '@alga-psa/shared/services/email/inboundQuarantineConstants';
import { startSmtpCapture, type SmtpCapture } from './helpers/smtpCapture';
import { ADD_ONS } from '@alga-psa/types';
import { registerInboundReplyAcknowledgementRuntime } from '../../services/email/inboundReplyAcknowledgementRegistration';
import emailConversationStorageMigration from '../../../migrations/20261227172835_create_email_conversation_storage.cjs';

import { getStorageConfig } from '@alga-psa/storage/config/storage';

import { processInboundEmailInApp } from '@alga-psa/shared/services/email/processInboundEmailInApp';
import { processInboundInbox } from '@alga-psa/shared/services/email/inboundEmailCoreProcessor';
import { processInboundArtifactJob } from '@alga-psa/shared/services/email/inboundEmailArtifactWorker';
import { messageFiles } from '@alga-psa/tickets/lib/conversations/conversationView';
import { readTicketConversation } from '@alga-psa/tickets/lib/conversations/ticketConversations';
import { readTicketConversationActivity } from '@alga-psa/tickets/lib/conversations/ticketConversationActivity';
import { missingInboundFileNames } from '@alga-psa/conversations/server';
import { GmailAdapter } from '@alga-psa/shared/services/email/providers/GmailAdapter';
import { enqueueUnifiedInboundEmailQueueJob, getUnifiedInboundEmailQueueConfig } from '@alga-psa/shared/services/email/unifiedInboundEmailQueue';
import { UnifiedInboundEmailQueueConsumer } from '@alga-psa/shared/services/email/unifiedInboundEmailQueueConsumer';
import { processUnifiedInboundEmailQueueJob } from '@alga-psa/shared/services/email/unifiedInboundEmailQueueJobProcessor';
import { upsertInbox, upsertIngress } from '@alga-psa/shared/services/email/inboundEmailDurableStore';
import { parseStagedMimeIntoEmailDetails } from '@alga-psa/shared/services/email/inboundEmailSourceStager';
import { admitTicketConversationInbound } from '@alga-psa/shared/services/email/ticketConversationInboundAdmission';

const harness = vi.hoisted(() => {
  process.env.EDITION = 'enterprise';
  return {
    admin: undefined as Knex | undefined, uploads: [] as string[], publishWorkflow: vi.fn(), sources: new Map<string, Buffer>(),
    storageFail: { upload: false, delete: false },
    // Conversation objects written by the inbound file writer, and how the next writes behave.
    objects: new Map<string, Buffer>(), failUploads: 0, onUpload: undefined as (() => Promise<void>) | undefined,
    publishTransition: vi.fn(), acknowledge: vi.fn(), reopenAttempts: new Map<string, number>(),
    /** True runs the real decider, as the mail service registers it, instead of `acknowledge`. */
    realDecider: false,
  };
});
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishStoredWorkflowEvent: harness.publishWorkflow, publishWorkflowEvent: harness.publishTransition,
}));
// The reopen rate limiter fails closed, so without a counter every reopen would be denied.
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueue', async (load) => ({
  ...await load() as typeof import('@alga-psa/shared/services/email/unifiedInboundEmailQueue'),
  getInboundEmailRedisClient: async () => ({
    incr: async (key: string) => {
      const next = (harness.reopenAttempts.get(key) ?? 0) + 1;
      harness.reopenAttempts.set(key, next);
      return next;
    },
    expire: async () => 1,
    ttl: async () => 3600,
  }),
}));
vi.mock('@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider', async (load) => {
  const actual = await load() as typeof import('@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider');
  return {
    ...actual,
    resolveInboundReplyAcknowledgementDecider: async () => (harness.realDecider
      ? actual.resolveInboundReplyAcknowledgementDecider()
      : { decide: harness.acknowledge }),
  };
});
// The mail service compiles `@ee` to the CE stubs; without its registration this is what it runs.
vi.mock('@ee/services/email/inboundReplyAcknowledgementDecider', () => vi.importActual(
  '../../../../../packages/ee/src/services/email/inboundReplyAcknowledgementDecider',
));
vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }) },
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
  StorageProviderFactory: { createProvider: async () => ({
    download: async (key: string) => {
      const body = harness.sources.get(key);
      if (!body) throw new Error('object not found');
      return body;
    },
    // Both suites write through this provider: held reply sources by their own key prefix, conversation files elsewhere.
    upload: async (body: Buffer, key: string) => {
      if (harness.storageFail.upload) throw new Error('storage unavailable');
      if (harness.failUploads > 0) {
        harness.failUploads -= 1;
        throw new Error('storage unavailable');
      }
      await harness.onUpload?.();
      (key.startsWith('email-conversation-held/') ? harness.sources : harness.objects).set(key, Buffer.from(body));
      return { path: key, size: body.length, mime_type: 'message/rfc822' };
    },
    delete: async (key: string) => {
      if (harness.storageFail.delete) throw new Error('storage unavailable');
      (key.startsWith('email-conversation-held/') ? harness.sources : harness.objects).delete(key);
    },
  }) },
}));
vi.mock('@ee/lib/storage/s3-client', () => ({
  getBucket: () => 'test-bucket',
  putObject: async (_key: string, body: Buffer) => { harness.uploads.push(body.toString('utf8')); },
}));

const channels = 'email_conversation_channels';
const correspondents = 'email_conversation_correspondents';
const operations = 'email_conversation_send_operations';
const routes = 'email_conversation_outbound_routes';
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
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
      user: process.env.DB_USER_ADMIN, password: process.env.DB_PASSWORD_ADMIN,
      database: process.env.DB_NAME_SERVER,
    },
    pool: { min: 0, max: 12 },
  });
  harness.admin = db;
  expect(await db.schema.hasTable(channels)).toBe(true);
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
  harness.uploads.length = 0;
  harness.sources.clear();
  harness.storageFail = { upload: false, delete: false };
  harness.objects.clear();
  harness.failUploads = 0;
  harness.onUpload = undefined;
  smtp.messages.length = 0;
  harness.publishWorkflow.mockClear();
  harness.publishTransition.mockClear();
  harness.reopenAttempts.clear();
  harness.realDecider = false;
  harness.acknowledge.mockReset().mockResolvedValue({ decision: 'NOT_ACK', source: 'ee_ai', attempted: true, reason: 'ai_classified' });
});
afterEach(() => {
  removeMatcher?.();
  removeMatcher = undefined;
  unregisterConversationKind('email');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(plan = 'pro') {
  const tenant: string = randomUUID();
  const clientId = randomUUID();
  const ticketId = randomUUID();
  const userId = randomUUID();
  const roleId = randomUUID();
  await db('tenants').insert({ tenant, email: `${tenant}@example.test`, client_name: 'S21', plan });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'S21' });
  await db('tickets').insert({ tenant, ticket_id: ticketId, client_id: clientId, ticket_number: ticketId.slice(0, 12), title: 'S21' });
  await db('users').insert({ tenant, user_id: userId, username: userId, email: `${userId}@example.test`, hashed_password: 'x', user_type: 'internal' });
  await db('roles').insert({ tenant, role_id: roleId, role_name: 'Technician', msp: true, client: false });
  for (const action of ['read', 'update']) {
    const permission_id = randomUUID();
    await db('permissions').insert({ tenant, permission_id, resource: 'ticket', action, msp: true, client: false });
    await db('role_permissions').insert({ tenant, role_id: roleId, permission_id });
  }
  await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });

  async function transport(type: 'smtp' | 'microsoft', enabled = true, endpoint = smtp) {
    const settings = {
      email_provider: type,
      provider_configs: JSON.stringify([{
        providerId: randomUUID(), providerType: type, isEnabled: enabled,
        config: { host: endpoint.host, port: endpoint.port, secure: false, from: 'support@example.test' },
      }]),
    };
    await db('tenant_email_settings').where({ tenant }).update(settings);
  }
  async function mailbox(address = 'support@example.test', type: 'imap' | 'microsoft' = 'imap') {
    const mailboxId = randomUUID();
    const providerId = randomUUID();
    await db('email_providers').insert({
      tenant, id: providerId, provider_type: type, provider_name: 'Receiving mailbox', mailbox: address,
      is_active: true, status: 'connected',
    });
    if (type === 'imap') {
      await db('imap_email_provider_config').insert({
        tenant, email_provider_id: providerId, host: '127.0.0.1', port: 993, username: address, auth_type: 'password',
      });
    }
    await db('email_sender_addresses').insert({
      tenant, sender_id: mailboxId, email_address: address, verification_status: 'verified',
      microsoft_provider_id: type === 'microsoft' ? providerId : null,
    });
    return { mailboxId, providerId };
  }
  await db('tenant_email_settings').insert({ tenant, email_provider: 'smtp' });
  await transport('smtp');
  const sender = await mailbox();
  const actor = { tenant, userId };
  const owner = { tenant, ownerId: ticketId, ownerType: 'ticket' };
  const input = (mailboxId = sender.mailboxId, subject = 'Vendor follow-up') => ({
    mailboxId, subject, name: 'Vendor', audience: 'organization_private' as const, creationOperationId: randomUUID(),
  });
  return {
    tenant, clientId, ticketId, roleId, actor, owner, sender, transport, mailbox, input,
    create: (request: Parameters<typeof createTicketEmailConversation>[3] = input()) =>
      createTicketEmailConversation(app, actor, ticketId, request),
  };
}

describe('S21 email conversation admission and storage', () => {
  it('composes the kind and checks rollout, kill switch, tier, access, live seats and matcher on the engine boundary', async () => {
    const pro = await fixture();
    const belowPro = await fixture('essentials');
    expect(getConversationKind('email')).toMatchObject({
      publish: 'reviewed_send', audiences: ['organization_private', 'shared_it'],
    });
    await expect(belowPro.create()).rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_REPLY_MATCHER_UNAVAILABLE' });

    const { mailboxId, subject, ...base } = pro.input();
    const engineRequest = { ...base, kind: 'email', kindInput: { mailboxId, subject } };
    await expect(createConversation(app, pro.actor, pro.owner, engineRequest, async () => {}))
      .rejects.toMatchObject({ code: 'EMAIL_REPLY_MATCHER_UNAVAILABLE' });
    await expect(createConversation(app, pro.actor, pro.owner, { ...engineRequest, audience: 'shared_it' }))
      .rejects.toMatchObject({ code: 'CONVERSATION_AUDIENCE_NOT_ALLOWED' });

    registerFeatureFlagChecker(async () => false);
    invalidateCapability('ticket-conversations');
    await expect(pro.create()).rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });
    registerFeatureFlagChecker(async () => true);
    invalidateCapability('ticket-conversations');
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
    await expect(pro.create()).rejects.toMatchObject({ code: 'CONVERSATION_UNAVAILABLE' });
    vi.stubEnv('FORCE_CAPABILITIES', '');

    await db('role_permissions').where({ tenant: pro.tenant, role_id: pro.roleId })
      .whereIn('permission_id', db('permissions').where({ tenant: pro.tenant, action: 'update' }).select('permission_id')).delete();
    await expect(pro.create()).rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
    expect(await db('conversations').whereIn('tenant', [pro.tenant, belowPro.tenant])).toEqual([]);
    expect(await db(channels).whereIn('tenant', [pro.tenant, belowPro.tenant])).toEqual([]);
  });

  it('requires the selected sender and a connected receiving address in the ticket tenant', async () => {
    const pro = await fixture();
    const foreign = await fixture();
    removeMatcher = registerEmailConversationMatcherAvailability((tenant) => [pro.tenant, foreign.tenant].includes(tenant));
    for (const id of [randomUUID(), foreign.sender.mailboxId]) {
      await expect(pro.create(pro.input(id))).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_UNAVAILABLE' });
    }

    await pro.transport('smtp', false);
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_SEND' });
    await pro.transport('smtp');
    const sender = db('email_sender_addresses').where({ tenant: pro.tenant, sender_id: pro.sender.mailboxId });
    await sender.clone().update({ verification_status: 'unverified' });
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_SEND' });
    await sender.clone().update({ verification_status: 'verified' });

    const receiver = db('email_providers').where({ tenant: pro.tenant, id: pro.sender.providerId });
    await receiver.clone().update({ status: 'disconnected' });
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_RECEIVE' });
    await receiver.clone().update({ status: 'connected', inbound_paused_at: new Date() });
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_RECEIVE' });
    await receiver.clone().update({ inbound_paused_at: null, mailbox: 'different@example.test' });
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_RECEIVE' });
    await receiver.clone().update({ mailbox: 'support@example.test' });
    await db('imap_email_provider_config').where({ tenant: pro.tenant, email_provider_id: pro.sender.providerId }).delete();
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_RECEIVE' });
    await receiver.clone().delete();
    await expect(pro.create()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_RECEIVE' });

    const microsoft = await pro.mailbox('vendor@example.test', 'microsoft');
    await pro.transport('microsoft');
    await db('email_providers').where({ tenant: pro.tenant, id: microsoft.providerId })
      .update({ mailbox: 'different@example.test' });
    await expect(pro.create(pro.input(microsoft.mailboxId)))
      .rejects.toMatchObject({ code: 'EMAIL_MAILBOX_RECEIVE_ADDRESS_MISMATCH' });
    expect(await db('conversations').where({ tenant: pro.tenant })).toEqual([]);
  });

  it('allows Microsoft credential refresh on the admin pool during mailbox initialization', async () => {
    const pro = await fixture();
    await pro.transport('microsoft');
    const { mailboxId, providerId } = await pro.mailbox('graph@example.test', 'microsoft');
    await db('microsoft_email_provider_config').insert({
      tenant: pro.tenant, email_provider_id: providerId, client_id: 'test-client',
      client_secret: 'test-secret', tenant_id: 'test-directory', redirect_uri: 'https://example.test',
      access_token: 'expired-token',
    });
    removeMatcher = registerEmailConversationMatcherAvailability((tenant) => tenant === pro.tenant);

    // Reproduce the adapter's awaited token write on a different connection.
    // Bound the lock wait so the regression fails promptly instead of hanging.
    const initialize = vi.spyOn(EmailProviderManager.prototype, 'initialize').mockImplementation(async () => {
      await db.transaction(async (adminTrx) => {
        await adminTrx.raw("SET LOCAL lock_timeout = '750ms'");
        await tenantDb(adminTrx, pro.tenant).table('microsoft_email_provider_config')
          .where({ email_provider_id: providerId }).update({ access_token: 'refreshed-token' });
      });
    });
    vi.spyOn(EmailProviderManager.prototype, 'getAvailableProviders')
      .mockResolvedValue([{ providerId, providerType: 'microsoft' } as never]);

    const conversation = await pro.create(pro.input(mailboxId));
    expect(initialize).toHaveBeenCalledOnce();
    await expect(tenantDb(db, pro.tenant).table('microsoft_email_provider_config')
      .where({ email_provider_id: providerId }).first('access_token')).resolves.toEqual({ access_token: 'refreshed-token' });
    await expect(tenantDb(db, pro.tenant).table(channels)
      .where({ conversation_id: conversation.conversationId }).first('mailbox_id')).resolves.toEqual({ mailbox_id: mailboxId });

    initialize.mockImplementationOnce(async () => {
      await tenantDb(db, pro.tenant).table('microsoft_email_provider_config')
        .where({ email_provider_id: providerId }).delete();
    });
    await expect(pro.create(pro.input(mailboxId))).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CANNOT_RECEIVE' });
    expect(await tenantDb(db, pro.tenant).table(channels)).toHaveLength(1);
  });

  it('replays identical requests once and rolls back a failed channel insert inside a caller transaction', async () => {
    const pro = await fixture();
    const other = await pro.mailbox('other@example.test');
    removeMatcher = registerEmailConversationMatcherAvailability((tenant) => tenant === pro.tenant);
    const input = pro.input();
    const [created, retry] = await Promise.all([pro.create(input), pro.create(input)]);
    expect(retry).toEqual(created);
    await expect(pro.create(input)).resolves.toEqual(created);
    await expect(pro.create({ ...input, subject: 'Changed' })).rejects.toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });
    await expect(pro.create({ ...input, mailboxId: other.mailboxId })).rejects.toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });

    await db.transaction(async (trx) => {
      await trx.raw(`ALTER TABLE ?? ADD CONSTRAINT s21_test_rollback CHECK (subject <> 'Rollback fixture')`, [channels]);
      const failed = pro.input(pro.sender.mailboxId, 'Rollback fixture');
      await expect(createTicketEmailConversation(trx, pro.actor, pro.ticketId, failed)).rejects.toThrow(/s21_test_rollback/);
      expect(await trx('conversations').where({ tenant: pro.tenant, creation_operation_id: failed.creationOperationId })).toEqual([]);
      expect(await trx(channels).where({ tenant: pro.tenant })).toHaveLength(1);
      await trx.raw('ALTER TABLE ?? DROP CONSTRAINT s21_test_rollback', [channels]);
    });

    await db('tenants').where({ tenant: pro.tenant }).update({ plan: 'essentials' });
    await expect(getConversation(app, pro.actor, pro.owner, created.conversationId))
      .resolves.toMatchObject({ kindRegistered: false, canPost: false });
    await expect(pro.create(input)).rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    expect(smtp.messages).toEqual([]);
  });

  it('admits shared IT with a live seat arrangement and refuses replay once matching is unavailable', async () => {
    const pro = await fixture();
    const other = await fixture();
    await db('co_managed_seat_arrangements').insert({
      tenant: pro.tenant, client_id: pro.clientId, arrangement_id: randomUUID(),
      allocation_id: randomUUID(), state: 'active',
    });
    removeMatcher = registerEmailConversationMatcherAvailability((tenant) => tenant === pro.tenant);
    const request = { ...pro.input(), audience: 'shared_it' as const };
    await expect(createTicketEmailConversation(app, pro.actor, pro.ticketId, request))
      .resolves.toMatchObject({ audience: 'shared_it' });
    await expect(other.create()).rejects.toMatchObject({ code: 'EMAIL_REPLY_MATCHER_UNAVAILABLE' });
    removeMatcher();
    await expect(createTicketEmailConversation(app, pro.actor, pro.ticketId, request))
      .rejects.toMatchObject({ code: 'EMAIL_REPLY_MATCHER_UNAVAILABLE' });
    expect(await db(channels).where({ tenant: pro.tenant })).toHaveLength(1);
  });

  it('scopes channels, thread metadata, correspondents, export and deletion by tenant and conversation', async () => {
    const pro = await fixture();
    const neighbour = await fixture();
    removeMatcher = registerEmailConversationMatcherAvailability((tenant) => [pro.tenant, neighbour.tenant].includes(tenant));
    const [first, second, kept] = await Promise.all([
      pro.create(), pro.create(pro.input(pro.sender.mailboxId, 'Second thread')), neighbour.create(),
    ]);
    const table = (name: string) => tenantDb(app, pro.tenant).table(name);
    const identityTables = ['contacts', 'users', 'ticket_watchers', 'client_portal_user_billing_profiles'];
    const identityRows = async () => Promise.all(identityTables.map((name) => table(name).select('*')));
    const before = await identityRows();

    await app.transaction(async (trx) => {
      const scoped = tenantDb(trx, pro.tenant);
      await scoped.table(channels).where({ conversation_id: first.conversationId }).update({
        root_message_id: '<first@example.test>', reference_chain: ['<first@example.test>'], revision: 2, updated_at: new Date(),
      });
      await addEmailConversationCorrespondents(trx, pro.tenant, first.conversationId, [' Vendor@example.test ', 'vendor@example.test']);
      await addEmailConversationCorrespondents(trx, pro.tenant, second.conversationId, ['Other@example.test']);
      await addEmailConversationCorrespondents(trx, neighbour.tenant, kept.conversationId, ['Vendor@example.test']);
    });
    await db.transaction((trx) => emailConversationStorageMigration.up(trx));
    await expect(app.transaction((trx) => addEmailConversationCorrespondents(
      trx, pro.tenant, kept.conversationId, ['outsider@example.test'],
    ))).rejects.toThrow(/email_conversation_correspondents_channel_fk/);

    expect(await table(channels).orderBy('subject')).toMatchObject([
      {
        conversation_id: second.conversationId, mailbox_id: pro.sender.mailboxId, subject: 'Second thread',
        root_message_id: null, reference_chain: [], revision: 1,
      },
      {
        conversation_id: first.conversationId, mailbox_id: pro.sender.mailboxId, subject: 'Vendor follow-up',
        root_message_id: '<first@example.test>', reference_chain: ['<first@example.test>'], revision: 2,
      },
    ]);
    expect(await table(correspondents).orderBy('email_address')).toMatchObject([
      { conversation_id: second.conversationId, email_address: 'other@example.test' },
      { conversation_id: first.conversationId, email_address: 'vendor@example.test' },
    ]);
    expect(await identityRows()).toEqual(before);

    expect(tenantExportOrder()).toEqual(expect.arrayContaining([channels, correspondents]));
    expect((await exportTenantData({ tenantId: pro.tenant, requestedBy: 'S21' })).success).toBe(true);
    expect((await exportTenantDataActivity({ tenantId: pro.tenant, requestedBy: 'S21' })).success).toBe(true);
    expect(harness.uploads).toHaveLength(2);
    for (const payload of harness.uploads) {
      const exported = JSON.parse(payload).tables;
      for (const name of [channels, correspondents]) {
        expect(exported[name].map((row: { tenant: string }) => row.tenant)).toEqual([pro.tenant, pro.tenant]);
        expect(exported[name].map((row: { conversation_id: string }) => row.conversation_id).sort())
          .toEqual([first.conversationId, second.conversationId].sort());
      }
    }

    await runWithTenant(pro.tenant, () => db.transaction(async (trx) => {
      await deleteTicketChildRecords(trx, pro.ticketId, pro.tenant, { ticket_number: 'S21' });
      await tenantDb(trx, pro.tenant).table('tickets').where({ ticket_id: pro.ticketId }).delete();
    }));
    for (const name of [channels, correspondents]) {
      expect(await table(name)).toEqual([]);
    }

    // Repopulate before testing the ordered tenant deletion against the same database.
    const secondTicketId = randomUUID();
    await db('tickets').insert({
      tenant: pro.tenant, ticket_id: secondTicketId, client_id: pro.clientId, ticket_number: 'S21-copy', title: 'S21',
    });
    const doomed = await createTicketEmailConversation(app, pro.actor, secondTicketId, pro.input());
    await app.transaction((trx) => addEmailConversationCorrespondents(trx, pro.tenant, doomed.conversationId, ['vendor@example.test']));
    const columns = await db('information_schema.columns').where({ table_schema: 'public' })
      .whereIn('column_name', ['tenant', 'tenant_id']).select('table_name', 'column_name');
    const tenantColumns = new Map(columns.map(({ table_name, column_name }) => [table_name, column_name]));
    await db.transaction(async (trx) => {
      for (const name of [...tenantDeletionOrder(), 'tenants']) {
        const column = tenantColumns.get(name);
        if (column) await trx(name).where(column, pro.tenant).delete();
      }
    });
    for (const name of [channels, correspondents]) {
      expect(await table(name)).toEqual([]);
      expect(await tenantDb(app, neighbour.tenant).table(name).pluck('conversation_id')).toEqual([kept.conversationId]);
    }
  });
});

async function sendFixture(shared = false) {
  const pro = await fixture();
  const { tenant, actor, owner } = pro;
  const table = (name: string) => tenantDb(db, tenant).table(name);
  removeMatcher = registerEmailConversationMatcherAvailability((id) => id === tenant);
  const boardId = randomUUID();
  const arrangementId = randomUUID();
  if (shared) {
    await table('boards').insert({ tenant, board_id: boardId, board_name: 'Shared' });
    await table('tickets').where({ ticket_id: pro.ticketId }).update({ board_id: boardId });
    await table('co_managed_seat_arrangements').insert({
      tenant, client_id: pro.clientId, arrangement_id: arrangementId, allocation_id: randomUUID(), state: 'active',
    });
    await table('co_managed_seat_board_scopes').insert({
      tenant, arrangement_id: arrangementId, board_id: boardId, can_create: true,
    });
  }
  const { conversationId } = await pro.create({
    ...pro.input(), audience: shared ? 'shared_it' : 'organization_private',
  });
  // Existing channels can prepare without changing matcher admission for new channels.
  removeMatcher();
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
  const save = (expectedRevision = 0, next = payload) =>
    saveConversationDraft(app, actor, owner, conversationId, { expectedRevision, payload: next });
  const getDraft = () => getConversationDraft(app, actor, owner, conversationId);
  const prepare = (revision = 1) => prepareEmailConversationSend(app, actor, { conversationId, revision }, storage);
  const confirm = ({ operationId, envelopeHash, revision }: EmailConversationSendReview, connection = app) =>
    confirmEmailConversationSend(connection, actor, { operationId, envelopeHash, revision }, storage);
  const draft = () => table('conversation_drafts').where({ conversation_id: conversationId, author_id: actor.userId });
  const upload = async (content = Buffer.from('reviewed bytes')) => {
    const file = await uploadConversationFile(app, actor, {
      ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversationId, conversationId,
    }, { fileId: randomUUID(), fileName: 'vendor.txt', mimeType: 'text/plain', content }, storage);
    payload.selectedFileIds.push(file.fileId);
    return file;
  };
  return { ...pro, conversationId, arrangementId, table, payload, save, getDraft, prepare, confirm, draft, objects, storage, upload };
}

// Opt-in capture from the synthetic fixtures for the standalone S22 review guide.
function reviewEvidence(scenario: string, observed: object) {
  if (process.env.S22_REVIEW_EVIDENCE === '1') {
    console.info('S22_EVIDENCE ' + JSON.stringify({ scenario, observed }));
  }
}

describe('T022 S22 synchronous email review and confirmation', () => {
  it('returns and persists the exact envelope, then confirms once with the reviewed file and no native effects', async () => {
    const f = await sendFixture();
    const initialize = vi.spyOn(EmailProviderManager.prototype, 'initialize');
    const sendEmail = vi.spyOn(EmailProviderManager.prototype, 'sendEmail');
    const attachment = await f.upload();
    await f.save();
    const statusId = randomUUID();
    await f.table('statuses').insert({
      tenant: f.tenant, status_id: statusId, name: 'In progress', status_type: 'ticket', is_closed: false,
      order_number: 1, created_by: f.actor.userId,
    });
    await f.table('tickets').where({ ticket_id: f.ticketId }).update({
      status_id: statusId, response_state: 'awaiting_internal', sla_response_at: new Date(),
      sla_response_met: true, sla_resolution_due_at: new Date(), sla_total_pause_minutes: 12,
    });
    await f.table('ticket_bundle_settings').insert({
      tenant: f.tenant, master_ticket_id: f.ticketId, mode: 'sync_updates', reopen_on_child_reply: true,
    });
    const native = () => Promise.all([
      ...['tickets', 'sla_audit_log', 'sla_notifications_sent', 'ticket_bundle_settings', 'ticket_bundle_mirrors',
        'ticket_bundle_status_propagations', 'ticket_comment_email_deliveries'].map((name) => f.table(name).select('*')),
      f.table('comment_threads').whereNull('conversation_id'),
    ]);
    const before = await native();
    const review = await f.prepare();
    const operation = () => f.table(operations).where({ operation_id: review.operationId });
    const envelope = {
      version: 1, mailboxId: f.sender.mailboxId, transport: 'smtp', microsoftProviderId: null,
      from: { email: 'support@example.test', name: 'Support' },
      to: ['vendor@example.test'], cc: ['tech@example.test'], subject: 'Vendor follow-up',
      bodyText: f.payload.content, parentCommentId: null, files: [attachment],
    };
    expect(review).toMatchObject({ envelope, revision: 1 });
    expect(review.envelope).toEqual(envelope);
    expect(review.envelopeHash).toMatch(/^[0-9a-f]{64}$/);
    const prepared = await operation().first();
    expect(prepared).toMatchObject({
      tenant: f.tenant, author_id: f.actor.userId, conversation_id: f.conversationId, draft_revision: 1,
      state: 'reviewed', outcome_unknown: false, reviewed_envelope: envelope, envelope_hash: review.envelopeHash,
      comment_id: null, thread_id: null,
    });

    expect(hashEmailConversationEnvelope(prepared.reviewed_envelope)).toBe(review.envelopeHash);
    const copyId = publicationCopyId(f.tenant, attachment.fileId, review.operationId);
    await expect(readConversationFile(app, f.actor, copyId, f.storage)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect(await f.getDraft()).toEqual({ revision: 1, payload: f.payload });
    expect(await f.table('comments')).toEqual([]);
    expect(await f.table('conversation_message_publications')).toEqual([]);
    expect(await f.table('conversation_message_events')).toEqual([]);
    expect(harness.publishWorkflow).not.toHaveBeenCalled();
    expect(await native()).toEqual(before);

    const [one, two] = await Promise.all([f.confirm(review), f.confirm(review)]);
    expect(one.status).toBe('confirmed');
    if (one.status !== 'confirmed') throw new Error('Expected publication');
    expect(two).toEqual(one);
    await expect(f.confirm(review)).resolves.toEqual(one);
    expect(await f.table('comments')).toMatchObject([
      { comment_id: one.commentId, thread_id: one.threadId, note: envelope.bodyText, is_internal: true, publish_state: 'published' },
    ]);
    expect(await f.table('comment_threads')).toMatchObject([
      { thread_id: one.threadId, conversation_id: f.conversationId, collaboration_audience: 'organization_private', is_internal: true },
    ]);
    const receipts = await f.table('conversation_message_publications');
    expect(receipts).toMatchObject([
      { operation_id: review.operationId, comment_id: one.commentId, thread_id: one.threadId, draft_revision: 1 },
    ]);
    expect(await f.table('conversation_message_events')).toMatchObject([{ comment_id: one.commentId }]);
    const consumedDraft = await f.getDraft();
    expect(consumedDraft).toEqual({ revision: 2, payload: null });
    const pending = await operation().first();
    expect(pending).toMatchObject({ state: 'pending', comment_id: one.commentId, thread_id: one.threadId });
    expect(await f.storage.download(conversationFilePath(f.tenant, copyId))).toEqual(Buffer.from('reviewed bytes'));
    expect((await readConversationFile(app, f.actor, copyId, f.storage)).file)
      .toMatchObject({ ...attachment, fileId: copyId });
    const after = await native();
    expect(after).toEqual(before);
    expect(smtp.messages).toEqual([]);
    expect(initialize).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(harness.publishWorkflow).toHaveBeenCalledExactlyOnceWith({
      eventType: 'TICKET_CONVERSATION_MESSAGE_ADDED',
      payload: expect.objectContaining({ kind: 'email', direction: 'outbound', messageId: one.commentId }),
    }, { eventId: one.commentId, strict: true });

    const nativeTables = ['tickets', 'sla_audit_log', 'sla_notifications_sent', 'ticket_bundle_settings',
      'ticket_bundle_mirrors', 'ticket_bundle_status_propagations', 'ticket_comment_email_deliveries', 'main stream threads'];
    reviewEvidence('prepare and ticket isolation', {
      review, prepared, consumedDraft, confirmation: one, duplicate: two, pending, receipts,
      smtpMessageCount: smtp.messages.length,
      transportCalls: sendEmail.mock.calls.length, eventTypes: harness.publishWorkflow.mock.calls.map(([event]) => event.eventType),
      nativeBefore: Object.fromEntries(nativeTables.map((name, i) => [name, before[i]])),
      nativeAfter: Object.fromEntries(nativeTables.map((name, i) => [name, after[i]])),
    });
  });

  it.each(['pending', 'sent', 'sending'] as const)('replays a %s publication after mailbox disconnection and sibling invalidation', async (state) => {
    const f = await sendFixture();
    await f.save();
    const sibling = await f.prepare();
    const review = await f.prepare();
    const published = await f.confirm(review);
    expect(published).toMatchObject({ status: 'confirmed', commentId: expect.any(String), threadId: expect.any(String) });

    const operation = () => f.table(operations).where({ operation_id: review.operationId });
    if (state !== 'pending') await operation().update({ state, outcome_unknown: state === 'sending' });
    const snapshot = async () => ({
      operation: await operation().first(),
      comments: await f.table('comments'),
      threads: await f.table('comment_threads'),
      receipts: await f.table('conversation_message_publications'),
      draft: await f.draft().first(),
      events: await f.table('conversation_message_events'),
      participants: await f.table('conversation_participants'),
      conversation: await f.table('conversations').first(),
    });
    const before = await snapshot();
    expect(before.operation).toMatchObject({ state, outcome_unknown: state === 'sending' });
    expect(before.comments).toHaveLength(1);
    expect(before.receipts).toHaveLength(1);
    await f.table('email_providers').where({ id: f.sender.providerId }).update({ status: 'disconnected' });
    await expect(f.confirm(sibling)).resolves.toEqual({ status: 'new_review_required' });
    const replay = await f.confirm(review);
    const after = await snapshot();
    expect(replay).toEqual(published);
    expect(after).toEqual(before);
    expect(harness.publishWorkflow).toHaveBeenCalledTimes(1);
    reviewEvidence(`disconnected replay (${state})`, { published, replay, before, after });
  });

  it('rejects disconnected replay with conflicting input or without current author authority', async () => {
    const f = await sendFixture();
    await f.save();
    const review = await f.prepare();
    await expect(f.confirm(review)).resolves.toMatchObject({ status: 'confirmed' });
    await f.table('email_providers').where({ id: f.sender.providerId }).update({ status: 'disconnected' });

    await expect(f.confirm({ ...review, envelopeHash: '0'.repeat(64) }))
      .rejects.toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });
    await expect(f.confirm({ ...review, revision: review.revision + 1 }))
      .rejects.toMatchObject({ code: 'CONVERSATION_OPERATION_CONFLICT' });

    const anotherId = randomUUID();
    await f.table('users').insert({
      tenant: f.tenant, user_id: anotherId, username: anotherId, email: 'other@example.test', hashed_password: 'x', user_type: 'internal',
    });
    await f.table('user_roles').insert({ tenant: f.tenant, user_id: anotherId, role_id: f.roleId });
    const { operationId, envelopeHash, revision } = review;
    await expect(confirmEmailConversationSend(app, { ...f.actor, userId: anotherId }, { operationId, envelopeHash, revision }, f.storage))
      .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });

    await f.table('role_permissions').where({ role_id: f.roleId }).whereIn('permission_id',
      f.table('permissions').where({ resource: 'ticket', action: 'update' }).select('permission_id')).delete();
    const refusal = await f.confirm(review).then(() => null, (error: { code: string }) => error.code);
    const receipts = await f.table('conversation_message_publications');
    expect(refusal).toBe('CONVERSATION_FORBIDDEN');
    expect(receipts).toHaveLength(1);
    reviewEvidence('revoked authority on replay', { refusal, receipts });
  });

  it('permanently supersedes an unverified changed sender address with no matching receiver', async () => {
    const f = await sendFixture();
    await f.save();
    const review = await f.prepare();
    const before = await f.getDraft();
    const sender = () => f.table('email_sender_addresses').where({ sender_id: f.sender.mailboxId });
    const operation = () => f.table(operations).where({ operation_id: review.operationId });
    const replacement = 'unmatched@example.test';
    const matchingReceivers = await f.table('email_providers').where({ mailbox: replacement }).pluck('id');
    expect(matchingReceivers).toEqual([]);
    // SMTP address edits clear verification until the replacement is verified.
    await sender().update({ email_address: replacement, verification_status: 'unverified', verified_at: null });
    const senderAfterChange = await sender().first('email_address', 'verification_status');
    expect(senderAfterChange).toEqual({ email_address: replacement, verification_status: 'unverified' });
    const changed = await f.confirm(review);
    expect(changed).toEqual({ status: 'new_review_required' });
    const superseded = await operation().first();
    expect(superseded).toMatchObject({ state: 'superseded', comment_id: null, thread_id: null });
    expect(await f.getDraft()).toEqual(before);
    expect(await f.table('conversation_message_publications')).toEqual([]);

    const restoredAddress = review.envelope.from.email;
    await sender().update({ email_address: restoredAddress, verification_status: 'verified', verified_at: new Date() });
    const senderAfterRestore = await sender().first('email_address', 'verification_status');
    expect(senderAfterRestore).toEqual({ email_address: restoredAddress, verification_status: 'verified' });
    const restored = await f.confirm(review);
    const operationAfterRestore = await operation().first();
    const draftAfterRestore = await f.getDraft();
    const publicationsAfterRestore = await f.table('conversation_message_publications');
    expect(restored).toEqual({ status: 'new_review_required' });
    expect(operationAfterRestore).toEqual(superseded);
    expect(draftAfterRestore).toEqual(before);
    expect(publicationsAfterRestore).toEqual([]);
    expect(await f.table('comments')).toEqual([]);

    const fresh = await f.prepare();
    expect(fresh.operationId).not.toBe(review.operationId);
    expect(fresh.envelopeHash).toBe(review.envelopeHash);
    const freshResult = await f.confirm(fresh);
    expect(freshResult).toMatchObject({ status: 'confirmed' });
    expect(await f.table('conversation_message_publications')).toMatchObject([{ operation_id: fresh.operationId }]);
    reviewEvidence('unmatched sender and restoration', {
      replacement, matchingReceivers, senderAfterChange, changed, superseded, restoredAddress, senderAfterRestore, restored, operationAfterRestore,
      draftBefore: before, draftAfterRestore, publicationsAfterRestore, freshResult,
    });
  });

  it('permanently supersedes a changed subject during receiver disconnection', async () => {
    const f = await sendFixture();
    await f.upload();
    await f.save();
    const review = await f.prepare();
    const channel = () => f.table(channels).where({ conversation_id: f.conversationId });
    const receiver = () => f.table('email_providers').where({ id: f.sender.providerId });
    const operation = () => f.table(operations).where({ operation_id: review.operationId });
    const publications = () => f.table('conversation_message_publications');
    const snapshot = async () => ({
      channel: await channel().first('subject'),
      receiver: await receiver().first('status'),
      draft: await f.getDraft(),
      operation: await operation().first(),
      publicationCount: (await publications()).length,
    });
    const before = await snapshot();
    const originalSubject = review.envelope.subject;
    expect(before).toMatchObject({
      channel: { subject: originalSubject }, receiver: { status: 'connected' },
      operation: { state: 'reviewed', comment_id: null, thread_id: null }, publicationCount: 0,
    });

    await channel().update({ subject: 'Changed during disconnection' });
    await receiver().update({ status: 'disconnected' });
    const changed = await f.confirm(review);
    const afterChange = await snapshot();
    expect(changed).toEqual({ status: 'new_review_required' });
    expect(afterChange).toMatchObject({
      channel: { subject: 'Changed during disconnection' }, receiver: { status: 'disconnected' },
      operation: { state: 'superseded', comment_id: null, thread_id: null }, publicationCount: 0,
    });
    expect(afterChange.draft).toEqual(before.draft);
    expect(await f.table('comments')).toEqual([]);

    await channel().update({ subject: originalSubject });
    await receiver().update({ status: 'connected' });
    const restored = await f.confirm(review);
    const afterRestore = await snapshot();
    expect(restored).toEqual({ status: 'new_review_required' });
    expect(afterRestore).toEqual({ ...afterChange, channel: before.channel, receiver: before.receiver });
    expect(await f.table('comments')).toEqual([]);

    const fresh = await f.prepare();
    expect(fresh.operationId).not.toBe(review.operationId);
    expect(fresh.envelopeHash).toBe(review.envelopeHash);
    const freshResult = await f.confirm(fresh);
    const freshOperation = await f.table(operations).where({ operation_id: fresh.operationId }).first();
    const receipts = await publications();
    expect(freshResult).toMatchObject({ status: 'confirmed' });
    expect(freshOperation).toMatchObject({ state: 'pending' });
    expect(receipts).toMatchObject([{ operation_id: fresh.operationId }]);
    reviewEvidence('changed subject during disconnection and restoration', {
      before, changed, afterChange, restored, afterRestore, freshResult, freshOperation, receipts,
    });
  });

  it('preserves a review during a temporary disconnection and confirms it once reconnected', async () => {
    const f = await sendFixture();
    await f.upload();
    await f.save();
    const review = await f.prepare();
    const receiver = () => f.table('email_providers').where({ id: f.sender.providerId });
    const before = await f.table(operations).first();
    const draft = await f.getDraft();
    await receiver().update({ status: 'disconnected' });
    const refusal = await f.confirm(review).then(() => null, (error: { code: string }) => error.code);
    const after = await f.table(operations).first();
    const draftAfter = await f.getDraft();
    const receiptsDuringOutage = await f.table('conversation_message_publications');
    const filesDuringOutage = await f.table('conversation_file_publications').select('status');
    const commentsDuringOutage = await f.table('comments');
    const attentionDuringOutage = await f.table('conversation_message_events');
    expect(refusal).toBe('EMAIL_MAILBOX_CANNOT_RECEIVE');
    expect(after).toEqual(before);
    expect(draftAfter).toEqual(draft);
    expect(receiptsDuringOutage).toEqual([]);
    expect(filesDuringOutage).toEqual([{ status: 'prepared' }]);
    expect(commentsDuringOutage).toEqual([]);
    expect(attentionDuringOutage).toEqual([]);
    expect(harness.publishWorkflow).not.toHaveBeenCalled();

    await receiver().update({ status: 'connected' });
    const recovered = await f.confirm(review);
    expect(recovered).toMatchObject({ status: 'confirmed' });
    const receipts = await f.table('conversation_message_publications');
    const recoveredOperation = await f.table(operations).first();
    expect(receipts).toMatchObject([{ operation_id: review.operationId }]);
    expect(recoveredOperation).toMatchObject({ operation_id: review.operationId, state: 'pending' });
    reviewEvidence('temporary outage and recovery', {
      refusal, before, after, draftBefore: draft, draftAfter, receiptsDuringOutage, filesDuringOutage,
      commentsDuringOutage, attentionDuringOutage, recovered, recoveredOperation, receipts,
    });
  });

  it.each(['changed staged bytes', 'unchanged content'] as const)(
    'handles a NULL outbound provider with %s', async (scenario) => {
      const f = await sendFixture();
      const attachment = await f.upload();
      await f.save();
      const review = await f.prepare();
      const copyPath = conversationFilePath(f.tenant, publicationCopyId(f.tenant, attachment.fileId, review.operationId));
      const originalBytes = await f.storage.download(copyPath);
      const changed = scenario === 'changed staged bytes';
      const settings = () => f.table('tenant_email_settings');
      const operation = () => f.table(operations).where({ operation_id: review.operationId });
      const snapshot = async () => ({
        settings: await settings().first('email_provider'),
        operation: await operation().first(),
        draft: await f.getDraft(),
        stagedBytes: Buffer.from(await f.storage.download(copyPath)).toString('hex'),
        files: await f.table('conversation_file_publications').select('status'),
        receipts: await f.table('conversation_message_publications'),
        comments: await f.table('comments'),
        attention: await f.table('conversation_message_events'),
        workflowCalls: harness.publishWorkflow.mock.calls.length,
      });
      const confirmOriginal = () => f.confirm(review).catch((error) => ({ error: error.code ?? error.name }));

      const before = await snapshot();
      await settings().update({ email_provider: null });
      if (changed) {
        const bytes = Buffer.from(originalBytes);
        bytes[0] ^= 1;
        f.objects.set(copyPath, bytes);
      }
      const result = await confirmOriginal();
      const unavailable = await snapshot();

      await settings().update({ email_provider: review.envelope.transport });
      f.objects.set(copyPath, originalBytes);
      const restored = await confirmOriginal();
      const recovered = await snapshot();
      reviewEvidence(`null outbound provider (${scenario})`, { review, before, result, unavailable, restored, recovered });

      expect.soft(result).toEqual(changed ? { status: 'new_review_required' } : { error: 'EMAIL_MAILBOX_CANNOT_SEND' });
      expect.soft(unavailable).toMatchObject({
        settings: { email_provider: null }, draft: before.draft, files: [{ status: 'prepared' }],
        operation: { state: changed ? 'superseded' : 'reviewed', comment_id: null, thread_id: null },
        receipts: [], comments: [], attention: [], workflowCalls: 0,
      });
      if (changed) {
        expect(restored).toEqual({ status: 'new_review_required' });
        expect(recovered).toEqual({ ...unavailable, settings: before.settings, stagedBytes: before.stagedBytes });
        const fresh = await f.prepare();
        expect(fresh.operationId).not.toBe(review.operationId);
        expect(fresh.envelopeHash).toBe(review.envelopeHash);
        const freshResult = await f.confirm(fresh);
        const receipts = await f.table('conversation_message_publications');
        expect(freshResult).toMatchObject({ status: 'confirmed' });
        expect(receipts).toMatchObject([{ operation_id: fresh.operationId }]);
        reviewEvidence('fresh review after null outbound provider', { fresh, freshResult, receipts });
      } else {
        expect(unavailable.operation).toEqual(before.operation);
        expect(restored).toMatchObject({ status: 'confirmed' });
        expect(recovered).toMatchObject({
          operation: { operation_id: review.operationId, state: 'pending' },
          receipts: [{ operation_id: review.operationId }],
        });
      }
    },
  );

  it.each(['source byte', 'staged byte', 'recipient', 'sender', 'unchanged content'] as const)(
    'handles a missing tenant email settings row with %s', async (scenario) => {
      const f = await sendFixture();
      const attachment = await f.upload();
      await f.save();
      const review = await f.prepare();
      const sourcePath = conversationFilePath(f.tenant, attachment.fileId);
      const copyPath = conversationFilePath(f.tenant, publicationCopyId(f.tenant, attachment.fileId, review.operationId));
      const settings = () => f.table('tenant_email_settings');
      const sender = () => f.table('email_sender_addresses').where({ sender_id: f.sender.mailboxId });
      const originalSettings = await settings().first();
      const changed = scenario !== 'unchanged content';
      const snapshot = async () => ({
        settingsRows: (await settings().select('tenant')).length,
        sender: await sender().first('email_address', 'display_name'),
        operation: await f.table(operations).where({ operation_id: review.operationId }).first(),
        draft: await f.getDraft(),
        sourceBytes: Buffer.from(await f.storage.download(sourcePath)).toString('hex'),
        stagedBytes: Buffer.from(await f.storage.download(copyPath)).toString('hex'),
        files: await f.table('conversation_file_publications').select('status'),
        publications: await f.table('conversation_message_publications'),
        messages: await f.table('comments'),
        workflowCalls: harness.publishWorkflow.mock.calls.length,
      });
      const confirmOriginal = () => f.confirm(review).catch((error) => ({ error: error.code ?? error.name }));
      const before = await snapshot();
      expect(before.settingsRows).toBe(1);
      expect(await settings().delete()).toBe(1);

      if (scenario === 'source byte' || scenario === 'staged byte') {
        const path = scenario === 'source byte' ? sourcePath : copyPath;
        const bytes = Buffer.from(await f.storage.download(path));
        bytes[0] ^= 1;
        f.objects.set(path, bytes);
      } else if (scenario === 'recipient') {
        // Change the stored payload at the reviewed revision to exercise envelope comparison.
        await f.draft().update({ extension_fields: JSON.stringify({
          [EMAIL_RECIPIENTS_DRAFT_FIELD]: { to: ['changed@example.test'], cc: review.envelope.cc },
        }) });
      } else if (scenario === 'sender') {
        await sender().update({ display_name: 'Changed sender' });
      }

      const during = await snapshot();
      const result = await confirmOriginal();
      const unavailable = await snapshot();

      await settings().insert({
        ...originalSettings,
        custom_domains: JSON.stringify(originalSettings.custom_domains),
        provider_configs: JSON.stringify(originalSettings.provider_configs),
      });
      f.objects.set(sourcePath, Buffer.from(before.sourceBytes, 'hex'));
      f.objects.set(copyPath, Buffer.from(before.stagedBytes, 'hex'));
      if (scenario === 'recipient') {
        await f.draft().update({ extension_fields: JSON.stringify(f.payload.extensionFields) });
      } else if (scenario === 'sender') {
        await sender().update({ display_name: before.sender.display_name });
      }
      const restored = await confirmOriginal();
      const recovered = await snapshot();
      reviewEvidence(`missing tenant email settings (${scenario})`, {
        review, before, during, result, unavailable, restored, recovered,
      });

      expect.soft(result).toEqual(changed ? { status: 'new_review_required' } : { error: 'EMAIL_MAILBOX_CANNOT_SEND' });
      expect.soft(unavailable).toMatchObject({
        settingsRows: 0, draft: during.draft, files: [{ status: 'prepared' }],
        operation: { state: changed ? 'superseded' : 'reviewed', comment_id: null, thread_id: null },
        publications: [], messages: [], workflowCalls: 0,
      });
      expect(recovered.settingsRows).toBe(1);
      if (changed) {
        expect(restored).toEqual({ status: 'new_review_required' });
        expect(recovered).toEqual({ ...before, operation: unavailable.operation });
        const fresh = await f.prepare();
        expect(fresh.operationId).not.toBe(review.operationId);
        expect(fresh.envelopeHash).toBe(review.envelopeHash);
        const freshResult = await f.confirm(fresh);
        const freshOperation = await f.table(operations).where({ operation_id: fresh.operationId }).first();
        const published = await snapshot();
        expect(freshResult).toMatchObject({ status: 'confirmed' });
        expect(freshOperation).toMatchObject({ state: 'pending' });
        expect(published.publications).toMatchObject([{ operation_id: fresh.operationId }]);
        expect(published.messages).toHaveLength(1);
        reviewEvidence(`fresh review after missing tenant email settings (${scenario})`, { fresh, freshResult, freshOperation, published });
      } else {
        expect(unavailable).toEqual({ ...before, settingsRows: 0 });
        expect(restored).toMatchObject({ status: 'confirmed' });
        expect(recovered).toMatchObject({
          draft: { revision: 2, payload: null },
          operation: { operation_id: review.operationId, state: 'pending' },
          publications: [{ operation_id: review.operationId }],
        });
        expect(recovered.messages).toHaveLength(1);
        await settings().delete();
        const replay = await confirmOriginal();
        const afterReplay = await snapshot();
        expect(replay).toEqual(restored);
        expect(afterReplay).toEqual({ ...recovered, settingsRows: 0 });
        reviewEvidence('confirmed replay with missing tenant email settings', { restored, replay, recovered, afterReplay });
      }
    },
  );

  it.each(['bcc', 'replyTo'])('rejects hidden or unsupported recipient input (%s)', async (field) => {
    const f = await sendFixture();
    const bad = { [EMAIL_RECIPIENTS_DRAFT_FIELD]: { to: ['vendor@example.test'], cc: [], [field]: ['hidden@example.test'] } };
    await expect(f.save(0, { ...f.payload, extensionFields: bad })).rejects.toMatchObject({ code: 'INVALID_CONVERSATION_DRAFT' });
    await f.save();
    const request = { conversationId: f.conversationId, revision: 1, [field]: ['hidden@example.test'] };
    await expect(prepareEmailConversationSend(app, f.actor, request, f.storage)).rejects.toThrow();
    await f.draft().update({ extension_fields: JSON.stringify(bad) });
    await expect(f.prepare()).rejects.toMatchObject({ code: 'EMAIL_RECIPIENTS_INVALID' });
    expect(await f.table(operations)).toEqual([]);
  });

  const disconnectedChanges = ['sender', 'to', 'cc', 'subject', 'body', 'selection', 'file metadata', 'source byte', 'source missing', 'copy byte'] as const;
  const siblingReviewChanges = ['subject', 'source byte', 'copy byte', 'to', 'sender'] as const;
  it.each([
    ...disconnectedChanges.map((field) => ({ field, scope: 'single review', prepareSibling: false })),
    ...siblingReviewChanges.map((field) => ({ field, scope: 'sibling reviews', prepareSibling: true })),
  ])(
    'permanently supersedes $scope after a change to $field during receiver disconnection', async ({ field, prepareSibling }) => {
      const f = await sendFixture();
      const file = await f.upload();
      await f.save();
      const originalDraftRow = await f.draft().first();
      const sibling = prepareSibling ? await f.prepare() : undefined;
      const review = await f.prepare();
      if (sibling) {
        expect(sibling.revision).toBe(review.revision);
        expect(sibling.envelopeHash).toBe(review.envelopeHash);
        expect(sibling.operationId).not.toBe(review.operationId);
        expect(await f.table(operations).pluck('state')).toEqual(['reviewed', 'reviewed']);
      }
      const sourcePath = conversationFilePath(f.tenant, file.fileId);
      const receiver = () => f.table('email_providers').where({ id: f.sender.providerId });
      const sender = () => f.table('email_sender_addresses').where({ sender_id: f.sender.mailboxId });
      const channel = () => f.table(channels).where({ conversation_id: f.conversationId });
      const source = () => f.table('conversation_files').where({ file_id: file.fileId });
      const copyPath = conversationFilePath(f.tenant, publicationCopyId(f.tenant, file.fileId, review.operationId));
      const originalBytes = await f.storage.download(sourcePath);
      const changedBytes = Buffer.from(originalBytes);
      changedBytes[0] ^= 1;
      const originalDraft = await f.draft().first('extension_fields', 'content', 'selected_files');
      await receiver().update({ status: 'disconnected' });
      switch (field) {
        case 'sender':
          await sender().update({ display_name: 'New sender' });
          break;
        case 'to':
        case 'cc': {
          const current = f.payload.extensionFields[EMAIL_RECIPIENTS_DRAFT_FIELD] as { to: string[]; cc: string[] };
          await f.draft().update({
            extension_fields: JSON.stringify({ [EMAIL_RECIPIENTS_DRAFT_FIELD]: { ...current, [field]: ['changed@example.test'] } }),
          });
          break;
        }
        case 'subject':
          await channel().update({ subject: 'Different subject' });
          break;
        case 'body':
          await f.draft().update({ content: 'Different body' });
          break;
        case 'selection':
          await f.draft().update({ selected_files: JSON.stringify([]) });
          break;
        case 'file metadata':
          await source().update({ mime_type: 'application/octet-stream' });
          break;
        case 'source byte':
          f.objects.set(sourcePath, changedBytes);
          break;
        case 'source missing':
          f.objects.delete(sourcePath);
          break;
        case 'copy byte':
          f.objects.set(copyPath, changedBytes);
          break;
      }
      const snapshot = async () => ({
        receiver: await receiver().first('status'),
        sender: await sender().first('display_name'),
        channel: await channel().first('subject'),
        draft: await f.getDraft(),
        operation: await f.table(operations).where({ operation_id: review.operationId }).first(),
        sourceBytes: Buffer.from(f.objects.get(sourcePath) ?? []).toString('hex'),
        stagedBytes: Buffer.from(f.objects.get(copyPath) ?? []).toString('hex'),
        files: await f.table('conversation_file_publications').pluck('status'),
        comments: await f.table('comments'),
        threads: await f.table('comment_threads'),
        publications: await f.table('conversation_message_publications'),
        attention: await f.table('conversation_message_events'),
        workflowCalls: harness.publishWorkflow.mock.calls.length,
      });

      const confirmOriginal = () => f.confirm(review).catch((error) => ({ error: error.code ?? error.message }));
      const before = await snapshot();
      const result = await confirmOriginal();
      const after = await snapshot();

      await sender().update({ display_name: review.envelope.from.name });
      await channel().update({ subject: review.envelope.subject });
      await source().update({ mime_type: file.mimeType });
      await f.draft().update({
        ...originalDraft,
        extension_fields: JSON.stringify(originalDraft.extension_fields),
        selected_files: JSON.stringify(originalDraft.selected_files),
      });
      f.objects.set(sourcePath, originalBytes);
      f.objects.set(copyPath, originalBytes);
      await receiver().update({ status: 'connected' });

      const siblingAfterRestore = sibling && await f.confirm(sibling);
      const restored = await confirmOriginal();
      const afterRestore = await snapshot();
      reviewEvidence(`disconnected envelope change (${field})`, { review, before, result, after, restored, afterRestore });

      if (sibling) {
        expect(result).toEqual({ status: 'new_review_required' });
        expect(siblingAfterRestore).toEqual({ status: 'new_review_required' });
        expect(await f.table(operations).where({ operation_id: sibling.operationId }).first())
          .toMatchObject({ state: 'superseded', comment_id: null, thread_id: null });
      }
      const stagedStates = sibling ? ['prepared', 'prepared'] : ['prepared'];
      expect.soft(result).toEqual({ status: 'new_review_required' });
      expect.soft(after).toMatchObject({
        receiver: { status: 'disconnected' }, draft: before.draft, files: stagedStates,
        operation: { state: 'superseded', comment_id: null, thread_id: null },
        comments: [], threads: [], publications: [], attention: [], workflowCalls: 0,
      });
      expect(restored).toEqual({ status: 'new_review_required' });
      expect(afterRestore).toMatchObject({
        receiver: { status: 'connected' }, draft: { revision: 1, payload: f.payload }, files: stagedStates,
        operation: after.operation, comments: [], threads: [], publications: [], attention: [], workflowCalls: 0,
      });
      expect(await f.draft().first()).toEqual(originalDraftRow);

      const fresh = await f.prepare();
      expect(fresh.operationId).not.toBe(review.operationId);
      expect(fresh.envelopeHash).toBe(review.envelopeHash);
      const [freshResult, duplicate] = await Promise.all([f.confirm(fresh), f.confirm(fresh)]);
      const receipts = await f.table('conversation_message_publications');
      expect(freshResult).toMatchObject({ status: 'confirmed' });
      expect(receipts).toMatchObject([{ operation_id: fresh.operationId }]);
      reviewEvidence(`fresh review after disconnected change (${field})`, { fresh, freshResult, receipts });
      if (sibling) {
        expect(freshResult.status).toBe('confirmed');
        if (freshResult.status !== 'confirmed') throw new Error('Expected publication');
        expect(duplicate).toEqual(freshResult);
        const replay = await f.confirm(fresh);
        expect(replay).toEqual(freshResult);
        const finalDraft = await f.getDraft();
        expect(finalDraft).toEqual({ revision: 2, payload: null });
        const pending = await f.table(operations).where({ state: 'pending' }).select('operation_id', 'comment_id', 'thread_id');
        expect(pending).toEqual([{
          operation_id: fresh.operationId, comment_id: freshResult.commentId, thread_id: freshResult.threadId,
        }]);
        expect(await f.table('comments').pluck('comment_id')).toEqual([freshResult.commentId]);
        expect(await f.table('comment_threads').pluck('thread_id')).toEqual([freshResult.threadId]);
        expect(await f.table('conversation_message_publications')).toEqual(receipts);
        expect(harness.publishWorkflow).toHaveBeenCalledTimes(1);
        reviewEvidence(`two-review restoration (${field})`, {
          approvalA: sibling.operationId, approvalB: review.operationId, changed: result,
          restoredA: siblingAfterRestore, restoredB: restored, retainedDraftRevision: afterRestore.draft.revision,
          publicationsBeforeFreshReview: afterRestore.publications.length,
          approvalC: fresh.operationId, freshResult, duplicate, replay, finalDraft, pending, receipts,
        });
      }
    },
  );

  it('preserves open reviews for a newer revision, another author, another conversation and another tenant', async () => {
    const f = await sendFixture();
    const foreign = await sendFixture();
    const otherAuthor = { ...f.actor, userId: randomUUID() };
    await f.table('users').insert({
      tenant: f.tenant, user_id: otherAuthor.userId, username: otherAuthor.userId,
      email: 'other@example.test', hashed_password: 'x', user_type: 'internal',
    });
    await f.table('user_roles').insert({ tenant: f.tenant, user_id: otherAuthor.userId, role_id: f.roleId });
    removeMatcher = registerEmailConversationMatcherAvailability((tenant) => tenant === f.tenant);
    const otherConversation = await f.create();
    removeMatcher();

    await f.save();
    const older = await f.prepare();
    const sibling = await f.prepare();
    await f.save(1, { ...f.payload, content: 'A newer draft' });
    await saveConversationDraft(app, otherAuthor, f.owner, f.conversationId, { expectedRevision: 0, payload: f.payload });
    await saveConversationDraft(app, f.actor, f.owner, otherConversation.conversationId, { expectedRevision: 0, payload: f.payload });
    await foreign.save();
    const newer = await f.prepare(2);
    const byOtherAuthor = await prepareEmailConversationSend(app, otherAuthor, {
      conversationId: f.conversationId, revision: 1,
    }, f.storage);
    const inOtherConversation = await prepareEmailConversationSend(app, f.actor, {
      conversationId: otherConversation.conversationId, revision: 1,
    }, f.storage);
    const inOtherTenant = await foreign.prepare();

    const stale = { status: 'new_review_required' };
    expect(await Promise.all([f.confirm(older), f.confirm(sibling)])).toEqual([stale, stale]);
    expect(await f.table(operations).whereIn('operation_id', [older.operationId, sibling.operationId]).pluck('state'))
      .toEqual(['superseded', 'superseded']);
    expect(await f.table('conversation_message_publications')).toEqual([]);
    expect(await f.getDraft()).toEqual({ revision: 2, payload: { ...f.payload, content: 'A newer draft' } });

    const confirmAs = (actor: typeof f.actor, { operationId, envelopeHash, revision }: EmailConversationSendReview) =>
      confirmEmailConversationSend(app, actor, { operationId, envelopeHash, revision }, f.storage);
    for (const result of await Promise.all([
      f.confirm(newer), confirmAs(otherAuthor, byOtherAuthor), f.confirm(inOtherConversation), foreign.confirm(inOtherTenant),
    ])) {
      expect(result).toMatchObject({ status: 'confirmed' });
    }
  });

  it.each(['source', 'staged copy'])('supersedes a review when S3 reports a missing %s through StorageError', async (target) => {
    const f = await sendFixture();
    const file = await f.upload();
    await f.save();
    const review = await f.prepare();
    const before = await f.getDraft();
    const fileId = target === 'source' ? file.fileId : publicationCopyId(f.tenant, file.fileId, review.operationId);
    const path = conversationFilePath(f.tenant, fileId);
    const download = f.storage.download.bind(f.storage);
    const timeout = Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
    const transientError = new StorageError(timeout.message, 'UNKNOWN_ERROR', 's3', 'download', true, timeout);
    let failure = transientError;
    const downloadStub = vi.spyOn(f.storage, 'download').mockImplementation(async (key) => {
      if (key === path) throw failure;
      return download(key);
    });

    await expect(f.confirm(review)).rejects.toBe(transientError);
    expect(await f.table(operations)).toMatchObject([{ state: 'reviewed', comment_id: null }]);
    expect(await f.getDraft()).toEqual(before);

    const missing = Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
    failure = new StorageError(missing.message, 'UNKNOWN_ERROR', 's3', 'download', false, missing);
    await expect(f.confirm(review)).resolves.toEqual({ status: 'new_review_required' });
    expect(await f.table(operations)).toMatchObject([{ state: 'superseded', comment_id: null, thread_id: null }]);

    downloadStub.mockRestore();
    await expect(f.storage.download(path)).resolves.toEqual(Buffer.from('reviewed bytes'));
    await expect(f.confirm(review)).resolves.toEqual({ status: 'new_review_required' });
    expect(await f.getDraft()).toEqual(before);
    expect(await f.table('conversation_file_publications')).toMatchObject([{ status: 'prepared' }]);
    for (const name of ['comments', 'comment_threads', 'conversation_message_publications', 'conversation_message_events']) {
      expect(await f.table(name)).toEqual([]);
    }
    expect(harness.publishWorkflow).not.toHaveBeenCalled();
  });

  it('preserves a newer saved draft and refuses ordinary publication into email', async () => {
    const f = await sendFixture();
    await f.save();
    const review = await f.prepare();
    expect(() => bindReviewedConversationPublisher(getConversationKind('email')!))
      .toThrowError(expect.objectContaining({ code: 'CONVERSATION_KIND_UNAVAILABLE' }));
    await expect(publishConversationMessage(app, f.actor, f.owner, f.conversationId, {
      operationId: review.operationId, content: f.payload.content,
    }, null)).rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    await expect(publishConversationDraft(app, f.actor, f.owner, f.conversationId, {
      operationId: review.operationId, revision: 1,
    })).rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
    const newer = { ...f.payload, content: 'Newer draft' };
    await f.save(1, newer);
    await expect(f.prepare(1)).rejects.toMatchObject({ code: 'CONVERSATION_DRAFT_CONFLICT' });
    await expect(f.confirm(review)).resolves.toEqual({ status: 'new_review_required' });
    expect(await f.getDraft()).toEqual({ revision: 2, payload: newer });
    expect(await f.table('comments')).toEqual([]);
  });

  it.each(['permission', 'transport config', 'sender verification', 'tier', 'kill switch'])('rechecks authority after a change to %s', async (field) => {
    const f = await sendFixture();
    await f.save();
    const review = await f.prepare();
    if (field === 'permission') {
      await f.table('role_permissions').where({ role_id: f.roleId }).whereIn('permission_id',
        f.table('permissions').where({ resource: 'ticket', action: 'update' }).select('permission_id')).delete();
    } else if (field === 'transport config') {
      await f.table('tenant_email_settings').update({
        provider_configs: JSON.stringify([{ providerId: randomUUID(), providerType: 'smtp', isEnabled: true, config: {} }]),
      });
    } else if (field === 'sender verification') {
      await f.table('email_sender_addresses').where({ sender_id: f.sender.mailboxId })
        .update({ verification_status: 'unverified', verified_at: null });
    } else if (field === 'tier') {
      await f.table('tenants').update({ plan: 'essentials' });
    } else {
      vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
    }
    const code = {
      permission: 'CONVERSATION_FORBIDDEN',
      tier: 'CONVERSATION_KIND_UNAVAILABLE', 'kill switch': 'CONVERSATION_UNAVAILABLE',
      'transport config': 'EMAIL_MAILBOX_CANNOT_SEND', 'sender verification': 'EMAIL_MAILBOX_CANNOT_SEND',
    }[field];
    const refusal = await f.confirm(review).then(() => null, (error: { code: string }) => error.code);
    const rows = await f.table(operations);
    const draft = await f.draft().first();
    const comments = await f.table('comments');
    expect(refusal).toBe(code);
    expect(rows).toMatchObject([{ state: 'reviewed', comment_id: null }]);
    expect(draft).toMatchObject({ revision: 1, content: f.payload.content });
    expect(comments).toEqual([]);
    reviewEvidence(`confirmation refused (${field})`, { refusal, operations: rows, draft, comments });
  });

  it('isolates operations by tenant and author and refuses a seat technician who can read the shared conversation', async () => {
    const f = await sendFixture(true);
    await f.save();
    const { operationId, envelopeHash } = await f.prepare();
    // Give another staff user the same ticket permissions.
    const anotherId = randomUUID();
    await f.table('users').insert({
      tenant: f.tenant, user_id: anotherId, username: anotherId, email: 'other@example.test', hashed_password: 'x', user_type: 'internal',
    });
    await f.table('user_roles').insert({ tenant: f.tenant, user_id: anotherId, role_id: f.roleId });
    const foreign = await sendFixture();
    for (const actor of [foreign.actor, { ...f.actor, userId: anotherId }]) {
      await expect(confirmEmailConversationSend(app, actor, { operationId, envelopeHash }, f.storage))
        .rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' });
    }
    // Keep the original authored operation, but make its author a seat technician.
    await db.transaction(async (trx) => {
      const scoped = tenantDb(trx, f.tenant);
      await scoped.table('users').where({ user_id: f.actor.userId }).update({ seat_reader: true });
      await retainBuiltinResolverSubject(trx, f.actor, CO_MANAGED_SEAT_RESOLVER_ID);
      await scoped.table('co_managed_seat_assignments').insert({
        tenant: f.tenant, user_id: f.actor.userId, arrangement_id: f.arrangementId,
        assignment_id: randomUUID(), state: 'active',
      });
    });
    const { audience, canPost } = await getConversation(app, f.actor, f.owner, f.conversationId);
    expect({ audience, canPost }).toEqual({ audience: 'shared_it', canPost: false });
    const prepareRefusal = await f.prepare().then(() => null, (error: { code: string }) => error.code);
    const confirmRefusal = await confirmEmailConversationSend(app, f.actor, { operationId, envelopeHash }, f.storage)
      .then(() => null, (error: { code: string }) => error.code);
    const comments = await f.table('comments');
    expect(prepareRefusal).toBe('CONVERSATION_FORBIDDEN');
    expect(confirmRefusal).toBe('CONVERSATION_FORBIDDEN');
    expect(comments).toEqual([]);
    await expect(f.getDraft()).rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
    expect(await f.draft().first()).toMatchObject({ revision: 1, content: f.payload.content });
    expect(await f.table(operations).where({ operation_id: operationId }).first())
      .toMatchObject({ state: 'reviewed', comment_id: null });
    reviewEvidence('seat technician refused', { audience, canPost, prepareRefusal, confirmRefusal, comments });
  });

  it('rolls back the message, attention, file publication and draft consumption if setting pending fails', async () => {
    const f = await sendFixture();
    await f.upload();
    await f.save();
    const review = await f.prepare();
    await db.transaction(async (trx) => {
      await trx.raw("ALTER TABLE ?? ADD CONSTRAINT s22_test_rollback CHECK (state <> 'pending') NOT VALID", [operations]);
      await expect(f.confirm(review, trx)).rejects.toThrow(/s22_test_rollback/);
      const scoped = tenantDb(trx, f.tenant);
      for (const name of ['comments', 'comment_threads', 'conversation_message_publications', 'conversation_message_events']) {
        expect(await scoped.table(name)).toEqual([]);
      }
      expect(await scoped.table('conversation_drafts')).toMatchObject([{ revision: 1, content: f.payload.content }]);
      expect(await scoped.table('conversation_file_publications')).toMatchObject([{ status: 'prepared' }]);
      expect(await scoped.table(operations)).toMatchObject([{ state: 'reviewed', comment_id: null }]);
      await trx.raw('ALTER TABLE ?? DROP CONSTRAINT s22_test_rollback', [operations]);
    });
    expect(harness.publishWorkflow).not.toHaveBeenCalled();
    await expect(f.confirm(review)).resolves.toMatchObject({ status: 'confirmed' });
  });

  it('exports reviewed operations, enforces their tenant-qualified channel and cascades ticket deletion', async () => {
    const f = await sendFixture();
    const other = await sendFixture();
    await f.save();
    await other.save();
    const review = await f.prepare();
    const kept = await other.prepare();
    const row = await f.table(operations).where({ operation_id: review.operationId }).first();
    await expect(app(operations).insert({ ...row, tenant: other.tenant })).rejects.toThrow(/send_operations_channel_fk/);
    expect(tenantExportOrder()).toContain(operations);
    expect((await exportTenantData({ tenantId: f.tenant, requestedBy: 'S22' })).success).toBe(true);
    expect((await exportTenantDataActivity({ tenantId: f.tenant, requestedBy: 'S22' })).success).toBe(true);
    expect(harness.uploads).toHaveLength(2);
    const exportedRows = harness.uploads.map((exported) => JSON.parse(exported).tables[operations]);
    for (const rows of exportedRows) {
      expect(rows).toMatchObject([{ operation_id: review.operationId, tenant: f.tenant }]);
    }
    await runWithTenant(f.tenant, () => db.transaction(async (trx) => {
      await deleteTicketChildRecords(trx, f.ticketId, f.tenant, {});
      await tenantDb(trx, f.tenant).table('tickets').where({ ticket_id: f.ticketId }).delete();
    }));
    const deletedRows = await f.table(operations);
    const remainingRows = await other.table(operations);
    expect(deletedRows).toEqual([]);
    expect(remainingRows).toMatchObject([{ operation_id: kept.operationId }]);
    reviewEvidence('operation export and deletion', { exportedRows, deletedRows, remainingRows });
  });
  it('deletes a tenant with a confirmed operation through the ordered activity and preserves another tenant', async () => {
    const target = await sendFixture();
    const other = await sendFixture();
    const populate = async (f: typeof target) => {
      await f.save();
      const review = await f.prepare();
      await expect(f.confirm(review)).resolves.toMatchObject({ status: 'confirmed' });
      const row = await f.table(operations).where({ operation_id: review.operationId }).first();
      expect(row).toMatchObject({ tenant: f.tenant, state: 'pending', comment_id: expect.any(String) });
      return row;
    };
    const before = { target: await populate(target), other: await populate(other) };

    const deletion = await deleteTenantData(target.tenant, randomUUID());
    expect(deletion).toMatchObject({ success: true });
    const after = {
      targetOperations: await target.table(operations),
      targetTenants: await target.table('tenants').pluck('tenant'),
      otherOperations: await other.table(operations),
      otherTenants: await other.table('tenants').pluck('tenant'),
    };
    expect(after.targetOperations).toEqual([]);
    expect(after.targetTenants).toEqual([]);
    expect(after.otherOperations).toEqual([before.other]);
    expect(after.otherTenants).toEqual([other.tenant]);
    reviewEvidence('ordered tenant deletion', { before, deletion, after });
  }, 120_000);
});

describe('S23 committed email delivery', () => {
  // Emit only selected fields from synthetic fixtures. Mail bodies and raw tokens stay in memory.
  function capture(scenario: string, observed: object) {
    if (process.env.S23_REVIEW_EVIDENCE === '1') {
      console.info('S23_EVIDENCE ' + JSON.stringify({ scenario, observed }));
    }
  }

  const deliver = (f: Awaited<ReturnType<typeof sendFixture>>, review: EmailConversationSendReview) =>
    deliverEmailConversationSend(app, f.tenant, review.operationId, f.storage);

  async function confirmNew(f: Awaited<ReturnType<typeof sendFixture>>) {
    await f.save();
    const review = await f.prepare();
    await expect(f.confirm(review)).resolves.toMatchObject({ status: 'confirmed' });
    return review;
  }

  it.each(['disconnect', 'reject'] as const)('T022 records SMTP %s after complete DATA without retransmission', async (acknowledgement) => {
    const relay = await startSmtpCapture('127.0.0.1', acknowledgement);
    try {
      const f = await sendFixture();
      await f.transport('smtp', true, relay);
      const review = await confirmNew(f);
      const unknown = acknowledgement === 'disconnect';
      const expected = unknown ? { status: 'unknown' } : { status: 'failed', code: 'transport_rejected' };
      expect(await deliver(f, review)).toEqual(expected);
      const operation = () => f.table(operations).where({ operation_id: review.operationId }).first(
        'state', 'outcome_unknown', 'failure_code', 'resend_wire_check_at',
      );
      const routeQuery = () => f.table(routes).where({ operation_id: review.operationId })
        .select('mailbox_id', 'message_id', 'issued', 'reply_token_hash');
      const persisted = await operation();
      expect(persisted).toMatchObject({
        state: unknown ? 'sending' : 'failed', outcome_unknown: unknown,
        failure_code: unknown ? null : 'transport_rejected', resend_wire_check_at: null,
      });
      expect(relay.messages).toHaveLength(1);
      const { parsed, text } = relay.messages[0];
      const token = /\[ALGA-REPLY-TOKEN (tc1:[a-f0-9]{64})\]/.exec(text)?.[1];
      expect(token).toBeDefined();
      const keptRoutes = unknown ? [{
        mailbox_id: f.sender.mailboxId, message_id: parsed.messageId!.slice(1, -1), issued: true,
        reply_token_hash: createHash('sha256').update(token!).digest('hex'),
      }] : [];
      expect(await routeQuery()).toEqual(keptRoutes);
      for (let replay = 0; replay < 2; replay++) {
        expect(await deliver(f, review)).toEqual(expected);
        await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
      }
      expect(await operation()).toEqual(persisted);
      expect(await routeQuery()).toEqual(keptRoutes);
      expect(relay.messages).toHaveLength(1);
      capture(`SMTP DATA ${acknowledgement}`, {
        result: expected, persisted, routes: keptRoutes, receivedPayloads: relay.messages.length, recoveryPasses: 2,
      });
    } finally {
      await relay.close();
    }
  });

  it.each([
    { name: 'empty successful Resend', body: {}, wireId: null },
    { name: 'malformed Resend wire ID', body: { message_id: '<bad@@example.test>' }, wireId: null },
    { name: 'Resend wire ID without a receipt', body: { message_id: '<wire@resend.example.test>' }, wireId: '<wire@resend.example.test>' },
  ])('T022 resolves $name without a second POST or a receipt lookup', async ({ name, body, wireId }) => {
    const f = await sendFixture();
    const requests: string[] = [];
    let token: string | undefined;
    const relay = createServer(async (request, response) => {
      const endpoint = `${request.method} ${request.url}`;
      if (endpoint !== 'GET /domains') requests.push(endpoint);
      if (endpoint === 'POST /emails') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString());
        token = /\[ALGA-REPLY-TOKEN (tc1:[a-f0-9]{64})\]/.exec(payload.text)?.[1];
      }
      response.setHeader('content-type', 'application/json');
      response.end(endpoint === 'POST /emails' ? JSON.stringify(body) : '{}');
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    try {
      await f.table('tenant_email_settings').update({
        email_provider: 'resend',
        provider_configs: JSON.stringify([{
          providerId: randomUUID(), providerType: 'resend', isEnabled: true,
          config: { baseUrl: `http://127.0.0.1:${(relay.address() as AddressInfo).port}`, apiKey: 're_test_s23' },
        }]),
      });
      await f.table('email_domains').insert({ tenant: f.tenant, domain_name: 'example.test', status: 'verified' });
      const review = await confirmNew(f);
      const result = { status: wireId ? 'sent' : 'unknown' };
      expect(await deliver(f, review)).toEqual(result);
      const operation = () => f.table(operations).where({ operation_id: review.operationId }).first(
        'state', 'outcome_unknown', 'resend_email_id', 'resend_wire_check_at',
      );
      const routeQuery = () => f.table(routes).where({ operation_id: review.operationId })
        .select('mailbox_id', 'message_id', 'issued', 'reply_token_hash').orderBy('issued', 'desc');
      const persisted = await operation();
      expect(persisted).toMatchObject({
        state: wireId ? 'sent' : 'sending', outcome_unknown: !wireId, resend_email_id: null, resend_wire_check_at: null,
      });
      expect(token).toBeDefined();
      const keptRoutes = await routeQuery();
      expect(keptRoutes).toEqual([{
        mailbox_id: f.sender.mailboxId, message_id: expect.stringMatching(/^alga-tc1\./), issued: true,
        reply_token_hash: createHash('sha256').update(token!).digest('hex'),
      }, ...(wireId ? [{
        mailbox_id: f.sender.mailboxId, message_id: wireId.slice(1, -1), issued: false, reply_token_hash: null,
      }] : [])]);
      const channel = await f.table(channels).where({ conversation_id: f.conversationId })
        .first('root_message_id', 'reference_chain');
      expect(channel).toEqual({ root_message_id: wireId, reference_chain: wireId ? [wireId] : [] });
      for (let replay = 0; replay < 2; replay++) {
        expect(await deliver(f, review)).toEqual(result);
        await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
      }
      expect(await operation()).toEqual(persisted);
      expect(await routeQuery()).toEqual(keptRoutes);
      expect(requests).toEqual(['POST /emails']);
      capture(name, { result, persisted, routes: keptRoutes, channel, requests, recoveryPasses: 2 });
    } finally {
      await new Promise<void>((resolve, reject) => relay.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('T021 captures two isolated threads with exact reviewed envelopes and tenant/mailbox-bound evidence', async () => {
    const f = await sendFixture();
    const otherTenant = await fixture();
    const otherMailbox = await f.mailbox('second@example.test');
    removeMatcher = registerEmailConversationMatcherAvailability((id) => id === f.tenant);
    const second = await f.create(f.input(otherMailbox.mailboxId, 'Separate vendor matter'));
    removeMatcher();
    const refused = await f.create().then(() => null, (error: { code: string }) => error.code);
    expect(refused).toBe('EMAIL_REPLY_MATCHER_UNAVAILABLE');
    capture('ordinary email conversation creation', { refusal: refused });

    const customer = randomUUID();
    await f.table('contacts').insert({
      tenant: f.tenant, contact_name_id: customer, client_id: f.clientId, full_name: 'Customer', email: 'customer@example.test',
    });
    await f.table('tickets').where({ ticket_id: f.ticketId }).update({
      contact_name_id: customer, email_metadata: JSON.stringify({ messageId: '<native@example.test>', references: ['<native@example.test>'] }),
    });
    await f.table('email_reply_tokens').insert({
      tenant: f.tenant, ticket_id: f.ticketId, token: randomUUID(), expires_at: new Date(Date.now() + 60_000),
    });
    const root = randomUUID();
    const nativeThread = randomUUID();
    await db.transaction(async (trx) => {
      const native = tenantDb(trx, f.tenant);
      await native.table('comment_threads').insert({
        tenant: f.tenant, ticket_id: f.ticketId, thread_id: nativeThread, root_comment_id: root, is_internal: false,
      });
      await native.table('comments').insert({
        tenant: f.tenant, ticket_id: f.ticketId, thread_id: nativeThread, comment_id: root,
        note: 'Private to the customer thread', is_internal: false, is_resolution: false, created_at: new Date(),
      });
    });
    const protectedTables = ['tickets', 'email_reply_tokens', 'contacts', 'users', 'ticket_watchers', 'email_sending_logs'];
    const snapshot = () => Promise.all(protectedTables.map((table) => f.table(table).select('*')));
    const before = await snapshot();
    const seen = new Map<string, string[]>();
    for (const [index, conversationId] of [f.conversationId, second.conversationId, f.conversationId, second.conversationId].entries()) {
      const content = Buffer.from([0, 255, index]);
      const file = await uploadConversationFile(app, f.actor, {
        ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: conversationId, conversationId,
      }, { fileId: randomUUID(), fileName: 'evidence.bin', mimeType: 'application/octet-stream', content }, f.storage);
      const to = [index % 2 === 0 ? 'vendor-a@example.test' : 'vendor-b@example.test'];
      const cc = [`reviewer-${index}@example.test`];
      const body = `Reviewed message ${index}\nOnly this text.`;
      const revision = await saveConversationDraft(app, f.actor, f.owner, conversationId, {
        expectedRevision: index < 2 ? 0 : 2,
        payload: {
          content: body, parentCommentId: null, selectedFileIds: [file.fileId],
          extensionFields: { [EMAIL_RECIPIENTS_DRAFT_FIELD]: { to, cc } },
        },
      });
      const review = await prepareEmailConversationSend(app, f.actor, { conversationId, revision }, f.storage);
      await expect(f.confirm(review)).resolves.toMatchObject({ status: 'confirmed' });
      await expect(deliver(f, review)).resolves.toEqual({ status: 'sent' });
      expect(smtp.messages).toHaveLength(index + 1);
      const { parsed, text, to: recipients } = smtp.messages[index];
      expect(recipients).toEqual([...to, ...cc]);
      expect(parsed.from?.value).toEqual([{ address: review.envelope.from.email, name: review.envelope.from.name }]);
      expect(parsed.subject).toBe(review.envelope.subject);
      expect(parsed.attachments.map(({ filename, contentType, content }) => ({ filename, contentType, content })))
        .toEqual([{ filename: 'evidence.bin', contentType: 'application/octet-stream', content }]);
      const marker = /\[ALGA-REPLY-TOKEN (tc1:[a-f0-9]{64})\]/.exec(text);
      expect(Boolean(marker)).toBe(true);
      expect(text.replace(/\[ALGA-REPLY-TOKEN [^\]]+\]/, '').trimEnd()).toBe(body);
      const token = marker![1];
      const messageId = parsed.messageId!;
      expect(messageId).toMatch(/^<alga-tc1\.[a-f0-9-]+@example\.test>$/);
      const prior = seen.get(conversationId) ?? [];
      expect(parsed.inReplyTo).toBe(prior.at(-1));
      expect([parsed.references ?? []].flat()).toEqual(prior);
      seen.set(conversationId, [...prior, messageId]);

      const row = await f.table(routes).where({ mailbox_id: review.envelope.mailboxId, message_id: messageId.slice(1, -1) }).first();
      expect(row).toMatchObject({
        conversation_id: conversationId, operation_id: review.operationId, issued: true,
        reply_token_hash: createHash('sha256').update(token).digest('hex'),
      });
      const wrongMailbox = conversationId === second.conversationId ? f.sender.mailboxId : otherMailbox.mailboxId;
      expect(await f.table(routes).where({ mailbox_id: wrongMailbox, message_id: row.message_id })).toEqual([]);
      expect(await tenantDb(app, otherTenant.tenant).table(routes).where({ message_id: row.message_id })).toEqual([]);
      expect(JSON.stringify(await f.table(operations)).includes(token)).toBe(false);
      expect(JSON.stringify(await f.table(routes)).includes(token)).toBe(false);
      capture('isolated SMTP message', {
        ticketId: f.ticketId, conversationId, sender: review.envelope.from.email, subject: parsed.subject,
        reviewedRecipients: { to: review.envelope.to, cc: review.envelope.cc }, capturedRecipients: recipients,
        messageId, inReplyTo: parsed.inReplyTo ?? null, references: [parsed.references ?? []].flat(),
        attachments: parsed.attachments.map(({ filename, content }) => ({
          filename, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'),
        })),
        route: {
          mailboxId: row.mailbox_id, messageId: row.message_id, issued: row.issued, tokenHash: row.reply_token_hash,
        },
      });
      if (index === 0) {
        await expect(app(routes).insert({ ...row, tenant: otherTenant.tenant })).rejects.toMatchObject({ code: '23503' });
        await expect(app(routes).insert({ ...row, mailbox_id: wrongMailbox, message_id: 'wrong@mail.test',
          issued: false, reply_token_hash: null })).rejects.toThrow(/outbound_channel_fk/);
        await expect(app(routes).insert({ ...row, conversation_id: second.conversationId, mailbox_id: wrongMailbox,
          message_id: 'wrong@mail.test', issued: false, reply_token_hash: null })).rejects.toThrow(/outbound_operation_fk/);
      }
    }
    expect(new Set([...seen.values()].flat()).size).toBe(4);
    for (const [conversation_id, reference_chain] of seen) {
      expect(await f.table(channels).where({ conversation_id }).first()).toMatchObject({
        root_message_id: reference_chain[0], reference_chain,
      });
    }
    expect(await snapshot()).toEqual(before);
    capture('native ticket state', { unchangedTables: protectedTables, customerCopies: 0, reviewedBodyOnly: true });
    expect((await exportTenantData({ tenantId: f.tenant, requestedBy: 'S23' })).success).toBe(true);
    expect(JSON.parse(harness.uploads[0]).tables[routes]).toHaveLength(4);
    await runWithTenant(f.tenant, () => db.transaction(async (trx) => {
      await deleteTicketChildRecords(trx, f.ticketId, f.tenant, {});
      await tenantDb(trx, f.tenant).table('tickets').where({ ticket_id: f.ticketId }).delete();
    }));
    expect(await f.table(routes)).toEqual([]);
  });

  it('T022 waits for publication commit and lets one claimant send, even on confirmation and worker replay', async () => {
    const f = await sendFixture();
    await f.save();
    const review = await f.prepare();
    await app.transaction(async (trx) => {
      await f.confirm(review, trx);
      await expect(deliverEmailConversationSend(trx, f.tenant, review.operationId, f.storage)).rejects.toThrow(/connection/);
      expect(await deliver(f, review)).toEqual({ status: 'refused' });
      await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
      expect(smtp.messages).toHaveLength(0);
    });

    const send = EmailProviderManager.prototype.sendEmail;
    let enterTransport!: () => void;
    let releaseTransport!: () => void;
    const entered = new Promise<void>((resolve) => { enterTransport = resolve; });
    const release = new Promise<void>((resolve) => { releaseTransport = resolve; });
    const transport = vi.spyOn(EmailProviderManager.prototype, 'sendEmail').mockImplementation(async function (
      this: EmailProviderManager, ...params
    ) {
      enterTransport();
      await release;
      return send.apply(this, params);
    });

    const work = Promise.all([
      reconcileEmailConversationSends(app, () => f.storage, f.tenant),
      reconcileEmailConversationSends(app, () => f.storage, f.tenant),
    ]);
    try {
      await Promise.race([entered, work]);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(await f.table(operations).first()).toMatchObject({ state: 'sending', outcome_unknown: false });
      expect(await f.table(routes).first()).toMatchObject({ operation_id: review.operationId, issued: true });
      const replays = await Promise.all([deliver(f, review), deliver(f, review), f.confirm(review)]);
      expect(replays).toMatchObject([{ status: 'sending' }, { status: 'sending' }, { status: 'confirmed' }]);
    } finally {
      releaseTransport();
      await work;
    }
    expect(await deliver(f, review)).toEqual({ status: 'sent' });
    await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(smtp.messages).toHaveLength(1);
    capture('concurrent replay', {
      transportCalls: transport.mock.calls.length, receivedPayloads: smtp.messages.length,
      state: await deliver(f, review),
    });
  });

  it.each([200, 500])('reconciles a delayed Resend wire ID after an initial GET with HTTP %s', async (initialStatus) => {
    const f = await sendFixture();
    const neighbour = await fixture();
    const providerId = randomUUID();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const actual = '<first-wire@resend.example.test>';
    const posts: Array<{ headers: Record<string, string> }> = [];
    const lookups: string[] = [];
    let firstWireId: string | null = null;
    const relay = createServer(async (request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== 'Bearer re_test_s23') {
        response.writeHead(401).end('{}');
      } else if (request.method === 'POST' && request.url === '/emails') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        posts.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.end(JSON.stringify(posts.length === 1 ? { id: firstId } : {
          id: secondId, message_id: '<second-wire@resend.example.test>',
        }));
      } else if (request.method === 'GET' && request.url === `/emails/${firstId}`) {
        lookups.push(firstId);
        response.writeHead(lookups.length === 1 ? initialStatus : 200)
          .end(JSON.stringify({ message_id: firstWireId }));
      } else if (request.method === 'GET' && request.url === '/domains') {
        response.end('{}');
      } else {
        response.writeHead(404).end('{}');
      }
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
      await f.table('tenant_email_settings').update({
        email_provider: 'resend',
        provider_configs: JSON.stringify([{
          providerId, providerType: 'resend', isEnabled: true, config: { baseUrl, apiKey: 're_test_s23' },
        }]),
      });
      await f.table('email_domains').insert({ tenant: f.tenant, domain_name: 'example.test', status: 'verified' });
      const nativeState = () => Promise.all([
        f.table('email_sending_logs'), f.table('email_reply_tokens'),
        f.table('tickets').where({ ticket_id: f.ticketId }).first('email_metadata'),
      ]);
      const before = await nativeState();
      const first = await confirmNew(f);
      const operation = () => f.table(operations).where({ operation_id: first.operationId });
      const channel = () => f.table(channels).where({ conversation_id: f.conversationId }).first();
      expect(await deliver(f, first)).toEqual({ status: 'sent' });
      expect(await operation().first()).toMatchObject({
        state: 'sent', resend_provider_id: providerId, resend_email_id: firstId,
        resend_wire_check_at: expect.any(Date),
      });
      expect(await channel()).toMatchObject({ root_message_id: null, reference_chain: [] });
      expect(posts[0].headers['Message-ID']).toMatch(/^<alga-tc1\./);

      await f.save(2, { ...f.payload, content: 'Follow-up' });
      const followup = await f.prepare(3);
      await f.confirm(followup);
      expect(await deliver(f, followup)).toEqual({ status: 'pending' });

      const sweep = (tenant: string = f.tenant) => reconcileEmailConversationSends(app, () => f.storage, tenant);
      const makeDue = () => operation().update({ resend_wire_check_at: new Date(0) });
      await makeDue();
      await sweep(neighbour.tenant);
      expect(lookups).toEqual([firstId]);
      await sweep();
      expect(lookups).toEqual([firstId, firstId]);
      expect(await channel()).toMatchObject({ root_message_id: null, reference_chain: [] });
      expect(await deliver(f, first)).toEqual({ status: 'sent' });
      expect(posts).toHaveLength(1);

      firstWireId = actual;
      await makeDue();
      await Promise.all([sweep(), sweep()]);
      await sweep();
      expect(lookups).toEqual([firstId, firstId, firstId]);
      expect(posts).toHaveLength(2);
      expect(posts[1].headers).toMatchObject({ 'In-Reply-To': actual, References: actual });
      expect(await channel()).toMatchObject({
        root_message_id: actual, reference_chain: [actual, '<second-wire@resend.example.test>'],
      });
      expect(await operation().first()).toMatchObject({ resend_email_id: firstId, resend_wire_check_at: null });
      expect(await f.table(routes).where({ operation_id: first.operationId }).orderBy('issued', 'desc'))
        .toMatchObject([{ issued: true }, {
          issued: false, mailbox_id: f.sender.mailboxId, message_id: actual.slice(1, -1),
        }]);
      expect(await nativeState()).toEqual(before);
      capture('delayed Resend wire ID', {
        initialLookupStatus: initialStatus, acceptedReceipt: firstId,
        recoveryGets: lookups.slice(1), postCountBeforeWireId: 1, postCountAfterFollowUp: posts.length,
        followUpHeaders: posts[1].headers, channel: await channel(),
        outstandingLookupCleared: true,
      });
    } finally {
      await new Promise<void>((resolve, reject) => relay.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('T022 keeps an accepted but unfinalized claim and routing evidence, then marks it unknown without resending', async () => {
    const f = await sendFixture();
    const review = await confirmNew(f);
    const operation = () => f.table(operations).where({ operation_id: review.operationId });
    await db.raw("ALTER TABLE ?? ADD CONSTRAINT s23_test_crash CHECK (state <> 'sent') NOT VALID", [operations]);
    try {
      await expect(deliver(f, review)).rejects.toThrow(/s23_test_crash/);
    } finally {
      await db.raw('ALTER TABLE ?? DROP CONSTRAINT s23_test_crash', [operations]);
    }
    expect(smtp.messages).toHaveLength(1);
    expect(await operation().first()).toMatchObject({ state: 'sending', outcome_unknown: false });
    expect(await f.table(routes)).toMatchObject([{ operation_id: review.operationId }]);
    expect(await f.table(channels).first()).toMatchObject({ root_message_id: null, reference_chain: [] });
    await operation().update({ updated_at: new Date(0) });
    await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
    expect(await operation().first()).toMatchObject({ state: 'sending', outcome_unknown: true });
    expect(await deliver(f, review)).toEqual({ status: 'unknown' });
    await expect(f.confirm(review)).resolves.toMatchObject({ status: 'confirmed' });
    expect(smtp.messages).toHaveLength(1);
  });

  it.each([
    ['definite rejection', 'transport_rejected'],
    ['ambiguous transport', 'unknown'],
    ['rate limit', 'rate_limited'],
    ['no enabled tenant transport', 'mailbox_changed'],
    ['unreachable tenant transport', 'transport_unavailable'],
    ['changed published bytes', 'published_files_unavailable'],
  ])('T022 records %s without queuing, fallback or a second attempt', async (scenario, code) => {
    const f = await sendFixture();
    const file = await f.upload();
    const review = await confirmNew(f);
    const queue = vi.spyOn(DelayedEmailQueue, 'getInstance');
    const fallback = vi.spyOn(SystemEmailProviderFactory, 'createProvider');
    const send = vi.spyOn(EmailProviderManager.prototype, 'sendEmail');
    if (scenario === 'definite rejection' || scenario === 'ambiguous transport') {
      send.mockResolvedValue({ success: false, providerId: 'capture', providerType: 'smtp', sentAt: new Date(),
        metadata: { definitelyNotSent: scenario === 'definite rejection' } });
    }
    if (scenario === 'rate limit') vi.spyOn(TenantEmailService, 'checkEmailRateLimit').mockResolvedValue({ allowed: false });
    if (scenario === 'no enabled tenant transport') await f.transport('smtp', false);
    if (scenario === 'unreachable tenant transport') {
      vi.spyOn(EmailProviderManager.prototype, 'initialize').mockRejectedValue(new Error('Transport failed to connect'));
    }
    if (scenario === 'changed published bytes') {
      f.objects.set(conversationFilePath(f.tenant, publicationCopyId(f.tenant, file.fileId, review.operationId)), Buffer.from('changed'));
    }
    const expected = code === 'unknown' ? { status: 'unknown' } : { status: 'failed', code };
    expect(await deliver(f, review)).toEqual(expected);
    expect(await deliver(f, review)).toEqual(expected);
    expect(await f.table(operations).first()).toMatchObject(code === 'unknown'
      ? { state: 'sending', outcome_unknown: true }
      : { state: 'failed', outcome_unknown: false, failure_code: code });
    expect(send).toHaveBeenCalledTimes(['transport_rejected', 'unknown'].includes(code) ? 1 : 0);
    expect(queue).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(smtp.messages).toHaveLength(0);
  });

  it('refuses unconfirmed and superseded operations and honors the kill switch on pending sends', async () => {
    const f = await sendFixture();
    await f.save();
    const review = await f.prepare();
    expect(await deliver(f, review)).toEqual({ status: 'refused' });
    await f.save(1, { ...f.payload, content: 'Changed after review' });
    expect(await f.confirm(review)).toEqual({ status: 'new_review_required' });
    expect(await deliver(f, review)).toEqual({ status: 'refused' });
    const pending = await f.prepare(2);
    await f.confirm(pending);
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
    invalidateCapability('ticket-conversations');
    expect(await deliver(f, pending)).toEqual({ status: 'unavailable' });
    expect(smtp.messages).toHaveLength(0);
  });
});

describe('S25 inbound email conversations', () => {
  const receipts = 'email_conversation_inbound_receipts';
  const enabled = { outcome: 'conversation_accepted' };
  const invalid = { outcome: 'quarantined', reason: 'conversation_reply_evidence_invalid' };

  async function world(audience: 'organization_private' | 'shared_it' = 'organization_private') {
    // This is the same Enterprise boot entry called by Next instrumentation.
    removeMatcher = registerEmailConversationInboundRuntime();
    const f = await fixture();
    const table = (name: string) => tenantDb(db, f.tenant).table(name);
    const provider = await table('email_providers').where({ id: f.sender.providerId }).first('mailbox');
    await table('imap_email_provider_config').where({ email_provider_id: f.sender.providerId })
      .update({ trusted_authserv_ids: JSON.stringify(['inbound.example.test']) });
    if (audience === 'shared_it') {
      await table('co_managed_seat_arrangements').insert({
        tenant: f.tenant, client_id: f.clientId, arrangement_id: randomUUID(),
        allocation_id: randomUUID(), state: 'active',
      });
    }
    const first = await f.create({ ...f.input(), audience });
    const second = await f.create(f.input(f.sender.mailboxId, 'Second vendor'));
    const issue = async (conversationId: string) => {
      const operationId = randomUUID();
      const issued = `alga-tc1.${randomUUID()}@example.test`;
      const alias = `${randomUUID()}@relay.example.test`;
      const token = `tc1:${randomBytes(32).toString('hex')}`;
      const now = new Date();
      await table(operations).insert({
        tenant: f.tenant, operation_id: operationId, conversation_id: conversationId, author_id: f.actor.userId,
        draft_revision: 1, reviewed_envelope: '{}', envelope_hash: 'a'.repeat(64), state: 'reviewed',
        created_at: now, updated_at: now,
      });
      const base = {
        tenant: f.tenant, operation_id: operationId, conversation_id: conversationId, mailbox_id: f.sender.mailboxId,
        receiving_provider_id: f.sender.providerId, created_at: now,
      };
      await table(routes).insert([
        { ...base, issued: true, message_id: issued, reply_token_hash: createHash('sha256').update(token).digest('hex'),
          token_expires_at: new Date(now.getTime() + 86_400_000) },
        { ...base, issued: false, message_id: alias, reply_token_hash: null, token_expires_at: null },
      ]);
      await table('email_providers').where({ id: f.sender.providerId }).update({ conversation_routes_issued_at: now });
      return { conversationId, operationId, issued, alias, token };
    };
    return { ...f, table, issue, address: provider.mailbox as string, a: await issue(first.conversationId), b: await issue(second.conversationId) };
  }

  type Receiver = Pick<Awaited<ReturnType<typeof fixture>>, 'tenant' | 'sender'> & { address: string };
  type Draft = {
    id?: string; text?: string; html?: string; token?: string; references?: string[]; inReplyTo?: string;
    from?: string; authenticated?: boolean; provider?: 'imap' | 'google'; headers?: string[];
  };

  const htmlReply = (token: string) => [
    `<div dir="ltr"><p>Parts &amp; labour<br>arrive Tuesday. <span>[ALGA-REPLY-TOKEN ${token}]</span></p>`,
    `<p>Use <span>[ALGA-REPLY-TOKEN ${token}]</span> <strong>part</strong>wise &#60;A&#62; &copy;.</p>`,
    `<p>The <span>ALGA-REPLY-TOKEN:${token}</span> packing slip<br>is <span>ALGA-REPLY-TOKEN: ${token}</span> attached.</p>`,
    `<div style="display:none" data-alga-reply-token="${token}">Private routing metadata</div>`,
    `<!-- alga:reply-token: ${token} --></div>`,
    '<div class="gmail_quote"><div class="gmail_attr">On Mon, Dec 28, 2026 at 1:00 PM Vendor &lt;vendor@example.test&gt; wrote:</div>',
    '<blockquote class="gmail_quote">The original vendor email</blockquote></div>',
  ].join('');

  async function expectHtmlPublication(f: Pick<Awaited<ReturnType<typeof world>>, 'table'>,
    messageId: string, conversationId: string, ticketId: string) {
    const receipt = await f.table(receipts).where({ message_id: messageId }).first();
    expect(receipt).toMatchObject({ conversation_id: conversationId, publication_id: expect.any(String) });
    const publication = await f.table('conversation_message_publications').where({ operation_id: receipt.publication_id }).first();
    const comment = await f.table('comments').where({ comment_id: publication.comment_id }).first();
    expect(comment).toMatchObject({ ticket_id: ticketId, is_internal: true });
    const actual = JSON.parse(comment.note).map((block: { content: { text: string }[] }) => block.content.map(({ text }) => text).join(''));
    expect(actual).toEqual(['Parts & labour', 'arrive Tuesday.', '', 'Use partwise <A> ©.', '', 'The packing slip', 'is attached.']);
    expect(await f.table('comment_threads').where({ thread_id: comment.thread_id }).first('conversation_id'))
      .toEqual({ conversation_id: conversationId });
    expect(await f.table('conversation_message_events').where({ comment_id: comment.comment_id }).select('origin'))
      .toEqual([{ origin: 'external_reply' }]);
  }

  async function message(f: Receiver, draft: Draft = {}) {
    const id = draft.id ?? `${randomUUID()}@vendor.example.test`;
    const from = draft.from ?? 'colleague@vendor.example.test';
    const fromDomain = from.split('@')[1];
    const authserv = draft.provider === 'google' ? 'mx.google.com' : 'inbound.example.test';
    const rawMime = Buffer.from([
      `From: <${from}>`,
      `To: <${f.address}>`,
      'Subject: Re: [Ticket #1234]',
      ...(draft.headers ?? []),
      `Message-ID: <${id}>`,
      ...(draft.authenticated === false ? [] : [
        `Authentication-Results: ${authserv}; dkim=pass header.d=${fromDomain}; dmarc=pass header.from=${fromDomain}`,
      ]),
      ...(draft.references?.length ? [`References: ${draft.references.map((ref) => `<${ref}>`).join(' ')}`] : []),
      ...(draft.inReplyTo ? [`In-Reply-To: <${draft.inReplyTo}>`] : []),
      `Content-Type: ${draft.html === undefined ? 'text/plain' : 'text/html'}; charset=utf-8`,
      '', draft.html ?? draft.text ?? 'A new colleague replied.',
      ...(draft.token ? ['', `[ALGA-REPLY-TOKEN ${draft.token}]`] : []), '',
    ].join('\r\n'));
    const { emailData } = await parseStagedMimeIntoEmailDetails({
      tenant: f.tenant, providerId: f.sender.providerId, providerType: draft.provider ?? 'imap', rawMime,
      imapTrustedAuthservIds: ['inbound.example.test'],
    });
    return { id, rawMime, input: { tenantId: f.tenant, providerId: f.sender.providerId, emailData } };
  }

  async function stage(f: Receiver, msg: Awaited<ReturnType<typeof message>>) {
    const provider = msg.input.emailData.provider;
    const key = randomUUID();
    harness.sources.set(key, msg.rawMime);
    const ingress = await upsertIngress(db, {
      tenant: f.tenant, provider_id: f.sender.providerId, provider_type: provider,
      ingress_key: key, provider_pointer: { messageId: msg.id },
    });
    return upsertInbox(db, {
      tenant: f.tenant, provider_id: f.sender.providerId, provider_type: provider,
      ingress_id: ingress.ingress_id, normalized_message_id: `rfc822:${msg.id}`, provider_message_id: null, rfc_message_id: msg.id,
      source_object_key: key, source_sha256: msg.input.emailData.sourceSha256!, source_size_bytes: msg.rawMime.length,
      source_staged_at: new Date(), envelope: {},
    });
  }

  const dispatch = (f: Receiver, inboxId: string) => processInboundInbox({
    tenantId: f.tenant, inboxId, owner: randomUUID(), leaseTtlMs: 20_000, mode: 'enforce',
  });

  it('publishes an HTML-only Gmail reply once across legacy and durable delivery using the RFC identity', async () => {
    const { GmailAdapter } = await import('@alga-psa/shared/services/email/providers/GmailAdapter');
    const f = await world();
    await f.table('email_providers').where({ id: f.sender.providerId }).update({ provider_type: 'google' });
    const adapter = new GmailAdapter({
      id: f.sender.providerId, tenant: f.tenant, name: 'Gmail', provider_type: 'google',
      mailbox: f.address, active: true, provider_config: {},
    } as ConstructorParameters<typeof GmailAdapter>[0]);
    const apiId = '18fb753acc29a4b1';
    const nextApiId = '18fb753acc29a4b2';
    const wireId = 'Vendor.First@Vendor.Example.Test';
    const nextWireId = 'Vendor.Second@Vendor.Example.Test';
    const first = await message(f, { id: wireId, html: htmlReply(f.a.token), references: [f.a.alias], provider: 'google' });
    const response = (id: string, headerId: string, reference: string, html?: string) => ({ data: {
      id, threadId: '18fb753acc29a4b0', labelIds: ['INBOX'],
      payload: {
        headers: [
          { name: 'From', value: 'Colleague <colleague@vendor.example.test>' },
          { name: 'To', value: f.address },
          { name: 'mEsSaGe-Id', value: `<${headerId}>` },
          { name: 'References', value: `<${reference}>` },
          { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=vendor.example.test' },
        ],
        mimeType: html ? 'text/html' : 'text/plain',
        body: { data: Buffer.from(html ?? 'A Gmail reply').toString('base64url') },
      },
    } });
    Object.assign(adapter, { gmail: { users: { messages: {
      get: async ({ id }: { id: string }) => id === apiId
        ? response(apiId, wireId, f.a.alias, htmlReply(f.a.token)) : response(nextApiId, nextWireId, wireId),
    } } } });

    const processGmail = async (id: string, raw: Buffer) => {
      const emailData = await adapter.getMessageDetails(id);
      expect(emailData.id).toBe(id);
      expect(emailData.sourceSha256).toBeUndefined();
      if (id === apiId) expect(emailData.body.textDerivedFromHtml).toBe(true);
      const loadSourceMime = vi.fn(async () => raw);
      expect(await processInboundEmailInApp({ tenantId: f.tenant, providerId: f.sender.providerId, emailData },
        { loadSourceMime })).toEqual(enabled);
      expect(loadSourceMime).toHaveBeenCalledOnce();
    };
    await processGmail(apiId, first.rawMime);
    await processGmail(apiId, first.rawMime);
    await expectHtmlPublication(f, 'Vendor.First@vendor.example.test', f.a.conversationId, f.ticketId);
    const row = await stage(f, { ...first, id: 'Vendor.First@vendor.example.test' });
    expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', ...enabled });
    await expectHtmlPublication(f, 'Vendor.First@vendor.example.test', f.a.conversationId, f.ticketId);
    expect(await f.table(receipts)).toHaveLength(1);
    expect(await f.table('comments')).toHaveLength(1);
    expect(await f.table('conversation_message_events')).toHaveLength(1);
    expect(await f.table('conversation_message_publications')).toHaveLength(1);
    expect(await f.table(correspondents).where({ conversation_id: f.a.conversationId })).toHaveLength(1);
    expect(harness.publishWorkflow).toHaveBeenCalledOnce();
    await processGmail(nextApiId, Buffer.from('second Gmail source'));
    expect(await f.table(receipts).orderBy('message_id').select('message_id', 'conversation_id')).toEqual([
      { message_id: 'Vendor.First@vendor.example.test', conversation_id: f.a.conversationId },
      { message_id: 'Vendor.Second@vendor.example.test', conversation_id: f.a.conversationId },
    ]);
    expect(await f.table('comments')).toHaveLength(2);
  });

  describe.each(['legacy', 'durable'] as const)('%s admission after an outbound send', (path) => {
    it.each(['unregistered', 'downgraded', 'killed', 'eligible'] as const)(
      'routes customer and vendor mail before and after acceptance under the %s gate',
      async (gate) => {
        const f = { ...await sendFixture(), address: 'support@example.test' };
        await f.save();
        const review = await f.prepare();
        await f.confirm(review);
        expect(await deliverEmailConversationSend(app, f.tenant, review.operationId, f.storage)).toMatchObject({ status: 'sent' });
        const mailbox = f.table('email_providers').where({ id: f.sender.providerId });
        expect(await mailbox.clone().first()).toMatchObject({
          conversation_routes_issued_at: expect.any(Date), conversation_reply_accepted_at: null,
        });
        await f.table('imap_email_provider_config').where({ email_provider_id: f.sender.providerId })
          .update({ trusted_authserv_ids: JSON.stringify(['inbound.example.test']) });
        const issued = await f.table(routes).where({ operation_id: review.operationId, issued: true }).first();
        const alias = `${randomUUID()}@relay.example.test`;
        await f.table(routes).insert({ ...issued, message_id: alias, issued: false, reply_token_hash: null, token_expires_at: null });

        const customer = 'customer@example.test';
        const contact = randomUUID();
        const nativeId = 'customer-original@example.test';
        const boardId = randomUUID();
        const statusId = randomUUID();
        const priorityId = randomUUID();
        await f.table('boards').insert({ tenant: f.tenant, board_id: boardId, board_name: 'Customer support' });
        await f.table('statuses').insert({
          tenant: f.tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket',
          is_closed: false, is_default: true, order_number: 10, created_by: f.actor.userId,
        });
        await f.table('priorities').insert({
          tenant: f.tenant, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket',
          order_number: 10, created_by: f.actor.userId,
        });
        await f.table('contacts').insert({
          tenant: f.tenant, contact_name_id: contact, client_id: f.clientId, full_name: 'Customer', email: customer,
        });
        await f.table('tickets').where({ ticket_id: f.ticketId }).update({
          board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: f.actor.userId,
          contact_name_id: contact, email_metadata: JSON.stringify({ messageId: `<${nativeId}>`, references: [`<${nativeId}>`] }),
        });

        const setGate = async (state: typeof gate) => {
          removeMatcher?.();
          removeMatcher = state === 'unregistered' ? undefined : registerEmailConversationInboundRuntime();
          await db('tenants').where({ tenant: f.tenant }).update({ plan: state === 'downgraded' ? 'essentials' : 'pro' });
          vi.stubEnv('FORCE_CAPABILITIES', state === 'killed' ? 'ticket-conversations:off' : '');
          invalidateCapability('ticket-conversations');
        };
        const receive = async (draft: Draft) => {
          const msg = await message(f, draft);
          if (path === 'legacy') return processInboundEmailInApp(msg.input);
          return dispatch(f, (await stage(f, msg)).inbox_id);
        };
        const assertCustomer = async () => {
          const text = `Customer reply ${randomUUID()}`;
          expect(await receive({ from: customer, references: [nativeId], inReplyTo: nativeId, text }))
            .toMatchObject({ outcome: 'replied' });
          const comment = await f.table('comments').whereLike('note', `%${text}%`).first();
          expect(comment).toMatchObject({ ticket_id: f.ticketId, is_internal: false });
          expect(await f.table('comment_threads').where({ thread_id: comment.thread_id }).first('conversation_id'))
            .toEqual({ conversation_id: null });
          expect(await f.table('tickets')).toHaveLength(1);
        };
        const assertVendor = async (draft: Draft, shouldAccept: boolean) => {
          const id = draft.id ?? `${randomUUID()}@vendor.example.test`;
          const commentsBefore = await f.table('comments').select('comment_id');
          const heldBefore = await f.table('inbound_email_quarantine').select('id');
          const result = await receive({ ...draft, id });
          if (shouldAccept) {
            expect(result).toMatchObject(enabled);
            const receipt = await f.table(receipts).where({ message_id: id }).first();
            expect(receipt).toMatchObject({ conversation_id: f.conversationId });
            const publication = await f.table('conversation_message_publications').where({ operation_id: receipt.publication_id }).first();
            expect(await f.table('comment_threads').where({ thread_id: publication.thread_id }).first('conversation_id'))
              .toEqual({ conversation_id: f.conversationId });
          } else {
            expect(result).toMatchObject({ outcome: 'quarantined', reason: 'conversation_reply_unserved' });
            expect(await f.table('comments').select('comment_id')).toEqual(commentsBefore);
            expect(await f.table('inbound_email_quarantine').select('id')).toHaveLength(heldBefore.length + 1);
            expect(await f.table(receipts).where({ message_id: id }).first()).toBeUndefined();
          }
          expect(await f.table('tickets')).toHaveLength(1);
          return id;
        };

        await setGate(gate);
        await assertCustomer();
        let parent = await assertVendor({ inReplyTo: alias }, gate === 'eligible');
        if (gate !== 'eligible') {
          expect(await mailbox.clone().first('conversation_reply_accepted_at')).toEqual({ conversation_reply_accepted_at: null });
          await setGate('eligible');
          parent = await assertVendor({ references: [issued.message_id] }, true);
          await setGate(gate);
        }
        expect(await mailbox.first('conversation_reply_accepted_at')).toEqual({ conversation_reply_accepted_at: expect.any(Date) });
        await assertCustomer();
        await assertVendor({ references: [parent] }, gate === 'eligible');
        if (gate !== 'eligible' && path === 'legacy') {
          const replay = await receive({ id: parent, text: 'Changed replay without routing headers' });
          expect(replay).toMatchObject({
            outcome: 'quarantined',
            reason: 'conversation_reply_unserved',
          });
        }
        expect(await receive({ from: customer, text: 'Unrelated mail without References or In-Reply-To' }))
          .toMatchObject({ outcome: 'skipped', reason: 'missing_defaults' });
      },
    );
  });

  it('T023 accepts token, issued ID, alias, and accepted vendor references in their own conversations', async () => {
    const f = await world();
    const ticketBefore = await f.table('tickets').first();
    await f.table('conversations').where({ conversation_id: f.a.conversationId }).update({ status: 'done' });
    registerFeatureFlagChecker(async () => false);
    invalidateCapability('ticket-conversations');
    const first = await message(f, { token: f.a.token });

    expect(await Promise.all([
      processInboundEmailInApp(first.input), processInboundEmailInApp(first.input),
    ])).toEqual([enabled, enabled]);
    expect(await processInboundEmailInApp(first.input)).toEqual(enabled);

    for (const [ref, destination] of [[first.id, f.a], [f.b.issued, f.b], [f.b.alias, f.b]] as const) {
      const reply = await message(f, { references: [ref] });
      expect(await processInboundEmailInApp(reply.input)).toEqual(enabled);
      expect(await f.table(receipts).where({ message_id: reply.id }).first()).toMatchObject({
        conversation_id: destination.conversationId, sender_address: 'colleague@vendor.example.test',
      });
    }
    const row = await f.table(receipts).where({ message_id: first.id }).first();
    const pub = await f.table('conversation_message_publications').where({ operation_id: row.publication_id }).first();
    expect(await f.table('comments').where({ comment_id: pub.comment_id }).first()).toMatchObject({
      author_type: 'unknown', user_id: null, is_internal: true, publish_state: 'published',
    });
    expect(await f.table('comment_threads').where({ thread_id: pub.thread_id }).first()).toMatchObject({
      conversation_id: f.a.conversationId, collaboration_audience: 'organization_private', is_internal: true,
    });
    expect(await f.table('conversation_message_events').where({ comment_id: pub.comment_id }).select('origin', 'author_id'))
      .toEqual([{ origin: 'external_reply', author_id: null }]);
    expect(await f.table('conversations').where({ conversation_id: f.a.conversationId }).first('status')).toEqual({ status: 'open' });
    expect(await f.table('email_providers').where({ id: f.sender.providerId }).first('conversation_reply_accepted_at'))
      .toMatchObject({ conversation_reply_accepted_at: expect.any(Date) });
    expect(await f.table(receipts)).toHaveLength(4);
    expect(await f.table('comments')).toHaveLength(4);
    expect(await f.table('tickets').first()).toEqual(ticketBefore);
    expect(await f.table('contacts')).toHaveLength(0);
    expect(await f.table('users')).toHaveLength(1);
    expect(await f.table('ticket_watchers')).toHaveLength(0);

    const changed = await message(f, { id: first.id, token: f.b.token, text: 'Different content' });
    expect(await processInboundEmailInApp(changed.input)).toMatchObject({
      outcome: 'quarantined', reason: 'conversation_reply_identity_conflict',
    });
    expect(await f.table(receipts).where({ message_id: first.id }).first()).toEqual(row);
    expect(await f.table('comments')).toHaveLength(4);
    expect(harness.publishWorkflow.mock.calls.map(([event]) => event)).toEqual(
      Array.from({ length: 4 }, () => expect.objectContaining({
        eventType: 'TICKET_CONVERSATION_MESSAGE_ADDED', payload: expect.objectContaining({ direction: 'inbound' }),
      })),
    );
    const ordinary = await message(f, { references: ['unrelated@example.test'] });
    expect(await admitTicketConversationInbound({
      ...ordinary.input, mailbox: { address: f.address, conversationReplyAcceptedAt: new Date() }, options: {},
    })).toEqual({ outcome: 'not_ours' });
  });

  it('T024 quarantines forged, conflicting, unknown, expired, unauthenticated and wrong-mailbox evidence', async () => {
    const f = await world();
    for (const draft of [
      { token: `tc1:${'0'.repeat(64)}` },
      { token: f.a.token, references: [f.b.issued] },
      { token: f.a.token, text: `[ALGA-REPLY-TOKEN ${f.b.token}]` },
      { token: f.a.token, references: ['alga-tc1.unknown@example.test'] },
      { references: [f.a.alias, f.b.issued] },
    ]) {
      expect(await processInboundEmailInApp((await message(f, draft)).input)).toMatchObject(invalid);
    }
    const wrong = await f.mailbox('different@example.test');
    const cross = await message(f, { references: [f.a.issued] });
    expect(await processInboundEmailInApp({ ...cross.input, providerId: wrong.providerId })).toMatchObject(invalid);
    const foreign = await fixture();
    await foreign.create();
    expect(await processInboundEmailInApp({
      ...cross.input, tenantId: foreign.tenant, providerId: foreign.sender.providerId,
    })).toMatchObject(invalid);
    expect(await processInboundEmailInApp((await message(f, { token: f.a.token, authenticated: false })).input)).toMatchObject({
      outcome: 'quarantined', reason: 'conversation_reply_sender_unauthenticated',
    });
    await f.table(routes).where({ operation_id: f.a.operationId, issued: true }).update({ token_expires_at: new Date(0) });
    expect(await processInboundEmailInApp((await message(f, { token: f.a.token, references: [f.a.issued] })).input))
      .toMatchObject(invalid);
    const held = { outcome: 'quarantined', reason: 'conversation_reply_unserved' };
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
    expect(await processInboundEmailInApp((await message(f, { references: [f.b.alias] })).input)).toMatchObject(held);
    vi.unstubAllEnvs();
    invalidateCapability('ticket-conversations');
    await db('tenants').where({ tenant: f.tenant }).update({ plan: 'essentials' });
    expect(await processInboundEmailInApp((await message(f, { references: [f.b.issued] })).input)).toMatchObject(held);
    expect(await f.table(receipts)).toHaveLength(0);
    expect(await f.table('comments')).toHaveLength(0);
    expect(await f.table('tickets')).toHaveLength(1);
  });

  it('T023/T024 commits durable acceptance and quarantine, and rolls back and retries a failed publication', async () => {
    const f = await world();
    await f.table('email_providers').where({ id: f.sender.providerId }).update({ provider_type: 'google' });
    const msg = await message(f, { html: htmlReply(f.a.token), references: [f.a.issued], provider: 'google' });
    const row = await stage(f, msg);
    const inbox = () => f.table('inbound_email_inbox').where({ inbox_id: row.inbox_id });

    // A failure after the writer has run must roll back comments, attention, receipts and stamp.
    await db.raw(`ALTER TABLE email_conversation_inbound_receipts ADD CONSTRAINT s25_test_fail
      CHECK (tenant <> '${f.tenant}' OR publication_id IS NULL)`);
    try {
      expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'retry' });
      expect(await f.table(receipts)).toHaveLength(0);
      expect(await f.table('comments')).toHaveLength(0);
      expect(await f.table('conversation_message_events')).toHaveLength(0);
      expect(await f.table('conversation_message_publications')).toHaveLength(0);
      expect(await f.table('email_providers').where({ id: f.sender.providerId }).first('conversation_reply_accepted_at'))
        .toEqual({ conversation_reply_accepted_at: null });
    } finally {
      await db.raw('ALTER TABLE email_conversation_inbound_receipts DROP CONSTRAINT s25_test_fail');
    }
    await inbox().update({ next_attempt_at: new Date(0) });
    const success = { disposition: 'ack', outcome: 'conversation_accepted' };
    expect(await dispatch(f, row.inbox_id)).toMatchObject(success);
    expect(await dispatch(f, row.inbox_id)).toMatchObject(success);
    expect(await f.table(receipts)).toHaveLength(1);
    expect(await f.table('conversation_message_events')).toHaveLength(1);

    await expectHtmlPublication(f, msg.id, f.a.conversationId, f.ticketId);
    expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
    expect(await f.table('conversation_message_publications')).toHaveLength(1);
    expect(await f.table(correspondents).where({ conversation_id: f.a.conversationId })).toHaveLength(1);
    await reconcileConversationMessageEvents(db, f.tenant);
    await reconcileConversationMessageEvents(db, f.tenant);
    expect(harness.publishWorkflow).toHaveBeenCalledOnce();

    const uncertain = await stage(f, await message(f, { token: f.a.token, references: [f.b.issued], provider: 'google' }));
    const held = { disposition: 'ack', ...invalid };
    expect(await dispatch(f, uncertain.inbox_id)).toEqual(held);
    expect(await dispatch(f, uncertain.inbox_id)).toEqual(held);
    expect(await f.table('inbound_email_inbox').where({ inbox_id: uncertain.inbox_id }).first()).toMatchObject({
      status: 'skipped', outcome_reason: invalid.reason, attempt_count: 1, last_error: null,
    });
    expect(await f.table('inbound_email_quarantine')).toHaveLength(1);
    expect(await f.table('comments')).toHaveLength(1);
    expect(await f.table('tickets')).toHaveLength(1);
  });

  async function makeSeatTechnician(f: Awaited<ReturnType<typeof sendFixture>>) {
    await db.transaction(async (trx) => {
      const scoped = tenantDb(trx, f.tenant);
      await scoped.table('users').where({ user_id: f.actor.userId }).update({ seat_reader: true });
      await retainBuiltinResolverSubject(trx, f.actor, CO_MANAGED_SEAT_RESOLVER_ID);
      await scoped.table('co_managed_seat_assignments').insert({
        tenant: f.tenant, user_id: f.actor.userId, arrangement_id: f.arrangementId,
        assignment_id: randomUUID(), state: 'active',
      });
    });
  }

  async function confirmed(f: Awaited<ReturnType<typeof sendFixture>>) {
    const review = await f.prepare((await f.getDraft()).revision);
    const result = await f.confirm(review);
    if (!('commentId' in result)) throw new Error('Expected the review to be accepted');
    return { ...review, commentId: result.commentId };
  }

  const deliverSend = (f: { tenant: string; storage: ConversationFileStorage }, operationId: string) =>
    deliverEmailConversationSend(app, f.tenant, operationId, f.storage);
  const states = (f: Awaited<ReturnType<typeof sendFixture>>) =>
    readEmailConversationSendStates(app, f.actor, f.owner.ownerId, f.conversationId);

  it('S27 offers creation only to a staff member who can create, with mailboxes that can receive replies', async () => {
    const f = await sendFixture(true);
    const read = () => readEmailConversationCreation(app, f.actor, f.owner.ownerId);
    const address = 'support@example.test';

    // No reply matcher, no offer.
    expect(await read()).toBeNull();
    removeMatcher = registerEmailConversationMatcherAvailability((id) => id === f.tenant);
    expect(await read()).toEqual({ mailboxes: [{ mailboxId: f.sender.mailboxId, address, displayName: null }] });

    await f.table('email_providers').where({ id: f.sender.providerId }).update({ status: 'disconnected' });
    expect(await read()).toEqual({ mailboxes: [] });
    await f.table('email_providers').where({ id: f.sender.providerId }).update({ status: 'connected' });

    registerFeatureFlagChecker(async () => false);
    invalidateCapability('ticket-conversations');
    expect(await read()).toBeNull();
    registerFeatureFlagChecker(async (flag) => flag === 'ticket-conversations');
    invalidateCapability('ticket-conversations');

    await db('tenants').where({ tenant: f.tenant }).update({ plan: 'essentials' });
    expect(await read()).toBeNull();
    await db('tenants').where({ tenant: f.tenant }).update({ plan: 'pro' });

    await makeSeatTechnician(f);
    expect(await read()).toBeNull();
    await expect(f.create({ ...f.input(), audience: 'shared_it' })).rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
    expect(await f.table(channels)).toHaveLength(1);
  });

  it('S27 keeps a seat technician read-only: no composer, draft, retry or status change', async () => {
    const f = await sendFixture(true);
    await f.save();
    const relay = await startSmtpCapture('127.0.0.1', 'reject');
    try {
      await f.transport('smtp', true, relay);
      const sent = await confirmed(f);
      expect(await deliverSend(f, sent.operationId)).toMatchObject({ status: 'failed' });
      await makeSeatTechnician(f);

      expect(await getConversation(app, f.actor, f.owner, f.conversationId)).toMatchObject({ canPost: false });
      expect(await states(f)).toEqual([expect.objectContaining({
        commentId: sent.commentId, status: 'failed', canRetry: false, canClose: false,
      })]);
      expect((await states(f))[0]).not.toHaveProperty('envelope');
      for (const refused of [
        () => readEmailConversationComposer(app, f.actor, f.conversationId),
        () => f.getDraft(),
        () => f.save(2),
        () => retryEmailConversationSend(app, f.actor, { operationId: sent.operationId }),
        () => closeEmailConversationSend(app, f.actor, { operationId: sent.operationId }),
        () => setConversationStatus(app, f.actor, f.owner, f.conversationId, 'done'),
      ]) await expect(refused()).rejects.toMatchObject({ code: 'CONVERSATION_FORBIDDEN' });
      expect(await f.table(operations)).toHaveLength(1);
    } finally {
      await relay.close();
    }
  });

  it('S27 suggests reply-all from the latest accepted reply and knows which addresses were already mailed', async () => {
    const f = { ...await sendFixture(), address: 'support@example.test' };
    removeMatcher = registerEmailConversationInboundRuntime();
    await f.table('imap_email_provider_config').where({ email_provider_id: f.sender.providerId })
      .update({ trusted_authserv_ids: JSON.stringify(['inbound.example.test']) });
    await f.mailbox('second@example.test');
    const read = () => readEmailConversationComposer(app, f.actor, f.conversationId);
    expect(await read()).toEqual({
      from: { email: 'support@example.test', name: expect.any(String) }, subject: 'Vendor follow-up',
      defaults: null, knownAddresses: null,
    });

    const relay = await startSmtpCapture();
    try {
      await f.transport('smtp', true, relay);
      await f.save();
      const sent = await confirmed(f);
      expect(await deliverSend(f, sent.operationId)).toMatchObject({ status: 'sent' });
      expect(await read()).toMatchObject({
        defaults: null, knownAddresses: ['vendor@example.test', 'tech@example.test'],
      });
      const token = /\[ALGA-REPLY-TOKEN (tc1:[a-f0-9]{64})\]/.exec(relay.messages[0].text)![1];
      const reply = await message(f, { from: 'vendor@example.test', token });
      reply.input.emailData.to = [
        { email: 'Support@Example.Test' }, { email: 'second@example.test' }, { email: 'Vendor@example.test' },
      ];
      reply.input.emailData.cc = [{ email: 'new.colleague@example.test' }, { email: 'TECH@example.test' }];
      expect(await processInboundEmailInApp(reply.input)).toEqual(enabled);
      expect(await read()).toMatchObject({
        defaults: { to: ['vendor@example.test'], cc: ['new.colleague@example.test', 'tech@example.test'] },
        // Accepting the reply added the colleague as a correspondent; they are still new.
        knownAddresses: ['vendor@example.test', 'tech@example.test'],
      });
      // The reply has no user; the screen names it by the address it came from.
      const conversation = await getConversation(app, f.actor, f.owner, f.conversationId);
      const messages = await f.table('comments').orderBy('created_at').select('*');
      const view = await viewTicketConversation(app, f.actor, { conversation, messages });
      expect(view.messages.map(({ user_id, authorName }) => [user_id, user_id ? null : authorName]))
        .toEqual([[f.actor.userId, null], [null, 'vendor@example.test']]);
    } finally {
      await relay.close();
    }
  });

  it('S27 retries a failed send with the reviewed content, once, without a second message', async () => {
    const f = await sendFixture();
    const file = await f.upload();
    await f.save();
    const rejecting = await startSmtpCapture('127.0.0.1', 'reject');
    const accepting = await startSmtpCapture();
    try {
      await f.transport('smtp', true, rejecting);
      const first = await confirmed(f);
      expect(await deliverSend(f, first.operationId)).toEqual({ status: 'failed', code: 'transport_rejected' });
      expect(await states(f)).toEqual([expect.objectContaining({
        commentId: first.commentId, operationId: first.operationId, status: 'failed', failureCode: 'transport_rejected',
        held: false, canRetry: true, canClose: false, envelope: first.envelope,
      })]);
      await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
      expect(rejecting.messages).toHaveLength(1);

      await f.transport('smtp', true, accepting);
      const attempts = await Promise.all(Array.from({ length: 4 }, () =>
        retryEmailConversationSend(app, f.actor, { operationId: first.operationId })));
      expect(new Set(attempts.map(({ operationId }) => operationId)).size).toBe(1);
      const next = attempts[0].operationId;
      expect(next).not.toBe(first.operationId);
      expect(await f.table(operations)).toHaveLength(2);
      expect(await deliverSend(f, next)).toMatchObject({ status: 'sent' });
      expect(accepting.messages).toHaveLength(1);
      const [mail] = accepting.messages;
      expect(mail.to.sort()).toEqual(['tech@example.test', 'vendor@example.test']);
      expect(mail.text).toContain(first.envelope.bodyText);
      expect(mail.parsed.attachments.map(({ filename, content }) => [filename, content.toString()]))
        .toEqual([[file.fileName, 'reviewed bytes']]);
      expect(await f.table('comments')).toHaveLength(1);
      expect(await states(f)).toEqual([expect.objectContaining({ operationId: next, status: 'sent', canRetry: false })]);
      // Asking again about the old attempt names the new one and sends nothing.
      expect(await retryEmailConversationSend(app, f.actor, { operationId: first.operationId })).toEqual({ operationId: next });
      await expect(retryEmailConversationSend(app, f.actor, { operationId: next }))
        .rejects.toMatchObject({ code: 'EMAIL_SEND_NOT_RETRYABLE' });
    } finally {
      await rejecting.close();
      await accepting.close();
    }
  });

  it('S27 retries an unknown send after a duplicate warning and still places a reply to the first copy', async () => {
    const f = { ...await sendFixture(), address: 'support@example.test' };
    removeMatcher = registerEmailConversationInboundRuntime();
    await f.table('imap_email_provider_config').where({ email_provider_id: f.sender.providerId })
      .update({ trusted_authserv_ids: JSON.stringify(['inbound.example.test']) });
    const dropping = await startSmtpCapture('127.0.0.1', 'disconnect');
    const accepting = await startSmtpCapture();
    try {
      await f.transport('smtp', true, dropping);
      await f.save();
      const first = await confirmed(f);
      expect(await deliverSend(f, first.operationId)).toEqual({ status: 'unknown' });
      await f.save(2, { ...f.payload, content: 'A later email' });
      const later = await confirmed(f);
      await f.transport('smtp', true, accepting);
      expect(await deliverSend(f, later.operationId)).toEqual({ status: 'pending' });
      expect(await states(f)).toEqual(expect.arrayContaining([
        expect.objectContaining({ commentId: first.commentId, status: 'unknown', canRetry: true, canClose: true }),
        expect.objectContaining({ commentId: later.commentId, status: 'queued', held: true, canRetry: false }),
      ]));
      await expect(retryEmailConversationSend(app, f.actor, { operationId: first.operationId }))
        .rejects.toMatchObject({ code: 'EMAIL_DUPLICATE_WARNING_REQUIRED' });
      expect(dropping.messages).toHaveLength(1);

      const [one, two] = await Promise.all([1, 2].map(() =>
        retryEmailConversationSend(app, f.actor, { operationId: first.operationId, acceptDuplicate: true })));
      expect(one).toEqual(two);
      expect(await deliverSend(f, one.operationId)).toMatchObject({ status: 'sent' });
      expect(await deliverSend(f, later.operationId)).toMatchObject({ status: 'sent' });
      expect(accepting.messages).toHaveLength(2);
      expect(await f.table(operations).where({ operation_id: first.operationId }).first('state', 'outcome_unknown', 'decided_by'))
        .toEqual({ state: 'failed', outcome_unknown: true, decided_by: f.actor.userId });
      expect(await f.table(routes).where({ operation_id: first.operationId, issued: true })).toHaveLength(1);

      const copy = dropping.messages[0];
      const token = /\[ALGA-REPLY-TOKEN (tc1:[a-f0-9]{64})\]/.exec(copy.text)![1];
      const reply = await message(f, {
        from: 'vendor@example.test', token, references: [copy.parsed.messageId!.slice(1, -1)],
      });
      expect(await processInboundEmailInApp(reply.input)).toEqual(enabled);
      expect(await f.table('email_conversation_inbound_receipts').first('conversation_id'))
        .toEqual({ conversation_id: f.conversationId });
    } finally {
      await dropping.close();
      await accepting.close();
    }
  });

  it('S27 closes an unknown send without resending, so later emails stop waiting', async () => {
    const f = await sendFixture();
    const dropping = await startSmtpCapture('127.0.0.1', 'disconnect');
    const accepting = await startSmtpCapture();
    try {
      await f.transport('smtp', true, dropping);
      await f.save();
      const first = await confirmed(f);
      expect(await deliverSend(f, first.operationId)).toEqual({ status: 'unknown' });
      await f.save(2, { ...f.payload, content: 'A later email' });
      const later = await confirmed(f);
      await f.transport('smtp', true, accepting);

      await closeEmailConversationSend(app, f.actor, { operationId: first.operationId });
      await closeEmailConversationSend(app, f.actor, { operationId: first.operationId });
      expect(await deliverSend(f, later.operationId)).toMatchObject({ status: 'sent' });
      await reconcileEmailConversationSends(app, () => f.storage, f.tenant);
      expect(accepting.messages).toHaveLength(1);
      expect(await states(f)).toEqual(expect.arrayContaining([
        expect.objectContaining({ commentId: first.commentId, status: 'unknown', closed: true, canClose: false, canRetry: true }),
        expect.objectContaining({ commentId: later.commentId, status: 'sent', held: false }),
      ]));
    } finally {
      await dropping.close();
      await accepting.close();
    }
  });

  it('S27 refuses a retry after the mailbox identity changed or the tier was lost', async () => {
    const f = await sendFixture();
    const rejecting = await startSmtpCapture('127.0.0.1', 'reject');
    try {
      await f.transport('smtp', true, rejecting);
      await f.save();
      const first = await confirmed(f);
      await deliverSend(f, first.operationId);
      const retry = () => retryEmailConversationSend(app, f.actor, { operationId: first.operationId });
      await f.table(channels).where({ conversation_id: f.conversationId }).update({ subject: 'Changed' });
      await expect(retry()).rejects.toMatchObject({ code: 'EMAIL_MAILBOX_CHANGED' });
      await f.table(channels).where({ conversation_id: f.conversationId }).update({ subject: first.envelope.subject });
      await db('tenants').where({ tenant: f.tenant }).update({ plan: 'essentials' });
      await expect(retry()).rejects.toMatchObject({ code: 'CONVERSATION_KIND_UNAVAILABLE' });
      expect(await f.table(operations)).toHaveLength(1);
      // Still readable after the downgrade, with no decision offered.
      expect(await states(f)).toEqual([expect.objectContaining({ status: 'failed', canRetry: false })]);
    } finally {
      await rejecting.close();
    }
  });

  // Dual-bundle tests that call vi.resetModules() live in
  // emailConversationDualBundle.integration.test.ts so clearing the module cache
  // cannot split dynamic imports from top-level imports for sibling tests here.

  it('S27 carries a shared message into an email draft as plain text', async () => {
    const f = await sendFixture();
    const internal = await createConversation(app, f.actor, f.owner, {
      kind: 'internal', name: 'Notes', audience: 'organization_private', creationOperationId: randomUUID(),
    });
    const source = await publishConversationMessage(app, f.actor, f.owner, internal.conversationId, {
      operationId: randomUUID(),
      content: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Shared finding', styles: {} }] }]),
    }, null);
    await prepareConversationShare(app, f.actor, f.owner, {
      sourceCommentId: source.commentId, destinationConversationId: f.conversationId, expectedRevision: 0,
    }, f.storage);
    const draft = await f.getDraft();
    expect(draft.payload?.content).toBe('Shared finding');
    await f.save(draft.revision, {
      ...draft.payload!, extensionFields: { ...draft.payload!.extensionFields, ...f.payload.extensionFields },
    });
    const review = await f.prepare(draft.revision + 1);
    expect(review.envelope.bodyText).toBe('Shared finding');
    const sent = await f.confirm(review);
    expect(await f.table('conversation_lineage')).toEqual([expect.objectContaining({
      destination_comment_id: (sent as { commentId: string }).commentId, destination_conversation_id: f.conversationId,
      source_comment_id: source.commentId, source_conversation_id: internal.conversationId, file_operation_id: null,
    })]);
  });

  it('S27 sends shared files with an upload, records their origin, and retries with the same files', async () => {
    const f = await sendFixture();
    const internal = await createConversation(app, f.actor, f.owner, {
      kind: 'internal', name: 'Notes', audience: 'organization_private', creationOperationId: randomUUID(),
    });
    const file = await uploadConversationFile(app, f.actor, {
      ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: internal.conversationId, conversationId: internal.conversationId,
    }, { fileId: randomUUID(), fileName: 'shared.txt', mimeType: 'text/plain', content: Buffer.from('shared bytes') }, f.storage);
    const post = {
      operationId: randomUUID(), fileIds: [file.fileId],
      content: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'With a file', styles: {} }] }]),
    };
    await prepareConversationMessageFiles(app, f.actor, f.owner, internal.conversationId, post, f.storage);
    const source = await publishConversationMessage(app, f.actor, f.owner, internal.conversationId, post, null);
    await prepareConversationShare(app, f.actor, f.owner, {
      sourceCommentId: source.commentId, destinationConversationId: f.conversationId, expectedRevision: 0,
      selectedFileIds: (await listConversationShareFiles(app, f.actor, f.owner, source.commentId)).map(({ fileId }) => fileId),
    }, f.storage);
    const draft = await f.getDraft();
    const [copyId] = draft.payload!.selectedFileIds;
    const upload = await f.upload();
    await f.save(draft.revision, {
      ...draft.payload!, selectedFileIds: [copyId, upload.fileId], extensionFields: f.payload.extensionFields,
    });
    const revision = draft.revision + 1;
    const review = await f.prepare(revision);
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    expect(review.envelope.files).toEqual([
      { fileId: copyId, fileName: 'shared.txt', mimeType: 'text/plain', size: 12, contentHash: sha('shared bytes') },
      { fileId: upload.fileId, fileName: 'vendor.txt', mimeType: 'text/plain', size: 14, contentHash: sha('reviewed bytes') },
    ]);

    // Only the sharer may read the private copy.
    await expect(db.transaction(async (trx) => {
      const { operation_id } = await tenantDb(trx, f.tenant).table('conversation_file_publications')
        .where({ status: 'prepared', conversation_id: f.conversationId }).whereRaw("manifest::text like '%sharedSnapshot%'")
        .first('operation_id');
      return lockPreparedSharedCopies(trx, { tenant: f.tenant, userId: randomUUID() }, operation_id, [copyId]);
    })).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });

    const { storage_path } = await f.table('conversation_files').where({ file_id: copyId }).first('storage_path');
    f.objects.set(storage_path, Buffer.from('edited bytes'));
    expect(await f.confirm(review)).toEqual({ status: 'new_review_required' });
    expect(await f.table('comments').where({ note: 'With a file' })).toEqual([]);
    expect(await f.table('conversation_lineage')).toEqual([]);
    expect(await f.draft().first()).toMatchObject({ revision, content: 'With a file' });
    f.objects.set(storage_path, Buffer.from('shared bytes'));

    const rejecting = await startSmtpCapture('127.0.0.1', 'reject');
    const accepting = await startSmtpCapture();
    try {
      await f.transport('smtp', true, rejecting);
      const first = await confirmed(f);
      expect(await f.table('conversation_lineage')).toEqual([expect.objectContaining({
        destination_comment_id: first.commentId, destination_conversation_id: f.conversationId,
        source_comment_id: source.commentId, source_conversation_id: internal.conversationId,
        file_operation_id: expect.any(String),
      })]);
      expect(await deliverSend(f, first.operationId)).toMatchObject({ status: 'failed', code: 'transport_rejected' });
      await f.transport('smtp', true, accepting);
      const next = await retryEmailConversationSend(app, f.actor, { operationId: first.operationId });
      expect(await deliverSend(f, next.operationId)).toMatchObject({ status: 'sent' });
      for (const relay of [rejecting, accepting]) {
        expect(relay.messages).toHaveLength(1);
        expect(relay.messages[0].parsed.attachments.map(({ filename, content }) => [filename, content.toString()]))
          .toEqual([['shared.txt', 'shared bytes'], ['vendor.txt', 'reviewed bytes']]);
      }
      const conversation = await getConversation(app, f.actor, f.owner, f.conversationId);
      const messages = await f.table('comments').where({ comment_id: first.commentId }).select('*');
      const view = await viewTicketConversation(app, f.actor, { conversation, messages });
      expect(view.messages[0].files.map(({ fileName }) => fileName).sort()).toEqual(['shared.txt', 'vendor.txt']);
    } finally {
      await rejecting.close();
      await accepting.close();
    }
  });

  it('S27 still warns of a duplicate when the attempt after an unknown one definitely failed', async () => {
    const f = await sendFixture();
    const dropping = await startSmtpCapture('127.0.0.1', 'disconnect');
    const rejecting = await startSmtpCapture('127.0.0.1', 'reject');
    const accepting = await startSmtpCapture();
    try {
      await f.transport('smtp', true, dropping);
      await f.save();
      const first = await confirmed(f);
      expect(await deliverSend(f, first.operationId)).toEqual({ status: 'unknown' });
      await f.transport('smtp', true, rejecting);
      const second = await retryEmailConversationSend(app, f.actor, { operationId: first.operationId, acceptDuplicate: true });
      expect(await deliverSend(f, second.operationId)).toMatchObject({ status: 'failed' });
      expect(await states(f)).toEqual([expect.objectContaining({
        operationId: second.operationId, status: 'failed', duplicateRisk: true, canRetry: true, canClose: false,
      })]);
      await expect(retryEmailConversationSend(app, f.actor, { operationId: second.operationId }))
        .rejects.toMatchObject({ code: 'EMAIL_DUPLICATE_WARNING_REQUIRED' });
      expect(await f.table(operations)).toHaveLength(2);
      await f.transport('smtp', true, accepting);
      const third = await retryEmailConversationSend(app, f.actor, { operationId: second.operationId, acceptDuplicate: true });
      expect(await deliverSend(f, third.operationId)).toMatchObject({ status: 'sent' });
      expect(accepting.messages).toHaveLength(1);
    } finally {
      await dropping.close();
      await rejecting.close();
      await accepting.close();
    }
  });

  type Attachment = { name: string; type: string; body: string | Buffer; cid?: string };
  async function fileReply(f: Receiver, draft: {
    references: string[]; from?: string; headers?: string[]; html?: string; attachments?: Attachment[]; report?: boolean;
    authenticated?: boolean;
  }) {
    const id = `${randomUUID()}@vendor.example.test`;
    const from = draft.from ?? 'colleague@vendor.example.test';
    const domain = from.split('@')[1];
    const boundary = `b-${randomUUID()}`;
    const part = (file: Attachment) => [
      `--${boundary}`, `Content-Type: ${file.type}`,
      `Content-Disposition: ${file.cid ? 'inline' : 'attachment'}; filename="${file.name}"`,
      ...(file.cid ? [`Content-ID: <${file.cid}>`] : []),
      'Content-Transfer-Encoding: base64', '', Buffer.from(file.body).toString('base64'),
    ];
    const rawMime = Buffer.from([
      `From: <${from}>`, `To: <${f.address}>`, 'Subject: Re: case 4471', `Message-ID: <${id}>`,
      ...(draft.authenticated === false ? [] : [
        `Authentication-Results: inbound.example.test; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
      ]),
      `References: ${draft.references.map((ref) => `<${ref}>`).join(' ')}`,
      ...(draft.headers ?? []),
      `Content-Type: ${draft.report ? 'multipart/report; report-type="delivery-status"' : 'multipart/mixed'}; boundary="${boundary}"`,
      '',
      `--${boundary}`, `Content-Type: ${draft.html ? 'text/html' : 'text/plain'}; charset=utf-8`, '',
      draft.html ?? 'See the attached files.',
      ...(draft.attachments ?? []).flatMap(part),
      `--${boundary}--`, '',
    ].join('\r\n'));
    const { emailData } = await parseStagedMimeIntoEmailDetails({
      tenant: f.tenant, providerId: f.sender.providerId, providerType: 'imap', rawMime,
      imapTrustedAuthservIds: ['inbound.example.test'],
    });
    return { id, rawMime, input: { tenantId: f.tenant, providerId: f.sender.providerId, emailData } };
  }

  type World = Awaited<ReturnType<typeof world>>;

  /** The accepted message, read through the same file reader the ticket screen uses. */
  async function recorded(f: World, messageId: string) {
    const receipt = await f.table(receipts).where({ message_id: messageId }).first();
    const publication = await f.table('conversation_message_publications').where({ operation_id: receipt.publication_id }).first();
    const comment = await f.table('comments').where({ comment_id: publication.comment_id }).first();
    const files = (await messageFiles(db, f.tenant,
      [{ commentId: comment.comment_id, conversationId: receipt.conversation_id }])).get(comment.comment_id) ?? [];
    return { receipt, comment, files, names: files.map((file) => file.fileName).sort() };
  }

  const artifacts = (f: World, inboxId: string) => f.table('inbound_email_artifacts')
    .where({ inbox_id: inboxId }).orderBy('artifact_key');

  const runArtifact = (f: World, inboxId: string, artifactKey: string) => processInboundArtifactJob({
    jobId: randomUUID(), tenantId: f.tenant, providerId: f.sender.providerId, inboxId, recordId: artifactKey,
  } as unknown as Parameters<typeof processInboundArtifactJob>[0], {} as Parameters<typeof processInboundArtifactJob>[1]);

  async function drain(f: World, inboxId: string) {
    await artifacts(f, inboxId).where({ status: 'retryable_failed' }).update({ next_attempt_at: new Date(0) });
    for (const job of await artifacts(f, inboxId)) await runArtifact(f, inboxId, job.artifact_key);
  }

  /** One delivery on either path. Durable artifact jobs run concurrently, as workers may. */
  async function deliver(f: World, path: 'legacy' | 'durable', msg: Awaited<ReturnType<typeof fileReply>>) {
    if (path === 'legacy') {
      expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
      return { inboxId: '' };
    }
    const row = await stage(f, msg);
    expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', outcome: 'conversation_accepted' });
    await Promise.all((await artifacts(f, row.inbox_id)).map((job) => runArtifact(f, row.inbox_id, job.artifact_key)));
    // A job that found another's claim in flight comes back for it.
    await drain(f, row.inbox_id);
    return { inboxId: row.inbox_id as string };
  }

  async function expectNoTicketArtifacts(f: World, messages: number) {
    for (const table of ['documents', 'document_associations', 'external_files']) {
      expect(await f.table(table), table).toHaveLength(0);
    }
    // No attachment-trail comment either.
    expect(await f.table('comments')).toHaveLength(messages);
  }

  describe.each(['legacy', 'durable'] as const)('T023 %s reply files and automated mail', (path) => {
    it('puts each file on the conversation message once and records the ones it cannot hold', async () => {
      const f = await world();
      // Real image bytes: conversation files pass the same content check as ticket attachments.
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      const msg = await fileReply(f, {
        references: [f.a.issued],
        html: '<p>See the attached files.</p><img src="cid:photo@vendor"><img src="data:image/gif;base64,R0lGODdh">',
        attachments: [
          { name: 'quote.txt', type: 'text/plain', body: 'quote' },
          { name: 'photo.png', type: 'image/png', body: png, cid: 'photo@vendor' },
          { name: 'bad/name.txt', type: 'text/plain', body: 'bad name' },
          { name: 'huge.bin', type: 'application/octet-stream', body: Buffer.alloc(26_214_401) },
          { name: 'returned.eml', type: 'message/rfc822', body: `Message-ID: <${f.a.issued}>\r\n\r\nOriginal` },
          { name: 'token.txt', type: 'text/plain', body: f.a.token },
        ],
      });
      const { inboxId } = await deliver(f, path, msg);
      const expected = ['embedded-image-1.gif', 'photo.png', 'quote.txt'];
      const first = await recorded(f, msg.id);
      expect(first.names).toEqual(expected);
      expect(harness.objects.size).toBe(3);

      // The conversation's audience can read them, under the message's own receipt.
      const quote = first.files.find((file) => file.fileName === 'quote.txt')!;
      const storage: ConversationFileStorage = {
        upload: async () => {}, delete: async () => {}, download: async (key) => harness.objects.get(key)!,
      };
      const read = await readConversationFile(db, f.actor, quote.fileId, storage);
      expect(Buffer.from(read.content).toString()).toBe('quote');

      const ledger = await f.table('email_processed_attachments').select('file_name', 'processing_status', 'error_message');
      const outcome = (name: string) => ledger.find((row) => row.file_name === name)?.error_message;
      expect(outcome('bad/name.txt')).toBe('attachment_invalid_name_or_type');
      expect(outcome('huge.bin')).toBe('attachment_too_large:26214401');
      expect(outcome('returned.eml')).toBe('attachment_contains_reply_routing');
      expect(outcome('token.txt')).toBe('attachment_contains_reply_routing');
      expect(ledger.some((row) => row.processing_status === 'failed')).toBe(false);
      // Files refused on purpose are not announced as missing, now or later: they are told as refused.
      expect(first.comment.metadata).toEqual({
        email: { from: 'colleague@vendor.example.test', refusedFiles: expect.any(Array) },
      });
      expect(await refusals(f, first.comment.comment_id)).toEqual([
        { name: 'bad/name.txt', reason: 'invalid' }, { name: 'huge.bin', reason: 'too_large' },
        { name: 'returned.eml', reason: 'security' }, { name: 'token.txt', reason: 'security' },
      ]);
      if (path === 'durable') {
        const rows = await artifacts(f, inboxId);
        expect(rows.every((row) => ['succeeded', 'skipped'].includes(row.status))).toBe(true);
        expect(rows.some((row) => row.artifact_type === 'original_email')).toBe(false);
      }

      // Redelivery, including over the other path, adds nothing.
      await deliver(f, path, msg);
      await deliver(f, path === 'legacy' ? 'durable' : 'legacy', msg);
      expect((await recorded(f, msg.id)).names).toEqual(expected);
      expect(await f.table('conversation_files')).toHaveLength(3);
      expect(await f.table(receipts)).toHaveLength(1);
      await expectNoTicketArtifacts(f, 1);
    });

    const twoFiles = (f: World) => fileReply(f, {
      references: [f.a.issued],
      attachments: [
        { name: 'one.txt', type: 'text/plain', body: 'one' },
        { name: 'two.txt', type: 'text/plain', body: 'two' },
      ],
    });

    /** What the conversation view and All activity each say about a message's files. */
    async function screens(f: World, commentId: string) {
      const detail = await readTicketConversation(db, f.actor, f.owner as never, f.a.conversationId);
      const view = await viewTicketConversation(db, f.actor, detail!);
      const activity = await runWithTenant(f.tenant, () => readTicketConversationActivity(db, f.actor, f.owner as never));
      const seen = view.messages.find((message) => message.comment_id === commentId)!;
      const entry = activity!.find((item) => item.commentId === commentId)!;
      expect(entry.missingFiles).toEqual(seen.missingFiles);
      expect(entry.refusedFiles).toEqual(seen.refusedFiles);
      return { view, activity, missing: seen.missingFiles!, refused: seen.refusedFiles! };
    }

    const notices = async (f: World, commentId: string) => (await screens(f, commentId)).missing;

    /** Concurrent artifact jobs may refuse in any order, so by name. */
    const refusals = async (f: World, commentId: string) => [...(await screens(f, commentId)).refused]
      .sort((one, other) => one.name.localeCompare(other.name));

    type Destination = {
      refuse(files: Array<{ id: string; reason: string }>): Promise<unknown>;
    };
    /** Changes the destination the importer opens, which happens only after the reply is accepted. */
    function wrapDestination(wrap: (destination: Destination) => Promise<Destination> | Destination) {
      const registry = globalThis as unknown as Record<symbol, { artifactDestination: (input: never) => Promise<Destination | null> }>;
      const matcher = registry[Symbol.for('alga-psa.ticket-conversations.inbound-matcher')];
      const open = matcher.artifactDestination;
      matcher.artifactDestination = async (input) => {
        const destination = await open(input);
        return destination && wrap(destination);
      };
    }

    const quote: Attachment = { name: 'quote.txt', type: 'text/plain', body: 'quote' };
    const huge: Attachment = { name: 'huge.bin', type: 'application/octet-stream', body: Buffer.alloc(26_214_401) };
    const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(62), Buffer.from([0x80, 0, 0, 0]), Buffer.alloc(512, 7)]);
    type RefusalCase = {
      files: Attachment[];
      /** Given the names that were stored, what readers are told, in name order. */
      refused: (stored: string[]) => Array<{ name: string; reason: string }>;
      stored: number;
      allow?: string[];
    };

    it.each<[string, (f: World) => RefusalCase]>([
      ['a file that is too large', () => ({
        files: [huge, quote], stored: 1, refused: () => [{ name: 'huge.bin', reason: 'too_large' }],
      })],
      ['more than 20 files', () => {
        const files = Array.from({ length: 21 }, (_, i) => ({ name: `${i}.txt`, type: 'text/plain', body: `file ${i}` }));
        return {
          files, stored: 20,
          refused: (stored) => files.filter((file) => !stored.includes(file.name))
            .map((file) => ({ name: file.name, reason: 'too_many' })),
        };
      }],
      ['a blocked type', () => ({
        files: [{ name: 'setup.exe', type: 'application/x-msdownload', body: EXE }, quote], stored: 1,
        allow: ['text/plain'], refused: () => [{ name: 'setup.exe', reason: 'type' }],
      })],
      ['files carrying our reply routing', (f) => ({
        files: [
          { name: 'token.txt', type: 'text/plain', body: f.a.token },
          { name: 'returned.eml', type: 'message/rfc822', body: `Message-ID: <${f.a.issued}>\r\n\r\nOriginal` },
          { name: `notes-${f.a.token}.txt`, type: 'text/plain', body: 'a harmless note' },
          quote,
        ],
        stored: 1,
        refused: () => ['notes-.txt', 'returned.eml', 'token.txt'].map((name) => ({ name, reason: 'security' })),
      })],
      ['invalid names', () => ({
        files: [
          { name: 'bad/name.txt', type: 'text/plain', body: 'bad name' },
          { name: `${'n'.repeat(300)}.txt`, type: 'text/plain', body: 'long name' },
          quote,
        ],
        stored: 1,
        refused: () => [{ name: 'bad/name.txt', reason: 'invalid' }, { name: 'n'.repeat(120), reason: 'invalid' }],
      })],
    ])('names %s on the message, once, with nothing else changed', async (_kind, build) => {
      const f = await world();
      const shape = build(f);
      await f.table('tickets').update({ assigned_to: f.actor.userId });
      const policy = (await getStorageConfig()).providers.local;
      const allowed = policy.allowedMimeTypes;
      if (shape.allow) policy.allowedMimeTypes = shape.allow;
      try {
        const msg = await fileReply(f, { references: [f.a.issued], attachments: shape.files });
        const effects = async () => ({
          events: await f.table('conversation_message_events').select('comment_id', 'origin', 'position'),
          notified: await f.table('internal_notifications'),
          deliveries: await f.table('conversation_notification_deliveries'),
          conversation: await f.table('conversations').where({ conversation_id: f.a.conversationId })
            .first('status', 'attention_version'),
          ticket: await f.table('tickets').first(),
          workflows: harness.publishWorkflow.mock.calls.length,
          text: await f.table('comments').select('comment_id', 'note', 'updated_at'),
        });
        // Taken once the reply is accepted and before any file is handled, by when a technician has closed it.
        let accepted: Promise<Awaited<ReturnType<typeof effects>>> | undefined;
        wrapDestination(async (destination) => {
          await (accepted ??= (async () => {
            await vi.waitFor(() => expect(harness.publishWorkflow).toHaveBeenCalled());
            await f.table('conversations').where({ conversation_id: f.a.conversationId }).update({ status: 'done' });
            return effects();
          })());
          return destination;
        });

        await deliver(f, path, msg);
        const first = await recorded(f, msg.id);
        const commentId = first.comment.comment_id as string;
        const refused = shape.refused(first.names);
        expect(first.files).toHaveLength(shape.stored);
        expect(refused).toHaveLength(shape.files.length - shape.stored);
        expect(await refusals(f, commentId)).toEqual(refused);
        expect(await notices(f, commentId)).toEqual([]);
        expect(first.comment.metadata.email).not.toHaveProperty('missingFiles');

        const storage: ConversationFileStorage = {
          upload: async () => {}, delete: async () => {}, download: async (key) => harness.objects.get(key)!,
        };
        for (const file of first.files) {
          const source = shape.files.find((sent) => sent.name === file.fileName)!;
          const read = await readConversationFile(db, f.actor, file.fileId, storage);
          expect(Buffer.from(read.content)).toEqual(Buffer.from(source.body));
        }

        const { view, activity } = await screens(f, commentId);
        const shown = JSON.stringify([view, activity, first.comment]).toLowerCase();
        for (const secret of [f.a.token.slice('tc1:'.length), f.a.issued, 'alga-tc1']) {
          expect(shown).not.toContain(secret.toLowerCase());
        }
        expect(await effects()).toEqual(await accepted!);

        await deliver(f, path, msg);
        await deliver(f, path === 'legacy' ? 'durable' : 'legacy', msg);
        const again = await recorded(f, msg.id);
        expect(again.comment.metadata).toEqual(first.comment.metadata);
        expect(again.names).toEqual(first.names);
        expect(await effects()).toEqual(await accepted!);
        await expectNoTicketArtifacts(f, 1);
      } finally {
        policy.allowedMimeTypes = allowed;
      }
    });

    it('gives both notices when one file is refused and another cannot be stored', async () => {
      const f = await world();
      const msg = await fileReply(f, { references: [f.a.issued], attachments: [huge, quote] });
      harness.failUploads = 1_000;
      const delivery = await retrying(f, msg);
      const { comment } = await recorded(f, msg.id);
      const refused = [{ name: 'huge.bin', reason: 'too_large' }];
      // The refusal is final, so it is told while the other file is still being retried.
      expect(await refusals(f, comment.comment_id)).toEqual(refused);
      expect(await notices(f, comment.comment_id)).toEqual([]);

      let tries = 1;
      while (await delivery.next()) expect(++tries).toBeLessThan(10);
      expect(await refusals(f, comment.comment_id)).toEqual(refused);
      expect(await notices(f, comment.comment_id)).toEqual(['quote.txt']);
    });

    it('records a refusal on a retry when writing the notice failed', async () => {
      const f = await world();
      const msg = await fileReply(f, { references: [f.a.issued], attachments: [huge, quote] });
      let failing = true;
      wrapDestination((destination) => ({
        ...destination,
        refuse: async (files) => {
          if (failing) throw new Error('notice write failed');
          return destination.refuse(files);
        },
      }));
      const delivery = await retrying(f, msg);
      const { comment } = await recorded(f, msg.id);
      expect(await f.table('email_processed_attachments').where({ file_name: 'huge.bin' }).first('processing_status'))
        .toEqual({ processing_status: 'skipped' });
      expect(await refusals(f, comment.comment_id)).toEqual([]);

      failing = false;
      expect(await delivery.next()).toBe(true);
      while (await delivery.next()) { /* until nothing is waiting */ }
      expect(await refusals(f, comment.comment_id)).toEqual([{ name: 'huge.bin', reason: 'too_large' }]);
      expect(await notices(f, comment.comment_id)).toEqual([]);
      expect((await recorded(f, msg.id)).comment.metadata.email).not.toHaveProperty('missingFiles');
    });

    // Only a Microsoft mailbox read in process can hand the importer an unnamed attachment:
    // the staged-mail parser, which the durable path reads, names it `attachment-N`.
    if (path === 'legacy') {
      it('refuses a file with no name as invalid', async () => {
        const f = await world();
        const msg = await fileReply(f, {
          references: [f.a.issued], attachments: [{ name: 'blank.txt', type: 'text/plain', body: 'blank' }, quote],
        });
        msg.input.emailData.attachments![0].name = undefined as unknown as string;
        await deliver(f, path, msg);
        const { comment, names } = await recorded(f, msg.id);
        expect(names).toEqual(['quote.txt']);
        expect(await refusals(f, comment.comment_id)).toEqual([{ name: '', reason: 'invalid' }]);
      });
    }

    /**
     * One reply as the path really retries it. Legacy: the queue consumer and job processor on
     * Redis, with only the mailbox faked. Durable: the artifact jobs, until none is left to run.
     */
    async function retrying(f: World, msg: Awaited<ReturnType<typeof fileReply>>) {
      if (path === 'durable') {
        const row = await stage(f, msg);
        const inboxId = row.inbox_id as string;
        expect(await dispatch(f, inboxId)).toMatchObject({ outcome: 'conversation_accepted' });
        await drain(f, inboxId);
        return {
          inboxId,
          /** Runs the next try. False when nothing is waiting. */
          async next() {
            const waiting = await artifacts(f, inboxId).whereIn('status', ['pending', 'retryable_failed']);
            if (!waiting.length) return false;
            await drain(f, inboxId);
            return true;
          },
        };
      }
      await f.table('email_providers').where({ id: f.sender.providerId }).update({ provider_type: 'google' });
      await f.table('google_email_provider_config').insert({
        tenant: f.tenant, email_provider_id: f.sender.providerId, project_id: 'p', client_id: 'c',
        client_secret: 's', pubsub_topic_name: 't', pubsub_subscription_name: 's', history_id: '90',
      });
      // Gmail's own message id, which is not the RFC Message-ID the conversation records.
      const gmailId = `gmail-${randomUUID()}`;
      vi.spyOn(GmailAdapter.prototype, 'connect').mockResolvedValue(undefined);
      // As Gmail history does: nothing is listed once the start cursor has reached the message.
      vi.spyOn(GmailAdapter.prototype, 'listMessagesSince')
        .mockImplementation(async (start) => Number(start) < 100 ? [gmailId] : []);
      vi.spyOn(GmailAdapter.prototype, 'getMessageDetails').mockImplementation(async (id) => {
        expect(id).toBe(gmailId);
        return {
          ...msg.input.emailData, id, provider: 'google',
          headers: { ...msg.input.emailData.headers, 'message-id': `<${msg.id}>` },
          senderAuth: { ...msg.input.emailData.senderAuth!, provider: 'google' },
        };
      });
      vi.spyOn(GmailAdapter.prototype, 'downloadMessageSource').mockResolvedValue(msg.rawMime);
      const key = `s26:${randomUUID()}`;
      for (const name of ['QUEUE', 'PROCESSING_QUEUE', 'INFLIGHT_HASH', 'INFLIGHT_LEASE', 'DLQ', 'DELAYED']) {
        vi.stubEnv(`UNIFIED_INBOUND_EMAIL_${name}_KEY`, `${key}:${name}`);
      }
      const { getInboundEmailRedisClient } = await vi.importActual<
        typeof import('@alga-psa/shared/services/email/unifiedInboundEmailQueue')
      >('@alga-psa/shared/services/email/unifiedInboundEmailQueue');
      const redis = await getInboundEmailRedisClient();
      const { delayedKey } = getUnifiedInboundEmailQueueConfig();
      await enqueueUnifiedInboundEmailQueueJob({
        tenantId: f.tenant, providerId: f.sender.providerId, provider: 'google',
        // What the Google webhook enqueues: no message ids, only where history now stands.
        pointer: { historyId: '100', emailAddress: f.address, pubsubMessageId: randomUUID() },
      });
      const consumer = new UnifiedInboundEmailQueueConsumer({
        blockSeconds: 0, handleJob: processUnifiedInboundEmailQueueJob,
      });
      let first = true;
      const next = async () => {
        if (!first) {
          const [waiting] = await redis.zRange(delayedKey, 0, -1);
          if (!waiting) return false;
          await redis.zAdd(delayedKey, { score: 0, value: waiting });
        }
        first = false;
        expect(await consumer.runOnce()).toBe(true);
        return true;
      };
      await next();
      return { inboxId: '', next };
    }

    it('retries through a short storage outage, each file landing once and no notice left behind', async () => {
      const f = await world();
      const msg = await twoFiles(f);
      // Enough to still be short a file after the first try on either path.
      harness.failUploads = 3;
      const delivery = await retrying(f, msg);
      // Still retrying: nothing is said yet.
      const during = await recorded(f, msg.id);
      expect(during.files.length).toBeLessThan(2);
      expect(await notices(f, during.comment.comment_id)).toEqual([]);

      let tries = 0;
      while (await delivery.next()) expect(++tries).toBeLessThan(10);
      const done = await recorded(f, msg.id);
      expect(done.names).toEqual(['one.txt', 'two.txt']);
      expect(harness.objects.size).toBe(2);
      expect(await f.table('conversation_files')).toHaveLength(2);
      expect(done.comment.metadata).toEqual({ email: { from: 'colleague@vendor.example.test' } });
      expect(await notices(f, done.comment.comment_id)).toEqual([]);
      expect(await f.table('conversation_message_events')).toHaveLength(1);
      await expectNoTicketArtifacts(f, 1);
    });

    it('names the files on the message once every retry has failed, and drops the notice if they arrive', async () => {
      const f = await world();
      const msg = await twoFiles(f);
      harness.failUploads = 1_000;
      const delivery = await retrying(f, msg);
      const accepted = await recorded(f, msg.id);
      const commentId = accepted.comment.comment_id as string;
      const attention = async () => ({
        events: await f.table('conversation_message_events').select('comment_id', 'origin', 'position'),
        notified: await f.table('internal_notifications'),
        deliveries: await f.table('conversation_notification_deliveries'),
        conversation: await f.table('conversations').where({ conversation_id: f.a.conversationId }).first('status', 'attention_version'),
        workflows: harness.publishWorkflow.mock.calls.length,
      });
      await vi.waitFor(() => expect(harness.publishWorkflow).toHaveBeenCalled());
      const before = await attention();
      // Closed by a technician while the retries run: the notice must not bring it back.
      await f.table('conversations').where({ conversation_id: f.a.conversationId }).update({ status: 'done' });

      let tries = 1;
      while (await delivery.next()) {
        tries += 1;
        expect(tries).toBeLessThan(10);
      }
      expect(tries).toBe(5);
      expect((await notices(f, commentId))!.sort()).toEqual(['one.txt', 'two.txt']);
      const after = await recorded(f, msg.id);
      expect(after.files).toEqual([]);
      expect(after.comment).toMatchObject({ note: accepted.comment.note, updated_at: accepted.comment.updated_at });
      expect(await attention()).toEqual({ ...before, conversation: { ...before.conversation, status: 'done' } });
      expect(await f.table('conversation_message_publications')).toHaveLength(1);
      await expectNoTicketArtifacts(f, 1);

      // A later delivery finds storage back.
      harness.failUploads = 0;
      if (path === 'legacy') await deliver(f, path, msg);
      else {
        await artifacts(f, delivery.inboxId).update({ status: 'pending', attempt_count: 0 });
        await drain(f, delivery.inboxId);
      }
      expect((await recorded(f, msg.id)).names).toEqual(['one.txt', 'two.txt']);
      expect(await notices(f, commentId)).toEqual([]);
    });

    it('still gives the notice by itself if the retries never run', async () => {
      const f = await world();
      const msg = await twoFiles(f);
      if (path === 'legacy') {
        harness.failUploads = 2;
        expect(await processInboundEmailInApp(msg.input, { mayRetryConversationFiles: true }))
          .toEqual({ ...enabled, filesPending: true });
      } else {
        const row = await stage(f, msg);
        await dispatch(f, row.inbox_id);
      }
      const { comment } = await recorded(f, msg.id);
      expect(await notices(f, comment.comment_id)).toEqual([]);
      expect(missingInboundFileNames(comment.metadata, new Date(Date.now() + 16 * 60_000))).toEqual(['one.txt', 'two.txt']);
    });

    if (path === 'durable') {
      it.each(['the staged source stays unreadable', 'the claim dead-letters the row'])(
        'gives the notice when %s', async (shape) => {
          const f = await world();
          const msg = await twoFiles(f);
          const row = await stage(f, msg);
          await dispatch(f, row.inbox_id);
          const delivery = { inboxId: row.inbox_id as string };
          if (shape.startsWith('the staged')) {
            harness.sources.clear();
            for (let tries = 0; tries < 5; tries += 1) await drain(f, delivery.inboxId);
          } else {
            await artifacts(f, delivery.inboxId).update({ status: 'retryable_failed', attempt_count: 5, next_attempt_at: new Date(0) });
            for (const job of await artifacts(f, delivery.inboxId)) await runArtifact(f, delivery.inboxId, job.artifact_key);
          }
          expect((await artifacts(f, delivery.inboxId)).map((job) => job.status)).toEqual(['terminal_failed', 'terminal_failed']);
          const { comment } = await recorded(f, msg.id);
          expect((await notices(f, comment.comment_id))!.sort()).toEqual(['one.txt', 'two.txt']);
        });
    }

    it('leaves no object when the conversation is deleted before or during the import', async () => {
      for (const when of ['before', 'during'] as const) {
        const f = await world();
        const msg = await fileReply(f, {
          references: [f.a.issued], attachments: [{ name: 'late.txt', type: 'text/plain', body: 'late' }],
        });
        const remove = () => runWithTenant(f.tenant, () => db.transaction(async (trx) => {
          await deleteTicketChildRecords(trx, f.ticketId, f.tenant, { ticket_number: 'S26' });
          await tenantDb(trx, f.tenant).table('tickets').where({ ticket_id: f.ticketId }).delete();
        }));
        if (when === 'during') harness.onUpload = async () => { harness.onUpload = undefined; await remove(); };
        if (path === 'legacy') {
          if (when === 'before') {
            // Delete between acceptance and import: the matcher's destination finds no receipt.
            const registry = globalThis as unknown as Record<symbol, { artifactDestination: (input: never) => unknown }>;
            const matcher = registry[Symbol.for('alga-psa.ticket-conversations.inbound-matcher')];
            const open = matcher.artifactDestination;
            matcher.artifactDestination = async (input) => { await remove(); return open(input); };
          }
          expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
        } else {
          const row = await stage(f, msg);
          expect(await dispatch(f, row.inbox_id)).toMatchObject({ outcome: 'conversation_accepted' });
          if (when === 'before') await remove();
          for (const job of await artifacts(f, row.inbox_id)) {
            expect(await runArtifact(f, row.inbox_id, job.artifact_key)).toMatchObject({ disposition: 'ack' });
          }
          expect((await artifacts(f, row.inbox_id)).map((job) => job.status)).toEqual(['skipped']);
        }
        expect(await f.table('conversation_files')).toHaveLength(0);
        expect(await f.table('conversation_file_publications')).toHaveLength(0);
        expect(harness.objects.size).toBe(0);
        removeMatcher?.();
      }
    });

    it.each([
      ['automatic reply', { headers: ['Auto-Submitted: auto-replied'] }],
      ['bounce', { from: 'mailer-daemon@vendor.example.test', headers: ['Return-Path: <>'] }],
      ['delivery report', { from: 'mailer-daemon@vendor.example.test', report: true }],
      ['automatic reply from a list', { headers: ['List-Id: <v.example.test>', 'Precedence: bulk', 'Auto-Submitted: auto-generated'] }],
    ] as Array<[string, { from?: string; headers?: string[]; report?: boolean }]>)('records an %s without attention or reopening, and an ordinary reply still reopens', async (_kind, shape) => {
      const f = await world();
      await f.table('conversations').where({ conversation_id: f.a.conversationId }).update({ status: 'done' });
      const statusId = randomUUID();
      const boardId = randomUUID();
      await f.table('boards').insert({ tenant: f.tenant, board_id: boardId, board_name: 'S26' });
      await f.table('statuses').insert({
        tenant: f.tenant, status_id: statusId, board_id: boardId, name: 'Closed', status_type: 'ticket',
        is_closed: true, order_number: 10, created_by: f.actor.userId,
      });
      await f.table('tickets').update({ board_id: boardId, status_id: statusId, closed_at: new Date() });
      const ticketBefore = await f.table('tickets').first();
      const conversation = () => f.table('conversations').where({ conversation_id: f.a.conversationId }).first('status');

      const automated = await fileReply(f, { references: [f.a.issued], ...shape });
      await deliver(f, path, automated);
      const { comment, receipt } = await recorded(f, automated.id);
      const from = shape.from ?? 'colleague@vendor.example.test';
      expect(comment.metadata).toEqual({ email: { from, automated: true } });
      expect(receipt.reply_addresses).toEqual([]);
      expect(await f.table(correspondents)).toHaveLength(0);
      expect(await f.table('conversation_message_events')).toHaveLength(0);
      expect(await f.table('conversation_notification_deliveries')).toHaveLength(0);
      expect(await f.table('internal_notifications')).toHaveLength(0);
      expect(await conversation()).toEqual({ status: 'done' });
      expect(await f.table('tickets').first()).toEqual(ticketBefore);
      // The workflow event is unchanged for automated mail.
      // Published after commit, so wait for this message's own event.
      await vi.waitFor(() => expect(harness.publishWorkflow.mock.calls.map(([event]) => event)).toContainEqual(
        expect.objectContaining({
          eventType: 'TICKET_CONVERSATION_MESSAGE_ADDED',
          payload: expect.objectContaining({ messageId: comment.comment_id, direction: 'inbound' }),
        })));

      const ordinary = await fileReply(f, { references: [f.a.issued] });
      await deliver(f, path, ordinary);
      const reply = await recorded(f, ordinary.id);
      expect(reply.comment.metadata).toEqual({ email: { from: 'colleague@vendor.example.test' } });
      expect(await f.table('conversation_message_events').select('comment_id', 'origin'))
        .toEqual([{ comment_id: reply.comment.comment_id, origin: 'external_reply' }]);
      expect(await conversation()).toEqual({ status: 'open' });
      expect(await f.table(correspondents)).toHaveLength(1);
      expect(await f.table('tickets').first()).toEqual(ticketBefore);
    });
  });

  describe.each(['legacy', 'durable'] as const)('T023 %s mail that only looks automated', (path) => {
    it.each([
      ['List-* headers', ['List-Id: <parts.vendor.example.test>', 'List-Unsubscribe: <mailto:leave@vendor.example.test>']],
      ['a Precedence header', ['Precedence: bulk']],
      ['a Precedence auto-reply', ['Precedence: auto_reply']],
      ['auto-responder markers', ['X-Auto-Response-Suppress: All', 'X-Autoreply: yes', 'X-Autorespond: yes', 'X-Loop: v']],
      ['Auto-Submitted: no', ['Auto-Submitted: no']],
    ])('treats a reply with only %s as a person', async (_kind, headers) => {
      const f = await world();
      await f.table('conversations').where({ conversation_id: f.a.conversationId }).update({ status: 'done' });
      // Assigned to the technician, who is who gets told about a reply.
      await f.table('tickets').update({ assigned_to: f.actor.userId });
      const msg = await fileReply(f, { references: [f.a.issued], headers });
      await deliver(f, path, msg);
      const { comment, receipt } = await recorded(f, msg.id);
      expect(comment.metadata).toEqual({ email: { from: 'colleague@vendor.example.test' } });
      expect(receipt.reply_addresses).toEqual(['colleague@vendor.example.test']);
      expect(await f.table(correspondents)).toHaveLength(1);
      expect(await f.table('conversation_message_events').select('comment_id', 'origin', 'notification_due_at'))
        .toEqual([{ comment_id: comment.comment_id, origin: 'external_reply', notification_due_at: expect.any(Date) }]);
      expect(await f.table('conversations').where({ conversation_id: f.a.conversationId }).first('status'))
        .toEqual({ status: 'open' });
    });
  });

  it('settles conflicting concurrent claims even when they name different channels', async () => {
    const f = await world();
    const first = await message(f, { token: f.a.token });
    const second = await message(f, { id: first.id, token: f.b.token });
    const outcomes = await Promise.all([
      processInboundEmailInApp(first.input),
      processInboundEmailInApp(second.input),
    ]);
    expect(outcomes).toEqual(expect.arrayContaining([enabled, expect.objectContaining({
      outcome: 'quarantined', reason: 'conversation_reply_identity_conflict',
    })]));
    expect(await f.table(receipts)).toHaveLength(1);
    expect(await f.table('conversation_message_publications')).toHaveLength(1);
    expect(await f.table('conversation_message_events')).toHaveLength(1);
    expect(await f.table('comments')).toHaveLength(1);
    await runWithTenant(f.tenant, () => db.transaction(async (trx) => {
      await deleteTicketChildRecords(trx, f.ticketId, f.tenant, { ticket_number: 'S25' });
      await tenantDb(trx, f.tenant).table('tickets').where({ ticket_id: f.ticketId }).delete();
    }));
    expect(await f.table(receipts)).toHaveLength(0);
  });

  describe('T026 closed-ticket policy for conversation replies', () => {
    const boardSwitch = 'inbound_reply_reopen_email_conversations_enabled';
    const followUps = 'email_conversation_follow_ups';
    const held = { outcome: 'quarantined', reason: 'conversation_reply_follow_up_unavailable' };
    const hour = 3_600_000;

    async function closedWorld(board: Record<string, unknown> = {}, audience?: Parameters<typeof world>[0]) {
      const f = await world(audience);
      const boardId = randomUUID();
      const openStatusId = randomUUID();
      const closedStatusId = randomUUID();
      await f.table('boards').insert({
        tenant: f.tenant, board_id: boardId, board_name: 'S31', inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 24, [boardSwitch]: true, ...board,
      });
      const status = { tenant: f.tenant, board_id: boardId, status_type: 'ticket', created_by: f.actor.userId };
      await f.table('statuses').insert([
        { ...status, status_id: openStatusId, name: 'Open', is_closed: false, is_default: true, order_number: 10 },
        { ...status, status_id: closedStatusId, name: 'Closed', is_closed: true, is_default: false, order_number: 20 },
      ]);
      const close = (closedAt = new Date(Date.now() - hour)) => f.table('tickets').where({ ticket_id: f.ticketId })
        .update({ board_id: boardId, status_id: closedStatusId, is_closed: true, closed_at: closedAt });
      await close();
      const priorityId = randomUUID();
      await f.table('priorities').insert({
        tenant: f.tenant, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket',
        order_number: 10, created_by: f.actor.userId,
      });
      await f.table('tickets').where({ ticket_id: f.ticketId })
        .update({ priority_id: priorityId, entered_by: f.actor.userId });
      const ticket = () => f.table('tickets').where({ ticket_id: f.ticketId })
        .first('status_id', 'is_closed', 'closed_at', 'updated_by');
      const reopenings = () => f.table('ticket_audit_logs').where({ ticket_id: f.ticketId, event_type: 'TICKET_REOPENED' });
      const attempts = () => harness.reopenAttempts.get(`alga:inbound-reopen-rl:${f.tenant}:${f.ticketId}`) ?? 0;
      const assertClosed = async () => {
        expect(await ticket()).toMatchObject({ status_id: closedStatusId, is_closed: true, closed_at: expect.any(Date) });
        expect(await reopenings()).toHaveLength(0);
      };
      const assertReopened = async (updatedBy: string | null = null) => {
        expect(await ticket()).toEqual({ status_id: openStatusId, is_closed: false, closed_at: null, updated_by: updatedBy });
        expect(await reopenings()).toHaveLength(1);
      };
      const assertLanded = async (messageId: string, conversationId = f.a.conversationId, ticketId = f.ticketId) => {
        const receipt = await f.table(receipts).where({ message_id: messageId }).first();
        expect(receipt).toMatchObject({ conversation_id: conversationId, publication_id: expect.any(String) });
        const publication = await f.table('conversation_message_publications')
          .where({ operation_id: receipt.publication_id }).first();
        expect(await f.table('comments').where({ comment_id: publication.comment_id }).first('ticket_id'))
          .toEqual({ ticket_id: ticketId });
      };
      return { ...f, boardId, openStatusId, close, ticket, reopenings, attempts, assertClosed, assertReopened, assertLanded };
    }
    type Closed = Awaited<ReturnType<typeof closedWorld>>;

    const deliver = async (f: Closed, path: 'legacy' | 'durable', msg: Awaited<ReturnType<typeof message>>) => {
      if (path === 'legacy') {
        expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
        return undefined;
      }
      const row = await stage(f, msg);
      expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', ...enabled });
      return row;
    };

    it.each(['legacy', 'durable'] as const)('reopens inside the cutoff with both options on, once, on the %s path', async (path) => {
      const f = await closedWorld({ inbound_reply_ai_ack_suppression_enabled: true });
      const msg = await message(f, { token: f.a.token, text: 'PRIVATE-VENDOR-TEXT the part failed again.' });
      const row = await deliver(f, path, msg);
      await f.assertLanded(msg.id);
      await f.assertReopened();
      expect(f.attempts()).toBe(1);
      expect(harness.acknowledge).toHaveBeenCalledOnce();
      expect(harness.acknowledge.mock.calls[0][0]).toMatchObject({
        boardId: f.boardId, ticketId: f.ticketId, subject: 'Re: [Ticket #1234]',
      });
      expect(harness.acknowledge.mock.calls[0][0].text).not.toContain('tc1:');

      expect((await f.reopenings())[0].details).toMatchObject({
        acknowledgement_check: { decision: 'NOT_ACK', reason: 'ai_classified', attempted: true },
      });

      const outbox = await f.table('inbound_email_outbox');
      const trace = JSON.stringify([await f.reopenings(), outbox, harness.publishTransition.mock.calls]);
      for (const secret of ['PRIVATE-VENDOR-TEXT', 'colleague@vendor.example.test', f.a.conversationId, 'Second vendor']) {
        expect(trace).not.toContain(secret);
      }
      if (row) {
        // The durable path records the status event in the inbox transaction.
        expect(JSON.stringify(outbox)).toContain(f.openStatusId);
        expect(harness.publishTransition).not.toHaveBeenCalled();
      } else {
        expect(harness.publishTransition.mock.calls.map(([event]) => event.eventType))
          .toEqual(expect.arrayContaining(['TICKET_STATUS_CHANGED', 'TICKET_REOPENED']));
      }

      // Redelivery after the ticket is closed again, on either path, changes nothing.
      await f.close();
      if (row) expect(await dispatch(f, row.inbox_id)).toMatchObject(enabled);
      expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
      expect(await f.ticket()).toMatchObject({ is_closed: true });
      expect(await f.reopenings()).toHaveLength(1);
      expect(f.attempts()).toBe(1);
      expect(await f.table('comments')).toHaveLength(1);
    });

    it.each<[string, Record<string, unknown>, Partial<Draft>]>([
      ['the board reopen option is off', { inbound_reply_reopen_enabled: false }, {}],
      ['the conversation option is off', { [boardSwitch]: false }, {}],
      ['the message is automated', {}, { headers: ['Auto-Submitted: auto-replied'] }],
      ['the sender is the receiving mailbox', {}, { from: 'support@example.test' }],
    ])('keeps the reply and leaves the ticket closed when %s', async (_label, board, draft) => {
      const f = await closedWorld({ ...board, inbound_reply_ai_ack_suppression_enabled: true });
      if (Object.keys(board).length || draft.from) await f.close(new Date(Date.now() - 48 * hour));
      for (const [path, conversation] of [['legacy', f.a], ['durable', f.b]] as const) {
        const msg = await message(f, { ...draft, token: conversation.token });
        await deliver(f, path, msg);
        await f.assertLanded(msg.id, conversation.conversationId);
      }
      await f.assertClosed();
      expect(f.attempts()).toBe(0);
      expect(harness.acknowledge).not.toHaveBeenCalled();
      expect(await f.table(followUps)).toHaveLength(0);
    });

    it('keeps the reply in its conversation when the ticket is already open', async () => {
      const f = await closedWorld();
      await f.table('tickets').where({ ticket_id: f.ticketId })
        .update({ status_id: f.openStatusId, is_closed: false, closed_at: null });
      const msg = await message(f, { token: f.a.token });
      await deliver(f, 'durable', msg);
      await f.assertLanded(msg.id);
      expect(await f.reopenings()).toHaveLength(0);
      expect(await f.table(followUps)).toHaveLength(0);
      expect(f.attempts()).toBe(0);
    });

    it('T025 releases a late reply into its policy-selected follow-up and replays that destination', async () => {
      const f = await closedWorld();
      await f.close(new Date(Date.now() - 48 * hour));
      const msg = await message(f, {
        references: [f.a.issued, f.b.issued],
        headers: [`Date: ${new Date(Date.now() - 47 * hour).toUTCString()}`],
      });
      // The wire Date is inside the cutoff, but the recorded arrival is outside it.
      msg.input.emailData.receivedAt = new Date().toISOString();
      expect(await processInboundEmailInApp(msg.input)).toMatchObject(invalid);
      const quarantine = await f.table('inbound_email_quarantine').first();
      const permissionId = randomUUID();
      await f.table('permissions').insert({
        tenant: f.tenant, permission_id: permissionId, resource: 'ticket_settings', action: 'update', msp: true, client: false,
      });
      await f.table('role_permissions').insert({ tenant: f.tenant, role_id: f.roleId, permission_id: permissionId });
      const admin = { tenant: f.tenant, user_id: f.actor.userId, user_type: 'internal' } as Parameters<typeof runWithApiKeyUser>[0];
      const release = (destination: string) => runWithApiKeyUser(admin, () => releaseHeldReply(quarantine.id, destination));

      const result = await release(f.a.conversationId);
      const link = await f.table(followUps).first();
      expect(result).toMatchObject({ conversationId: link.destination_conversation_id, publicationId: expect.any(String) });
      await f.assertLanded(msg.id, result.conversationId, link.destination_ticket_id);
      await f.assertClosed();
      await expect(release(f.b.conversationId)).resolves.toEqual(result);
      expect(await f.table(followUps)).toHaveLength(1);
      expect(await f.table(receipts)).toHaveLength(1);
    });

    it.each(['legacy', 'durable'] as const)('creates a private follow-up on the %s path and reuses it', async (path) => {
      const f = await closedWorld({ inbound_reply_ai_ack_suppression_enabled: true });
      const history = await message(f, { token: f.a.token, from: f.address, text: 'Earlier private message' });
      await deliver(f, 'legacy', history);
      const storage: ConversationFileStorage = {
        upload: async () => {}, download: async () => Buffer.from('earlier file'), delete: async () => {},
      };
      const priorFile = await uploadConversationFile(app, f.actor, {
        ownerType: CONVERSATION_FILE_OWNER_TYPE, ownerId: f.a.conversationId, conversationId: f.a.conversationId,
      }, { fileId: randomUUID(), fileName: 'prior.txt', mimeType: 'text/plain', content: Buffer.from('earlier file') }, storage);
      await saveConversationDraft(app, f.actor, f.owner, f.a.conversationId, {
        expectedRevision: 0, payload: {
          content: 'Prior draft', parentCommentId: null, selectedFileIds: [priorFile.fileId], extensionFields: {},
        },
      });
      const oldWatcher = 'prior-watcher@example.test';
      await f.table('ticket_watchers').insert({ tenant: f.tenant, ticket_id: f.ticketId, email: oldWatcher });
      await f.table('tickets').where({ ticket_id: f.ticketId })
        .update({ attributes: JSON.stringify({ watch_list: [oldWatcher], description: 'Prior ticket description' }) });
      await f.table(channels).where({ conversation_id: f.a.conversationId }).update({
        root_message_id: `<${f.a.issued}>`, reference_chain: [`<${f.a.issued}>`, `<${history.id}>`],
      });
      await f.close(new Date(Date.now() - 48 * hour));
      const original = await f.table('tickets').where({ ticket_id: f.ticketId }).first();
      const sourceChannel = await f.table(channels).where({ conversation_id: f.a.conversationId }).first();
      registerFeatureFlagChecker(async () => false);
      invalidateCapability('ticket-conversations');

      const first = await message(f, { token: f.a.token, text: 'PRIVATE-LATE-REPLY' });
      const firstInbox = await deliver(f, path, first);
      const link = await f.table(followUps).first();
      expect(link).toMatchObject({ source_ticket_id: f.ticketId, source_conversation_id: f.a.conversationId });
      const ticketId = link.destination_ticket_id;
      const conversationId = link.destination_conversation_id;
      await f.assertLanded(first.id, conversationId, ticketId);
      const ticket = await f.table('tickets').where({ ticket_id: ticketId }).first();
      expect(ticket).toMatchObject({
        title: 'Email conversation follow-up', board_id: f.boardId, client_id: f.clientId,
        status_id: f.openStatusId, is_closed: false, closed_at: null, email_metadata: null,
      });
      expect(ticket.ticket_number).not.toBe(original.ticket_number);
      expect(JSON.stringify(ticket)).not.toMatch(/PRIVATE-LATE-REPLY|Prior ticket description|prior-watcher|Vendor follow-up/);
      expect(await f.table('conversations').where({ conversation_id: conversationId }).first()).toMatchObject({
        kind: 'email', owner_id: ticketId, audience: 'organization_private', name: 'Vendor', status: 'open',
      });

      const second = await message(f, { references: [f.a.issued] });
      const continuation = await message(f, { references: [f.a.issued, first.id] });
      const parentOnly = await message(f, { inReplyTo: continuation.id });
      await deliver(f, path === 'legacy' ? 'durable' : 'legacy', second);
      await deliver(f, 'durable', continuation);
      await deliver(f, 'legacy', parentOnly);
      for (const msg of [second, continuation, parentOnly]) await f.assertLanded(msg.id, conversationId, ticketId);

      if (firstInbox) expect(await dispatch(f, firstInbox.inbox_id)).toMatchObject(enabled);
      expect(await processInboundEmailInApp(first.input)).toEqual(enabled);
      const changed = await message(f, { id: first.id, token: f.a.token, text: 'Different digest' });
      expect(await processInboundEmailInApp(changed.input)).toMatchObject({
        outcome: 'quarantined', reason: 'conversation_reply_identity_conflict',
      });
      const conflict = await message(f, { references: [f.b.issued, first.id] });
      expect(await processInboundEmailInApp(conflict.input)).toMatchObject(invalid);

      expect(await f.table(followUps)).toEqual([link]);
      expect(await f.table('tickets')).toHaveLength(2);
      expect(await f.table('conversations')).toHaveLength(3);
      expect(await f.table(receipts).where({ conversation_id: conversationId })).toHaveLength(4);
      expect(await f.table('comments').where({ ticket_id: ticketId })).toHaveLength(4);
      expect(await f.table('comment_threads').where({ ticket_id: ticketId }).whereNull('conversation_id')).toHaveLength(0);
      expect(await f.table('conversation_message_events').where({ conversation_id: conversationId })).toHaveLength(4);
      expect(await f.table(channels).where({ conversation_id: conversationId }).first()).toMatchObject({
        mailbox_id: f.sender.mailboxId, subject: sourceChannel.subject, root_message_id: sourceChannel.root_message_id,
        reference_chain: [...sourceChannel.reference_chain, ...[first, second, continuation, parentOnly].map(({ id }) => `<${id}>`)],
        revision: 5,
      });
      expect(await f.table(correspondents).where({ conversation_id: conversationId }).select('email_address'))
        .toEqual([{ email_address: 'colleague@vendor.example.test' }]);
      expect(await f.table('tickets').where({ ticket_id: f.ticketId }).first()).toEqual(original);
      expect(await f.table(channels).where({ conversation_id: f.a.conversationId }).first()).toEqual(sourceChannel);
      expect(await f.table('comments').where({ ticket_id: f.ticketId })).toHaveLength(1);
      for (const table of ['conversation_drafts', 'conversation_participants', 'conversation_files']) {
        expect(await f.table(table).where({ conversation_id: conversationId })).toHaveLength(0);
        expect(await f.table(table).where({ conversation_id: f.a.conversationId })).toHaveLength(1);
      }
      expect(await f.table('ticket_watchers').select('ticket_id', 'email')).toEqual([{ ticket_id: f.ticketId, email: oldWatcher }]);
      expect(await f.table('contacts')).toHaveLength(0);
      expect(await f.table('users')).toHaveLength(1);
      expect(await f.table('inbound_email_outbox')).toHaveLength(0);
      expect(harness.acknowledge).not.toHaveBeenCalled();
      expect(f.attempts()).toBe(0);
      await f.assertClosed();
    });

    it('reuses the first follow-up under concurrent legacy and durable delivery, scoped to the source conversation', async () => {
      const f = await closedWorld();
      await f.close(new Date(Date.now() - 48 * hour));
      const first = await message(f, { token: f.a.token });
      const second = await message(f, { token: f.a.token });
      const other = await message(f, { token: f.b.token });
      const automatic = await message(f, { token: f.a.token, headers: ['Auto-Submitted: auto-replied'] });
      await Promise.all([
        deliver(f, 'legacy', first), deliver(f, 'durable', second), deliver(f, 'legacy', other),
        deliver(f, 'durable', automatic),
      ]);
      // The automatic reply stays where it was addressed, whether or not a follow-up exists yet.
      await f.assertLanded(automatic.id);
      const links = await f.table(followUps);
      expect(links).toHaveLength(2);
      expect(await f.table('tickets')).toHaveLength(3);
      for (const [msg, source] of [[first, f.a], [second, f.a], [other, f.b]] as const) {
        const link = links.find((row) => row.source_conversation_id === source.conversationId)!;
        await f.assertLanded(msg.id, link.destination_conversation_id, link.destination_ticket_id);
      }
      expect(await f.table('comments')).toHaveLength(4);
      expect(await f.table('conversations')).toHaveLength(4);
      expect(f.attempts()).toBe(0);
      await f.assertClosed();
    });

    it.each(['disabled SMTP transport', 'removed seat arrangement'] as const)(
      'holds follow-up creation after a %s', async (failure) => {
        const f = await closedWorld({}, failure === 'removed seat arrangement' ? 'shared_it' : 'organization_private');
        await f.close(new Date(Date.now() - 48 * hour));
        if (failure === 'disabled SMTP transport') {
          await f.transport('smtp', false);
        } else {
          await f.table('co_managed_seat_arrangements').where({ client_id: f.clientId }).delete();
        }

        const legacy = await message(f, { token: f.a.token });
        expect(await processInboundEmailInApp(legacy.input)).toMatchObject(held);
        const durable = await stage(f, await message(f, { references: [f.a.issued] }));
        expect(await dispatch(f, durable.inbox_id)).toMatchObject({ disposition: 'ack', ...held });
        expect(await f.table('inbound_email_quarantine').select('reason')).toEqual([
          { reason: held.reason }, { reason: held.reason },
        ]);
        expect(await f.table('tickets')).toHaveLength(1);
        expect(await f.table('conversations')).toHaveLength(2);
        expect(await f.table(channels)).toHaveLength(2);
        for (const table of [followUps, receipts, 'comments', 'conversation_message_publications']) {
          expect(await f.table(table)).toHaveLength(0);
        }
        await f.assertClosed();
      },
    );

    it('creates a follow-up for a closed follow-up and agrees on evidence across its ancestry', async () => {
      const f = await closedWorld();
      const closedAt = new Date(Date.now() - 48 * hour);
      await f.close(closedAt);
      const first = await message(f, { token: f.a.token });
      await deliver(f, 'legacy', first);
      const firstLink = await f.table(followUps).where({ source_conversation_id: f.a.conversationId }).first();

      const secondRoute = await f.issue(firstLink.destination_conversation_id);
      const firstTicket = () => f.table('tickets').where({ ticket_id: firstLink.destination_ticket_id });
      const sourceTicket = await f.ticket();
      await firstTicket().update({ is_closed: true, status_id: sourceTicket.status_id, closed_at: closedAt });
      const second = await message(f, { token: secondRoute.token, references: [f.a.issued, first.id, secondRoute.issued] });
      await deliver(f, 'durable', second);
      const secondLink = await f.table(followUps).where({ source_conversation_id: secondRoute.conversationId }).first();
      expect(secondLink).toMatchObject({ source_ticket_id: firstLink.destination_ticket_id });
      await f.assertLanded(second.id, secondLink.destination_conversation_id, secondLink.destination_ticket_id);
      expect(await firstTicket().first('is_closed')).toEqual({ is_closed: true });

      const continuation = await message(f, { references: [second.id, f.a.issued, first.id] });
      await deliver(f, 'legacy', continuation);
      await f.assertLanded(continuation.id, secondLink.destination_conversation_id, secondLink.destination_ticket_id);
      const sparse = await message(f, { references: [f.a.issued, second.id] });
      await deliver(f, 'legacy', sparse);
      await f.assertLanded(sparse.id, secondLink.destination_conversation_id, secondLink.destination_ticket_id);

      const original = await message(f, { token: f.a.token });
      await deliver(f, 'legacy', original);
      await f.assertLanded(original.id, firstLink.destination_conversation_id, firstLink.destination_ticket_id);
      await deliver(f, 'legacy', first);
      await deliver(f, 'legacy', second);
      const unrelated = await message(f, { token: f.b.token, references: [f.a.issued, second.id] });
      expect(await processInboundEmailInApp(unrelated.input)).toMatchObject(invalid);
      expect(await f.table(followUps)).toHaveLength(2);
      expect(await f.table('tickets')).toHaveLength(3);
      expect(await f.table('comments')).toHaveLength(5);
      await f.assertClosed();
    });

    it('holds a late source reply when the recorded destination channel is gone', async () => {
      const f = await closedWorld();
      await f.close(new Date(Date.now() - 48 * hour));
      await deliver(f, 'legacy', await message(f, { token: f.a.token }));
      const link = await f.table(followUps).first();
      await f.table(channels).where({ conversation_id: link.destination_conversation_id }).delete();

      const msg = await message(f, { references: [f.a.issued] });
      const row = await stage(f, msg);
      expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', ...held });
      expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', ...held });
      expect(await f.table('inbound_email_quarantine')).toMatchObject([{ reason: held.reason, subject: '' }]);
      expect(await f.table(followUps)).toEqual([link]);
      expect(await f.table('tickets')).toHaveLength(2);
      expect(await f.table('conversations')).toHaveLength(3);
      expect(await f.table('comments')).toHaveLength(1);
      expect(await f.table('comments').where({ ticket_id: f.ticketId })).toHaveLength(0);
      await f.assertClosed();
    });

    it.each(['legacy', 'durable'] as const)('keeps the existing exact-cutoff boundary on the %s path', async (path) => {
      const f = await closedWorld();
      const receivedAt = new Date('2026-12-30T12:00:00Z');
      await f.close(new Date(receivedAt.getTime() - 24 * hour));
      const msg = await message(f, { token: f.a.token, headers: [`Date: ${receivedAt.toUTCString()}`] });
      expect(msg.input.emailData.receivedAt).toBe(receivedAt.toISOString());
      await deliver(f, path, msg);
      await f.assertLanded(msg.id);
      await f.assertReopened();
      expect(await f.table(followUps)).toHaveLength(0);
    });

    it.each(['legacy', 'durable'] as const)('rolls back a late reply and commits quarantine on the %s path', async (path) => {
      const f = await closedWorld();
      await f.close(new Date(Date.now() - 48 * hour));
      for (const [index, [table, condition]] of [[followUps, 'false'], [receipts, 'publication_id IS NULL']].entries()) {
        const msg = await message(f, { token: f.a.token, text: 'PRIVATE-LATE-FAILURE' });
        const row = path === 'durable' ? await stage(f, msg) : undefined;
        await db.raw(`ALTER TABLE ?? ADD CONSTRAINT s32_test_fail
          CHECK (tenant <> '${f.tenant}' OR (${condition})) NOT VALID`, [table]);
        try {
          const result = row ? await dispatch(f, row.inbox_id) : await processInboundEmailInApp(msg.input);
          expect(result).toMatchObject(row ? { disposition: 'ack', ...held } : held);
          const quarantine = await f.table('inbound_email_quarantine');
          expect(quarantine).toHaveLength(index + 1);
          expect(quarantine).toEqual(Array.from({ length: index + 1 },
            () => expect.objectContaining({ reason: held.reason, subject: '' })));
          expect(await f.table(followUps)).toHaveLength(0);
          expect(await f.table('tickets')).toHaveLength(1);
          expect(await f.table('conversations')).toHaveLength(2);
          expect(await f.table(channels)).toHaveLength(2);
          for (const empty of [receipts, 'comments', 'conversation_message_publications', 'conversation_message_events', 'inbound_email_outbox']) {
            expect(await f.table(empty)).toHaveLength(0);
          }
          // After-commit dispatch from a preceding test can finish here.
          expect(harness.publishWorkflow.mock.calls.filter(([event]) => event.payload.tenantId === f.tenant))
            .toHaveLength(0);
          await f.assertClosed();
        } finally {
          await db.raw('ALTER TABLE ?? DROP CONSTRAINT s32_test_fail', [table]);
        }
      }
    });

    it('keeps an acknowledgment closed, and reopens for a reply that is not one', async () => {
      const f = await closedWorld({ inbound_reply_ai_ack_suppression_enabled: true });
      harness.acknowledge.mockResolvedValueOnce({ decision: 'ACK', source: 'ee_ai', attempted: true, reason: 'ai_classified' });
      const thanks = await message(f, { token: f.a.token, text: 'Thanks, got it.' });
      await deliver(f, 'legacy', thanks);
      await f.assertLanded(thanks.id);
      await f.assertClosed();
      expect(f.attempts()).toBe(0);

      const more = await message(f, { token: f.a.token, text: 'It stopped working again.' });
      await deliver(f, 'durable', more);
      await f.assertLanded(more.id);
      await f.assertReopened();
    });

    it('leaves a rate-limited ticket closed', async () => {
      const f = await closedWorld();
      harness.reopenAttempts.set(`alga:inbound-reopen-rl:${f.tenant}:${f.ticketId}`, 3);
      const msg = await message(f, { token: f.a.token });
      await deliver(f, 'legacy', msg);
      await f.assertLanded(msg.id);
      await f.assertClosed();
    });

    it('reopens for an internal sender without an acknowledgment check, recorded as the updating user', async () => {
      const f = await closedWorld({ inbound_reply_ai_ack_suppression_enabled: true });
      const msg = await message(f, { token: f.a.token, from: `${f.actor.userId}@example.test`, text: 'Thanks.' });
      await deliver(f, 'durable', msg);
      await f.assertLanded(msg.id);
      await f.assertReopened(f.actor.userId);
      expect(harness.acknowledge).not.toHaveBeenCalled();
    });

    it.each(['no statuses flagged open', 'no default open status'])('keeps the reply when the board has %s', async (shape) => {
      const f = await closedWorld();
      const open = f.table('statuses').where({ status_id: f.openStatusId });
      // Native falls back to the first ticket status, which here would be a closed one.
      if (shape === 'no statuses flagged open') await open.update({ is_closed: true, is_default: false });
      else await open.update({ is_default: false, order_number: 30 });
      const msg = await message(f, { token: f.a.token });
      await deliver(f, 'legacy', msg);
      await f.assertLanded(msg.id);
      await f.assertClosed();
    });

    it.each(['legacy', 'durable'] as const)('agrees with the conversation about which mail is automated on the %s path', async (path) => {
      const f = await closedWorld();
      // Only the raw message still says this is a delivery report.
      const bounce = await fileReply(f, {
        references: [f.a.issued], from: 'mailer-daemon@vendor.example.test', report: true,
      });
      expect(JSON.stringify(bounce.input.emailData.headers)).not.toContain('multipart/report');
      await deliver(f, path, bounce);
      await f.assertLanded(bounce.id);
      await f.assertClosed();
      expect(await f.table('conversation_message_events')).toHaveLength(0);

      const listed = await message(f, { token: f.a.token, headers: ['List-Id: <parts.vendor.example.test>', 'Precedence: list'] });
      await deliver(f, path, listed);
      await f.assertLanded(listed.id);
      await f.assertReopened();
      expect(await f.table('conversation_message_events').select('origin')).toEqual([{ origin: 'external_reply' }]);
    });

    it('reopens once for concurrent replies, within one conversation and across two', async () => {
      const f = await closedWorld();
      for (const second of [f.a, f.b]) {
        await f.close();
        const before = f.attempts();
        const replies = [await message(f, { token: f.a.token }), await message(f, { token: second.token })];
        expect(await Promise.all(replies.map((reply) => processInboundEmailInApp(reply.input)))).toEqual([enabled, enabled]);
        await f.assertLanded(replies[0].id);
        await f.assertLanded(replies[1].id, second.conversationId);
        expect(await f.ticket()).toMatchObject({ is_closed: false });
        expect(f.attempts()).toBe(before + 1);
      }
      expect(await f.reopenings()).toHaveLength(2);
    });

    it.each(['legacy', 'durable'] as const)('commits neither the message nor the reopen when the transition fails on the %s path', async (path) => {
      const f = await closedWorld();
      const msg = await message(f, { token: f.a.token });
      const row = path === 'durable' ? await stage(f, msg) : undefined;
      // The activity row is written after the ticket update, so both writes precede the failure.
      await db.raw(`ALTER TABLE ticket_audit_logs ADD CONSTRAINT s31_test_fail
        CHECK (tenant <> '${f.tenant}' OR event_type <> 'TICKET_REOPENED') NOT VALID`);
      try {
        if (row) expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'retry' });
        else await expect(processInboundEmailInApp(msg.input)).rejects.toThrow();
        await f.assertClosed();
        expect(await f.table(receipts)).toHaveLength(0);
        expect(await f.table('comments')).toHaveLength(0);
        expect(await f.table('inbound_email_outbox')).toHaveLength(0);
        expect(harness.publishTransition).not.toHaveBeenCalled();
      } finally {
        await db.raw('ALTER TABLE ticket_audit_logs DROP CONSTRAINT s31_test_fail');
      }
      if (row) {
        await f.table('inbound_email_inbox').where({ inbox_id: row.inbox_id }).update({ next_attempt_at: new Date(0) });
        expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', ...enabled });
      } else {
        expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
      }
      await f.assertLanded(msg.id);
      await f.assertReopened();
    });

    describe('acknowledgment check as the mail service runs it', () => {
      type Side = 'customer' | 'vendor';
      type Answer = 'ACK' | 'NOT_ACK' | 'maybe' | 500 | 402 | 'hang';
      const sides = ['customer', 'vendor'] as const;
      const matrix = sides.flatMap((side) => (['legacy', 'durable'] as const).map((path) => [side, path] as const));
      const thanksText = 'Thanks, all good';
      const cueText = 'Thanks, but it broke again.';
      const longText = `The replacement part failed again ${'and the machine will not start '.repeat(8)}today.`;
      let answer: Answer = 'ACK';
      let requests: { body: any; feature?: string }[] = [];
      let abandoned = 0;
      const gateway = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
          requests.push({
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            feature: request.headers['x-alga-ai-feature'] as string,
          });
          if (answer === 'hang') {
            response.on('close', () => { abandoned += 1; });
            return;
          }
          const status = typeof answer === 'number' ? answer : 200;
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(status === 200
            ? { choices: [{ index: 0, message: { role: 'assistant', content: answer } }] }
            : { error: { message: 'PRIVATE-PROVIDER-ERROR', code: status === 402 ? 'out_of_credits' : 'boom' } }));
        });
      });

      beforeAll(async () => {
        await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
        // What the mail service's boot entry calls: the real Enterprise decider.
        registerInboundReplyAcknowledgementRuntime();
      });
      afterAll(async () => {
        gateway.closeAllConnections();
        await new Promise((resolve) => gateway.close(resolve));
      });
      beforeEach(() => {
        harness.realDecider = true;
        answer = 'ACK';
        requests = [];
        abandoned = 0;
        vi.stubEnv('AI_GATEWAY_URL', `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
        vi.stubEnv('AI_GATEWAY_ROLLOUT_ALL', 'true');
        vi.stubEnv('AI_GATEWAY_SERVICE_SECRET', 'test-gateway-secret');
        vi.stubEnv('AI_GATEWAY_BYPASS', 'false');
      });

      async function ackWorld(board: Record<string, unknown> = {}) {
        const f = await closedWorld({ inbound_reply_ai_ack_suppression_enabled: true, ...board });
        await f.table('tenant_addons').insert({ tenant: f.tenant, addon_key: ADD_ONS.AI_ASSISTANT });
        const replyToken = randomUUID();
        await f.table('email_reply_tokens').insert({
          tenant: f.tenant, token: replyToken, ticket_id: f.ticketId, created_at: new Date(),
          expires_at: new Date(Date.now() + 86_400_000),
        });
        // System notes about archiving are not the reply.
        const comments = () => f.table('comments').where({ ticket_id: f.ticketId, is_system_generated: false });
        /** Delivers one reply and asserts that it was saved on the ticket. */
        const reply = async (side: Side, path: 'legacy' | 'durable', draft: Draft) => {
          const msg = await message(f, { token: side === 'vendor' ? f.a.token : replyToken, ...draft });
          const before = (await comments()).length;
          const expected = { outcome: side === 'vendor' ? 'conversation_accepted' : 'replied' };
          if (path === 'legacy') {
            expect(await processInboundEmailInApp(msg.input)).toMatchObject(expected);
          } else {
            const row = await stage(f, msg);
            expect(await dispatch(f, row.inbox_id)).toMatchObject({ disposition: 'ack', ...expected });
          }
          expect(await comments()).toHaveLength(before + 1);
        };
        return { ...f, reply };
      }
      const recorded = async (f: Closed) => (await f.reopenings())[0].details.acknowledgement_check;

      it.each(matrix)('keeps a thanks-only %s reply closed on the %s path', async (side, path) => {
        const f = await ackWorld();
        await f.reply(side, path, { text: thanksText });
        await f.assertClosed();
        expect(requests).toHaveLength(1);
      });

      it.each(matrix)('reopens when the model says a short %s reply is not one, on the %s path', async (side, path) => {
        answer = 'NOT_ACK';
        const f = await ackWorld();
        await f.reply(side, path, { text: cueText });
        await f.assertReopened();
        expect(requests).toHaveLength(1);
        expect(await recorded(f)).toEqual({ decision: 'NOT_ACK', reason: 'ai_classified', attempted: true });
      });

      it.each(matrix)('reopens a long substantive %s reply without an AI call on the %s path', async (side, path) => {
        const f = await ackWorld();
        await f.reply(side, path, { text: longText });
        await f.assertReopened();
        expect(requests).toHaveLength(0);
        expect(await recorded(f)).toEqual({ decision: 'NOT_ACK', reason: 'message_not_candidate', attempted: false });
      });

      // Not a bare "Thanks": the native reply parser reads that alone as a sign-off and drops the message.
      it.each(matrix)('makes no AI call for a %s thank-you with the check off, on the %s path', async (side, path) => {
        const f = await ackWorld({ inbound_reply_ai_ack_suppression_enabled: false });
        await f.reply(side, path, { text: 'OK, thanks' });
        await f.assertReopened();
        expect(requests).toHaveLength(0);
        expect((await f.reopenings())[0].details).not.toHaveProperty('acknowledgement_check');
      });

      it.each<[string, Answer, string]>([
        ['provider 500', 500, 'ai_failed'],
        ['provider 402', 402, 'ai_failed'],
        ['invalid output', 'maybe', 'ai_invalid_output'],
        ['a hang past the limit', 'hang', 'ai_timed_out'],
      ])(
        'saves the reply, reopens once and records the reason after %s', async (_label, failure, reason) => {
          answer = failure;
          const warn = vi.spyOn(console, 'warn');
          // One ticket per side and path, so that each reopens from closed.
          await Promise.all(matrix.map(async ([side, path]) => {
            const f = await ackWorld();
            await f.reply(side, path, { text: 'Thanks PRIVATE-REPLY-TEXT' });
            await f.assertReopened();
            const check = await recorded(f);
            expect(check).toEqual({ decision: 'NOT_ACK', reason, attempted: true });
            expect(warn.mock.calls).toContainEqual([
              expect.stringContaining('could not decide'), expect.objectContaining({ ticketId: f.ticketId, reason }),
            ]);
          }));
          // One request per reply: provider retries are off.
          expect(requests).toHaveLength(matrix.length);
          // A hung request is aborted, not left running behind the answer.
          if (failure === 'hang') await vi.waitFor(() => expect(abandoned).toBe(matrix.length));
          const undecided = warn.mock.calls.filter(([text]) => String(text).includes('could not decide'));
          expect(JSON.stringify(undecided)).not.toMatch(/PRIVATE-REPLY-TEXT|PRIVATE-PROVIDER-ERROR|@vendor/);
        });

      it.each(matrix)('sends only the subject and cleaned %s reply on the %s path', async (side, path) => {
        const f = await ackWorld();
        await f.reply(side, path, {
          text: `${thanksText}\r\n\r\nOn Mon, Dec 28, 2026 at 1:00 PM Support <support@example.test> wrote:\r\n> PRIVATE-QUOTED-HISTORY`,
        });
        expect(requests).toHaveLength(1);
        expect(requests[0].feature).toBe('email-reply-ack');
        expect(requests[0].body).toMatchObject({ temperature: 0, max_tokens: 8 });
        expect(requests[0].body.messages).toEqual([
          { role: 'system', content: expect.stringContaining('Return exactly one token: ACK or NOT_ACK.') },
          { role: 'user', content: `Subject: Re: [Ticket #1234]\nReply: ${thanksText}` },
        ]);
        expect(JSON.stringify(requests[0].body)).not.toMatch(/tc1:|PRIVATE-QUOTED-HISTORY|@example|@vendor/);
      });

      describe('a reply on a bundled child with a closed master', () => {
        const paths = ['legacy', 'durable'] as const;

        async function bundle(input: {
          board?: Record<string, unknown>; childOpen?: boolean; masterOpen?: boolean; reopenOnChildReply?: boolean;
        } = {}) {
          const f = await ackWorld(input.board);
          // The master sits on a board with the check off: the replied-to ticket's board decides.
          const masterBoardId = randomUUID();
          const masterOpenId = randomUUID();
          const masterClosedId = randomUUID();
          const masterId = randomUUID();
          await f.table('boards').insert({ tenant: f.tenant, board_id: masterBoardId, board_name: 'Master' });
          const status = { tenant: f.tenant, board_id: masterBoardId, status_type: 'ticket', created_by: f.actor.userId };
          // The shared reopen picks the tenant's first default open status, so these rank last.
          await f.table('statuses').insert([
            { ...status, status_id: masterOpenId, name: 'Master open', is_closed: false, is_default: false, order_number: 30 },
            { ...status, status_id: masterClosedId, name: 'Master closed', is_closed: true, is_default: false, order_number: 40 },
          ]);
          const child = await f.table('tickets').where({ ticket_id: f.ticketId }).first('client_id', 'priority_id');
          await f.table('tickets').insert({
            tenant: f.tenant, ticket_id: masterId, ticket_number: masterId.slice(0, 12), title: 'Master',
            client_id: child.client_id, priority_id: child.priority_id, board_id: masterBoardId,
            entered_by: f.actor.userId, status_id: input.masterOpen ? masterOpenId : masterClosedId,
            is_closed: !input.masterOpen, closed_at: input.masterOpen ? null : new Date(),
          });
          await f.table('ticket_bundle_settings').insert({
            tenant: f.tenant, master_ticket_id: masterId, reopen_on_child_reply: input.reopenOnChildReply ?? true,
          });
          await f.table('tickets').where({ ticket_id: f.ticketId }).update({
            master_ticket_id: masterId,
            ...(input.childOpen === false ? {} : { status_id: f.openStatusId, is_closed: false, closed_at: null }),
          });
          const masterClosed = async () => Boolean(
            (await f.table('tickets').where({ ticket_id: masterId }).first('is_closed')).is_closed,
          );
          const masterActivity = () => f.table('ticket_audit_logs')
            .where({ ticket_id: masterId, event_type: 'TICKET_BUNDLE_REOPENED' });
          return { ...f, masterClosed, masterActivity };
        }

        it.each(paths)('leaves the master closed for a thanks-only reply on the %s path', async (path) => {
          const f = await bundle();
          await f.reply('customer', path, { text: thanksText });
          expect(await f.masterClosed()).toBe(true);
          expect(requests).toHaveLength(1);
        });

        it.each(paths)('keeps child and master closed with one AI call on the %s path', async (path) => {
          const f = await bundle({ childOpen: false });
          await f.reply('customer', path, { text: thanksText });
          await f.assertClosed();
          expect(await f.masterClosed()).toBe(true);
          expect(requests).toHaveLength(1);
        });

        it.each(paths)('reopens child and master with one AI call on the %s path', async (path) => {
          answer = 'NOT_ACK';
          const f = await bundle({ childOpen: false });
          await f.reply('customer', path, { text: cueText });
          await f.assertReopened();
          expect(await f.masterClosed()).toBe(false);
          expect(requests).toHaveLength(1);
        });

        it.each<[string, Answer, string, string, number]>([
          ['a substantive reply', 'NOT_ACK', cueText, 'ai_classified', 1],
          ['a long reply', 'ACK', longText, 'message_not_candidate', 0],
          ['a failed check', 500, thanksText, 'ai_failed', 1],
        ])('reopens the master for %s', async (_label, result, text, reason, calls) => {
          for (const path of paths) {
            answer = result;
            requests = [];
            const f = await bundle();
            await f.reply('customer', path, { text });
            expect(await f.masterClosed()).toBe(false);
            expect((await f.masterActivity())[0].details.acknowledgement_check).toMatchObject({ reason });
            expect(requests).toHaveLength(calls);
          }
        });

        it.each<[string, Parameters<typeof bundle>[0], Draft | 'internal', boolean]>([
          ['the check is off', { board: { inbound_reply_ai_ack_suppression_enabled: false } }, {}, false],
          ['the board reopen option is off', { board: { inbound_reply_reopen_enabled: false } }, {}, false],
          ['the mail is automated', {}, { headers: ['Auto-Submitted: auto-replied'] }, false],
          ['the sender is internal', {}, 'internal', false],
          ['the bundle does not reopen on child replies', { reopenOnChildReply: false }, {}, true],
          ['the master is already open', { masterOpen: true }, {}, false],
        ])('makes no AI call when %s', async (_label, setup, draft, staysClosed) => {
          const f = await bundle(setup);
          await f.reply('customer', 'durable', {
            text: thanksText, ...(draft === 'internal' ? { from: `${f.actor.userId}@example.test` } : draft),
          });
          expect(await f.masterClosed()).toBe(staysClosed);
          expect(requests).toHaveLength(0);
        });
      });
    });

    /** The T026 delivery, followed by the durable path's artifact jobs. */
    const deliverWithFiles = async (f: Closed, path: 'legacy' | 'durable', msg: Awaited<ReturnType<typeof fileReply>>) => {
      const row = await deliver(f, path, msg);
      if (row) await drain(f, row.inbox_id);
    };

    it.each(['legacy', 'durable'] as const)('puts a late reply file on the follow-up message only, once, on the %s path', async (path) => {
      const f = await closedWorld();
      await f.close(new Date(Date.now() - 48 * hour));
      const msg = await fileReply(f, {
        references: [f.a.issued], attachments: [{ name: 'late.txt', type: 'text/plain', body: 'late' }],
      });
      await deliverWithFiles(f, path, msg);
      const link = await f.table(followUps).first();
      expect(link).toMatchObject({ source_conversation_id: f.a.conversationId, source_ticket_id: f.ticketId });
      await f.assertLanded(msg.id, link.destination_conversation_id, link.destination_ticket_id);

      const assertFiledOnce = async () => {
        const { receipt, comment, names } = await recorded(f, msg.id);
        expect(receipt.conversation_id).toBe(link.destination_conversation_id);
        expect(names).toEqual(['late.txt']);
        // No notice of a missing file, stored or shown.
        expect(comment.metadata).toEqual({ email: { from: 'colleague@vendor.example.test' } });
        const owner = { ...f.owner, ownerId: link.destination_ticket_id };
        const detail = await readTicketConversation(db, f.actor, owner as never, link.destination_conversation_id);
        const view = await viewTicketConversation(db, f.actor, detail!);
        expect(view.messages.find((message) => message.comment_id === comment.comment_id)?.missingFiles).toEqual([]);
        expect(await f.table('conversation_files').select('conversation_id'))
          .toEqual([{ conversation_id: link.destination_conversation_id }]);
        expect(harness.objects.size).toBe(1);
        expect(await f.table('comments').where({ ticket_id: f.ticketId })).toHaveLength(0);
        await expectNoTicketArtifacts(f, 1);
      };
      await assertFiledOnce();

      await deliverWithFiles(f, path, msg);
      await deliverWithFiles(f, path === 'legacy' ? 'durable' : 'legacy', msg);
      await assertFiledOnce();
      expect(await f.table(followUps)).toEqual([link]);
      expect(await f.table('tickets')).toHaveLength(2);
      expect(await f.table(receipts)).toHaveLength(1);
      await f.assertClosed();
    });

    /** Closed for 48 hours against the board's 24, with both options on. */
    const lateWorld = async () => {
      const f = await closedWorld();
      await f.close(new Date(Date.now() - 48 * hour));
      // Someone to tell, should a reply ask for attention.
      await f.table('tickets').where({ ticket_id: f.ticketId }).update({ assigned_to: f.actor.userId });
      await f.table('conversations').update({ status: 'done' });
      return f;
    };
    type LateDraft = Partial<Parameters<typeof fileReply>[1]>;
    const bounce = (f: Closed, route: { issued: string }, draft: LateDraft) =>
      fileReply(f, { references: [route.issued], from: 'mailer-daemon@vendor.example.test', ...draft });

    /** Everything automatic mail must leave alone. */
    const untouched = async (f: Closed) => ({
      tickets: await f.table('tickets').orderBy('ticket_id'),
      followUps: await f.table(followUps).orderBy('source_conversation_id'),
      conversations: await f.table('conversations').select('conversation_id', 'status').orderBy('conversation_id'),
      events: await f.table('conversation_message_events').select('comment_id').orderBy('comment_id'),
      deliveries: await f.table('conversation_notification_deliveries'),
      notifications: await f.table('internal_notifications'),
      correspondents: await f.table(correspondents).select('conversation_id', 'email_address')
        .orderBy(['conversation_id', 'email_address']),
      reopenings: await f.reopenings(),
      attempts: f.attempts(),
    });

    const assertRecordedQuietly = async (f: Closed, path: 'legacy' | 'durable',
      msg: Awaited<ReturnType<typeof fileReply>>, conversationId: string, ticketId: Closed['ticketId']) => {
      const before = await untouched(f);
      await deliverWithFiles(f, path, msg);
      await f.assertLanded(msg.id, conversationId, ticketId);
      const { comment, receipt } = await recorded(f, msg.id);
      expect(comment.metadata).toEqual({ email: { from: 'mailer-daemon@vendor.example.test', automated: true } });
      expect(receipt.reply_addresses).toEqual([]);
      expect(await untouched(f)).toEqual(before);
    };

    describe.each(['legacy', 'durable'] as const)('late mail on the %s path', (path) => {
      const outOfOffice = ['Auto-Submitted: auto-replied'];
      const listHeaders = ['List-Id: <parts.vendor.example.test>', 'Precedence: list'];

      it.each<[string, LateDraft]>([
        ['a bounce with a null Return-Path', { headers: ['Return-Path: <>'] }],
        ['a delivery report visible only in the raw message', { report: true }],
        ['an out-of-office reply', { headers: outOfOffice }],
        ['an out-of-office reply with list headers', { headers: [...outOfOffice, ...listHeaders] }],
      ])('records %s quietly and creates no ticket', async (_label, draft) => {
        const f = await lateWorld();
        await assertRecordedQuietly(f, path, await bounce(f, f.a, draft), f.a.conversationId, f.ticketId);
        expect(await f.table('tickets')).toHaveLength(1);
        expect(await f.table(followUps)).toHaveLength(0);
        await f.assertClosed();
      });

      it.each<[string, string[]]>([
        ['a person', []],
        ['a person with only list headers', listHeaders],
      ])('opens exactly one follow-up for %s', async (_label, headers) => {
        const f = await lateWorld();
        const msg = await fileReply(f, { references: [f.a.issued], headers });
        await deliverWithFiles(f, path, msg);
        await deliverWithFiles(f, path, msg);
        const links = await f.table(followUps);
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({ source_ticket_id: f.ticketId, source_conversation_id: f.a.conversationId });
        await f.assertLanded(msg.id, links[0].destination_conversation_id, links[0].destination_ticket_id);
        expect(await f.table('tickets')).toHaveLength(2);
        expect(await f.table('conversation_message_events').select('origin')).toEqual([{ origin: 'external_reply' }]);
        await f.assertClosed();
      });

      it('records a bounce in the source conversation when a follow-up already exists', async () => {
        const f = await lateWorld();
        await deliverWithFiles(f, path, await fileReply(f, { references: [f.a.issued] }));
        const link = await f.table(followUps).first();
        await f.table('conversations').where({ conversation_id: link.destination_conversation_id })
          .update({ status: 'done' });
        const followUp = async () => ({
          comments: await f.table('comments').where({ ticket_id: link.destination_ticket_id }),
          channel: await f.table(channels).where({ conversation_id: link.destination_conversation_id }).first(),
        });
        const before = await followUp();
        expect(before.comments).toHaveLength(1);

        const msg = await bounce(f, f.a, { headers: outOfOffice });
        await assertRecordedQuietly(f, path, msg, f.a.conversationId, f.ticketId);
        expect(await followUp()).toEqual(before);
        expect(await f.table('tickets')).toHaveLength(2);
        await f.assertClosed();
      });

      it('records a bounce answering a closed follow-up there, without a further ticket', async () => {
        const f = await lateWorld();
        await deliverWithFiles(f, path, await fileReply(f, { references: [f.a.issued] }));
        const link = await f.table(followUps).first();
        const route = await f.issue(link.destination_conversation_id);
        const source = await f.ticket();
        await f.table('tickets').where({ ticket_id: link.destination_ticket_id }).update({
          is_closed: true, status_id: source.status_id, closed_at: new Date(Date.now() - 48 * hour),
        });

        const msg = await bounce(f, route, { headers: ['Return-Path: <>'] });
        await assertRecordedQuietly(f, path, msg, link.destination_conversation_id, link.destination_ticket_id);
        expect(await f.table('tickets')).toHaveLength(2);
        expect(await f.table(followUps)).toEqual([link]);
        await f.assertClosed();
      });

      it('leaves the follow-up to a person who replies after a bounce, even when the bounce is redelivered', async () => {
        const f = await lateWorld();
        const other = path === 'legacy' ? 'durable' : 'legacy';
        const first = await bounce(f, f.a, { headers: ['Return-Path: <>'] });
        await deliverWithFiles(f, path, first);
        expect(await f.table(followUps)).toHaveLength(0);

        const person = await fileReply(f, { references: [f.a.issued] });
        await deliverWithFiles(f, path, person);
        await deliverWithFiles(f, other, first);

        const links = await f.table(followUps);
        expect(links).toHaveLength(1);
        await f.assertLanded(person.id, links[0].destination_conversation_id, links[0].destination_ticket_id);
        await f.assertLanded(first.id);
        expect(await f.table('comments').where({ ticket_id: links[0].destination_ticket_id })).toHaveLength(1);
        expect(await f.table('tickets')).toHaveLength(2);
        expect(await f.table(receipts)).toHaveLength(2);
        await f.assertClosed();
      });
    });
  });

  describe('S28 held reply sources', () => {
    const heldTable = 'email_conversation_held_sources';
    const quarantine = 'inbound_email_quarantine';
    const prefix = (tenant: string) => `email-conversation-held/${tenant}/`;
    const digestOf = (body: Buffer) => createHash('sha256').update(body).digest('hex');
    type World = Awaited<ReturnType<typeof world>>;
    type Message = Awaited<ReturnType<typeof message>>;
    const heldKeys = (f: { tenant: string }) => [...harness.sources.keys()].filter((key) => key.startsWith(prefix(f.tenant)));

    async function administrator(f: World, userType: 'internal' | 'client' = 'internal') {
      const user_id = randomUUID();
      const role_id = randomUUID();
      const permission_id = randomUUID();
      const client = userType === 'client';
      await db('users').insert({ tenant: f.tenant, user_id, username: user_id, email: `${user_id}@example.test`, hashed_password: 'x', user_type: userType });
      await db('roles').insert({ tenant: f.tenant, role_id, role_name: `Settings ${role_id}`, msp: !client, client });
      const where = { tenant: f.tenant, resource: 'ticket_settings', action: 'update' };
      const existing = await db('permissions').where(where).first('permission_id');
      if (!existing) await db('permissions').insert({ ...where, permission_id, msp: true, client: true });
      await db('role_permissions').insert({ tenant: f.tenant, role_id, permission_id: existing?.permission_id ?? permission_id });
      await db('user_roles').insert({ tenant: f.tenant, user_id, role_id });
      return { tenant: f.tenant, user_id, user_type: userType } as Parameters<typeof readHeldReplySource>[1];
    }

    async function deliver(f: World, msg: Message, path: 'legacy' | 'durable') {
      if (path === 'legacy') return processInboundEmailInApp(msg.input);
      return dispatch(f, (await stage(f, msg)).inbox_id);
    }

    const refusals = {
      conversation_reply_evidence_invalid: {
        authenticated: true,
        send: (f: World) => message(f, { token: f.a.token, references: [f.b.issued] }),
      },
      conversation_reply_sender_unauthenticated: {
        authenticated: false,
        send: (f: World) => message(f, { token: f.a.token, authenticated: false }),
      },
      conversation_reply_identity_conflict: {
        authenticated: true,
        send: async (f: World) => {
          const accepted = await message(f, { token: f.a.token });
          expect(await processInboundEmailInApp(accepted.input)).toEqual(enabled);
          return message(f, { id: accepted.id, token: f.a.token, text: 'Different content under the same identity' });
        },
      },
    } as const;

    /** One held record, its stored bytes and digest, and evidence free of raw tokens. */
    async function expectHeld(f: World, msg: Message, reason: string, authenticated: boolean) {
      const records = await f.table(quarantine);
      expect(records).toEqual([expect.objectContaining({ reason, status: 'open', subject: '' })]);
      const rows = await f.table(heldTable);
      expect(rows).toEqual([expect.objectContaining({
        quarantine_id: records[0].id, provider_id: f.sender.providerId, reason, sender_authenticated: authenticated,
        source_sha256: digestOf(msg.rawMime), purged_at: null, resolution: null,
      })]);
      const [row] = rows;
      expect(row.object_key.startsWith(prefix(f.tenant))).toBe(true);
      expect(harness.sources.get(row.object_key)).toEqual(msg.rawMime);
      expect(Number(row.source_size_bytes)).toBe(msg.rawMime.length);
      expect(row.expires_at.getTime() - row.held_at.getTime()).toBe(HELD_REPLY_SOURCE_RETENTION_DAYS * 86_400_000);
      expect(JSON.stringify(row.evidence)).not.toContain('tc1:');
      expect(row.evidence).toMatchObject({
        receiving_address: f.address, mailbox_ids: [f.sender.mailboxId], sender_address: 'colleague@vendor.example.test',
      });
      expect(await f.table('file_upload_sessions')).toEqual([]);
      expect(await f.table('file_upload_session_files')).toEqual([]);
      return row;
    }

    describe.each(['legacy', 'durable'] as const)('%s path', (path) => {
      it.each(Object.keys(refusals) as Array<keyof typeof refusals>)('keeps the original message for %s', async (reason) => {
        const f = await world();
        const msg = await refusals[reason].send(f);
        expect(await deliver(f, msg, path)).toMatchObject({ outcome: 'quarantined', reason });
        const row = await expectHeld(f, msg, reason, refusals[reason].authenticated);
        expect(row.evidence.candidates.map((candidate: { conversation_id: string }) => candidate.conversation_id))
          .toContain(f.a.conversationId);
        expect(await readHeldReplySource(db, await administrator(f), row.quarantine_id))
          .toMatchObject({ status: 'available', source: msg.rawMime, sha256: digestOf(msg.rawMime) });
      });
    });

    it.each([
      ['microsoft', 'legacy'], ['microsoft', 'durable'], ['google', 'durable'],
    ] as const)('keeps a %s source on the %s path', async (provider, path) => {
      const f = await world();
      await f.table('email_providers').where({ id: f.sender.providerId }).update({ provider_type: provider });
      const msg = await message(f, { token: f.a.token, references: [f.b.issued] });
      msg.input.emailData.provider = provider;
      if (path === 'legacy') {
        expect(await processInboundEmailInApp(msg.input)).toMatchObject(invalid);
      } else {
        const row = await stage(f, msg);
        expect(await dispatch(f, row.inbox_id)).toMatchObject(invalid);
      }
      expect(await f.table(heldTable)).toEqual([expect.objectContaining({ source_sha256: digestOf(msg.rawMime) })]);
      expect(harness.sources.get((await f.table(heldTable).first()).object_key)).toEqual(msg.rawMime);
    });

    it('downloads the raw message for legacy Gmail, which carries neither bytes nor digest', async () => {
      const f = await world();
      await f.table('email_providers').where({ id: f.sender.providerId }).update({ provider_type: 'google' });
      const msg = await message(f, { token: f.a.token, authenticated: false, provider: 'google' });
      delete msg.input.emailData.rawMimeBase64;
      delete msg.input.emailData.sourceSha256;

      // Without the download there is nothing to keep, so the message is not acknowledged.
      await expect(processInboundEmailInApp(msg.input, {
        loadSourceMime: async () => { throw new Error('gmail unavailable'); },
      })).rejects.toMatchObject({ name: 'InboundRetryLaterError' });
      expect(await f.table(quarantine)).toEqual([]);

      const loadSourceMime = vi.fn(async () => msg.rawMime);
      expect(await processInboundEmailInApp(msg.input, { loadSourceMime }))
        .toMatchObject({ outcome: 'quarantined', reason: 'conversation_reply_sender_unauthenticated' });
      expect(loadSourceMime).toHaveBeenCalledOnce();
      await expectHeld(f, msg, 'conversation_reply_sender_unauthenticated', false);
      expect(await processInboundEmailInApp(msg.input, { loadSourceMime })).toMatchObject({ outcome: 'quarantined' });
      expect(loadSourceMime).toHaveBeenCalledOnce();
    });

    it('keeps nothing for unserved, native or capped quarantines', async () => {
      const f = await world();
      const nothingHeld = async () => {
        expect(await f.table(heldTable)).toEqual([]);
        expect(heldKeys(f)).toEqual([]);
        expect(await f.table('file_upload_sessions')).toEqual([]);
      };

      vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
      invalidateCapability('ticket-conversations');
      expect(await processInboundEmailInApp((await message(f, { token: f.a.token })).input))
        .toMatchObject({ outcome: 'quarantined', reason: 'conversation_reply_unserved' });
      vi.unstubAllEnvs();
      invalidateCapability('ticket-conversations');
      await nothingHeld();

      // A native reply token that lands on a named conversation's thread is the native path's refusal.
      const accepted = await message(f, { token: f.a.token });
      expect(await processInboundEmailInApp(accepted.input)).toEqual(enabled);
      const comment = await f.table('comments').first('comment_id');
      const nativeToken = `tok-${randomUUID()}`;
      await f.table('email_reply_tokens').insert({
        tenant: f.tenant, token: nativeToken, ticket_id: f.ticketId, comment_id: comment.comment_id, entity_type: 'ticket',
        recipient_email: 'colleague@vendor.example.test', expires_at: new Date(Date.now() + 86_400_000),
      });
      expect(await processInboundEmailInApp((await message(f, { token: nativeToken })).input))
        .toMatchObject({ outcome: 'quarantined', reason: 'reply_to_named_conversation' });
      await nothingHeld();

      const held = await f.table(quarantine);
      const filler = Array.from({ length: QUARANTINE_DAILY_ROW_CAP_PER_MAILBOX - held.length }, (_, index) => ({
        ...held[0], id: randomUUID(), message_id_hash: createHash('sha256').update(`cap-${index}`).digest('hex'),
        quarantined_at: new Date(),
      }));
      await f.table(quarantine).insert(filler);
      expect(await processInboundEmailInApp((await message(f, { token: f.a.token, references: [f.b.issued] })).input))
        .toMatchObject(invalid);
      expect(await f.table(quarantine)).toHaveLength(QUARANTINE_DAILY_ROW_CAP_PER_MAILBOX);
      await nothingHeld();
    });

    it('keeps the first source once across redelivery and never restores a purged one', async () => {
      const f = await world();
      const notify = vi.fn(async () => {});
      registerInboundQuarantineNotifier(notify);
      try {
        const msg = await message(f, { token: f.a.token, authenticated: false });
        const changed = await message(f, { id: msg.id, token: f.b.token, authenticated: false, text: 'Second copy' });
        await Promise.all([processInboundEmailInApp(msg.input), processInboundEmailInApp(msg.input)]);
        const row = await f.table(heldTable).first();
        for (const delivery of [msg, changed]) await processInboundEmailInApp(delivery.input);
        expect(await dispatch(f, (await stage(f, changed)).inbox_id)).toMatchObject({ outcome: 'quarantined' });
        expect(await f.table(quarantine)).toHaveLength(1);
        expect(await f.table(heldTable)).toEqual([row]);
        expect(heldKeys(f)).toEqual([row.object_key]);
        expect(harness.sources.get(row.object_key)).toEqual(msg.rawMime);
        expect(notify).toHaveBeenCalledOnce();

        await f.table(heldTable).update({ expires_at: new Date(0) });
        await purgeHeldReplySources(db, f.tenant);
        await processInboundEmailInApp(msg.input);
        expect(await f.table(heldTable)).toEqual([expect.objectContaining({ purged_at: expect.any(Date) })]);
        expect(heldKeys(f)).toEqual([]);
        expect(notify).toHaveBeenCalledOnce();
      } finally {
        clearInboundQuarantineNotifier();
      }
    });

    it('records which message is held when a forged copy shares a Message-ID with a later one', async () => {
      const f = await world();
      const forged = await message(f, { token: f.a.token, authenticated: false, text: 'Forged' });
      expect(await processInboundEmailInApp(forged.input)).toMatchObject({ reason: 'conversation_reply_sender_unauthenticated' });

      // A later genuine reply that is itself refused is acknowledged, and only the forged bytes are kept.
      const refused = await message(f, { id: forged.id, token: f.a.token, references: [f.b.issued], text: 'Genuine' });
      expect(await processInboundEmailInApp(refused.input)).toMatchObject(invalid);
      expect(await f.table(quarantine)).toEqual([expect.objectContaining({ reason: 'conversation_reply_sender_unauthenticated' })]);
      expect(harness.sources.get((await f.table(heldTable).first()).object_key)).toEqual(forged.rawMime);

      // A later genuine reply that matches is not blocked: the quarantine record claims no receipt.
      const genuine = await message(f, { id: forged.id, token: f.a.token, text: 'Genuine' });
      expect(await processInboundEmailInApp(genuine.input)).toEqual(enabled);
      expect(await f.table(receipts)).toHaveLength(1);
      expect(await f.table(heldTable)).toHaveLength(1);
    });

    it.each(['open', 'dismissed'] as const)('attaches a source to an existing %s record only while it is open', async (status) => {
      const f = await world();
      const msg = await message(f, { token: f.a.token, authenticated: false });
      vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
      invalidateCapability('ticket-conversations');
      expect(await processInboundEmailInApp(msg.input)).toMatchObject({ reason: 'conversation_reply_unserved' });
      vi.unstubAllEnvs();
      invalidateCapability('ticket-conversations');
      await f.table(quarantine).update({ status });

      expect(await processInboundEmailInApp(msg.input)).toMatchObject({ reason: 'conversation_reply_sender_unauthenticated' });
      // The existing record keeps its own reason; the held row carries the matcher's.
      expect(await f.table(quarantine)).toEqual([expect.objectContaining({ reason: 'conversation_reply_unserved', status })]);
      expect(await f.table(heldTable)).toEqual(status === 'open'
        ? [expect.objectContaining({ reason: 'conversation_reply_sender_unauthenticated', sender_authenticated: false })]
        : []);
      expect(heldKeys(f)).toHaveLength(status === 'open' ? 1 : 0);
    });

    describe.each(['legacy', 'durable'] as const)('%s path failures', (path) => {
      it.each(['storage', 'database'] as const)('retries after a %s failure without acknowledging', async (failure) => {
        const f = await world();
        const msg = await message(f, { token: f.a.token, references: [f.b.issued] });
        const row = path === 'durable' ? await stage(f, msg) : undefined;
        const attempt = () => row ? dispatch(f, row.inbox_id) : processInboundEmailInApp(msg.input);
        if (failure === 'storage') harness.storageFail.upload = true;
        else await db.raw(`ALTER TABLE ${heldTable} ADD CONSTRAINT s28_test_fail CHECK (tenant <> '${f.tenant}')`);
        try {
          if (row) expect(await attempt()).toMatchObject({ disposition: 'retry' });
          else await expect(attempt()).rejects.toMatchObject({ name: 'InboundRetryLaterError' });
          expect(await f.table(quarantine)).toEqual([]);
          expect(await f.table(heldTable)).toEqual([]);
          // Whatever reached storage is still claimed for removal.
          const claimed = (await f.table('file_upload_session_files')).map((claim: { storage_path: string }) => claim.storage_path);
          expect(claimed).toHaveLength(1);
          expect(heldKeys(f).filter((key) => !claimed.includes(key))).toEqual([]);
        } finally {
          harness.storageFail.upload = false;
          if (failure === 'database') await db.raw(`ALTER TABLE ${heldTable} DROP CONSTRAINT s28_test_fail`);
        }
        if (row) await f.table('inbound_email_inbox').where({ inbox_id: row.inbox_id }).update({ next_attempt_at: new Date(0) });
        expect(await attempt()).toMatchObject(invalid);
        const [held] = await f.table(heldTable);
        expect(harness.sources.get(held.object_key)).toEqual(msg.rawMime);

        await f.table('file_upload_sessions').update({ expires_at: new Date(0) });
        await recoverFileUploads(db, f.tenant);
        expect(heldKeys(f)).toEqual([held.object_key]);
        expect(await f.table('file_upload_session_files')).toEqual([]);
      });
    });

    it('leaves no untracked object when the surrounding transaction rolls back', async () => {
      const f = await world();
      const msg = await message(f, { token: f.a.token, references: [f.b.issued] });
      await expect(db.transaction(async (trx) => {
        expect(await processInboundEmailInApp(msg.input, {
          durableExecution: { mode: 'enforce', trx, inboxId: randomUUID() },
        })).toMatchObject(invalid);
        throw new Error('rolled back');
      })).rejects.toThrow('rolled back');
      expect(await f.table(quarantine)).toEqual([]);
      expect(await f.table(heldTable)).toEqual([]);
      const [orphan] = heldKeys(f);
      expect(await f.table('file_upload_session_files')).toEqual([expect.objectContaining({ storage_path: orphan })]);

      await recoverFileUploads(db, f.tenant);
      expect(heldKeys(f)).toEqual([orphan]); // the claim outlasts a live upload
      await f.table('file_upload_sessions').update({ expires_at: new Date(0) });
      await recoverFileUploads(db, f.tenant);
      expect(heldKeys(f)).toEqual([]);
      expect(await f.table('file_upload_session_files')).toEqual([]);
    });

    it('lets only an MSP ticket-settings administrator of the same tenant read a verified source', async () => {
      const f = await world();
      const msg = await message(f, { token: f.a.token, authenticated: false });
      await processInboundEmailInApp(msg.input);
      const row = await f.table(heldTable).first();
      const admin = await administrator(f);
      expect(await readHeldReplySource(db, admin, row.quarantine_id)).toMatchObject({
        status: 'available', source: msg.rawMime,
        held: { reason: 'conversation_reply_sender_unauthenticated', senderAuthenticated: false },
      });

      const forbidden = { code: 'EMAIL_HELD_SOURCE_FORBIDDEN' };
      const technician = { tenant: f.tenant, user_id: f.actor.userId, user_type: 'internal' } as typeof admin;
      await expect(readHeldReplySource(db, technician, row.quarantine_id)).rejects.toMatchObject(forbidden);
      await expect(readHeldReplySource(db, await administrator(f, 'client'), row.quarantine_id)).rejects.toMatchObject(forbidden);

      const other = await world();
      const stranger = await administrator(other);
      expect(await readHeldReplySource(db, stranger, row.quarantine_id)).toEqual({ status: 'not_held' });
      // Claiming the victim's tenant does not borrow its permissions.
      await expect(readHeldReplySource(db, { ...stranger, tenant: f.tenant }, row.quarantine_id)).rejects.toMatchObject(forbidden);

      harness.sources.set(row.object_key, Buffer.from('tampered'));
      await expect(readHeldReplySource(db, admin, row.quarantine_id)).rejects.toMatchObject({ code: 'EMAIL_HELD_SOURCE_CORRUPT' });
    });

    describe('T025 held reply resolution', () => {
      async function resolutionActions(f: World, quarantineId: string) {
        // The administrator also has access to the destination ticket.
        const admin = await administrator(f);
        const ticketRole = await f.table('user_roles').where({ user_id: f.actor.userId }).first('role_id');
        await f.table('user_roles').insert({ tenant: f.tenant, user_id: admin.user_id, role_id: ticketRole.role_id });
        const asAdmin = <T>(action: () => Promise<T>) => runWithApiKeyUser(admin as Parameters<typeof runWithApiKeyUser>[0], action);
        return {
          admin, ticketRole,
          release: (destination = f.b.conversationId) => asAdmin(() => releaseHeldReply(quarantineId, destination)),
          dismiss: () => asAdmin(() => dismissHeldReply(quarantineId)),
        };
      }

      async function setup(authenticated = true) {
        const f = await world();
        const msg = await fileReply(f, {
          references: authenticated ? [f.a.issued, f.b.issued] : [f.a.issued], authenticated,
          attachments: [{ name: 'parts.txt', type: 'text/plain', body: 'Parts arrive Tuesday.' }],
        });
        expect(await deliver(f, msg, 'durable')).toMatchObject({ outcome: 'quarantined' });
        const held = await f.table(heldTable).first();
        return { f, msg, held, ...await resolutionActions(f, held.quarantine_id) };
      }

      async function effects(f: World) {
        return {
          comments: await f.table('comments').orderBy('comment_id'),
          receipts: await f.table(receipts).orderBy('message_id'),
          events: await f.table('conversation_message_events').orderBy('comment_id'),
          // Delivery can clear its outbox fields asynchronously after the publication commits.
          publications: await f.table('conversation_message_publications').orderBy('operation_id')
            .select('operation_id', 'comment_id', 'conversation_id', 'request_hash', 'author_id'),
          channels: await f.table(channels).orderBy('conversation_id'),
          correspondents: await f.table(correspondents).orderBy(['conversation_id', 'email_address']),
          files: await f.table('conversation_files').orderBy('file_id'),
          outbox: await f.table('inbound_email_outbox'),
        };
      }

      it('publishes once with its files, then replays after source expiry and normal redelivery', async () => {
        const { f, msg, held, admin, release, dismiss } = await setup();
        const result = await release();
        expect(result).toEqual({ conversationId: f.b.conversationId, publicationId: expect.any(String) });
        const { comment, receipt, names } = await recorded(f, msg.id);
        expect(names).toEqual(['parts.txt']);
        expect(receipt).toMatchObject({
          publication_id: result.publicationId, conversation_id: result.conversationId, source_sha256: held.source_sha256,
        });
        expect(await f.table('comment_threads').where({ thread_id: comment.thread_id }).first()).toMatchObject({
          conversation_id: f.b.conversationId, is_internal: true,
        });
        expect(await f.table(heldTable).first()).toMatchObject({
          resolution: 'released', resolved_by: admin.user_id, resolved_at: expect.any(Date),
          released_publication_id: result.publicationId, released_conversation_id: result.conversationId,
        });
        expect(await f.table(quarantine).first()).toMatchObject({ status: 'released', dismissed_at: null });
        const before = await effects(f);
        expect(before.comments).toHaveLength(1);
        expect(before.events).toHaveLength(1);
        expect(before.publications).toHaveLength(1);
        await f.table(heldTable).update({ expires_at: new Date(0) });
        await purgeHeldReplySources(db, f.tenant);
        expect(harness.sources.has(held.object_key)).toBe(false);
        await expect(release(f.a.conversationId)).resolves.toEqual(result);
        await expect(dismiss()).rejects.toMatchObject({ code: 'EMAIL_HELD_REPLY_RESOLVED' });
        expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
        expect(await effects(f)).toEqual(before);
      });

      it('serializes concurrent releases to two different destinations', async () => {
        const { f, release } = await setup();
        const [first, second] = await Promise.all([release(f.a.conversationId), release(f.b.conversationId)]);
        expect(second).toEqual(first);
        const after = await effects(f);
        expect(after.comments).toHaveLength(1);
        expect(after.events).toHaveLength(1);
        expect(after.receipts).toMatchObject([{ publication_id: first.publicationId, conversation_id: first.conversationId }]);
        expect(after.files).toHaveLength(1);
      });

      it.each(['release', 'dismiss'] as const)('keeps one terminal resolution when %s starts first', async (first) => {
        const { f, release, dismiss } = await setup();
        const attempts = first === 'release' ? [release(), dismiss()] : [dismiss(), release()];
        const results = await Promise.allSettled(attempts);
        expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
        expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
          reason: { code: 'EMAIL_HELD_REPLY_RESOLVED' },
        });
        const resolution = (await f.table(heldTable).first()).resolution;
        expect(await f.table(quarantine).first()).toMatchObject({ status: resolution });
        const after = await effects(f);
        const count = resolution === 'released' ? 1 : 0;
        expect(after.receipts).toHaveLength(count);
        expect(after.comments).toHaveLength(count);
        expect(after.events).toHaveLength(count);
        expect(after.files).toHaveLength(count);
      });

      it('checks administrator authority and tenant before disclosure, including on replay', async () => {
        const { f, held, admin, release } = await setup();
        const userOf = (user: typeof admin) => user as Parameters<typeof runWithApiKeyUser>[0];
        const technician = userOf({ ...admin, user_id: f.actor.userId });
        await expect(runWithApiKeyUser(technician, () => releaseHeldReply(held.quarantine_id, f.b.conversationId)))
          .rejects.toMatchObject({ code: 'EMAIL_HELD_SOURCE_FORBIDDEN' });
        await expect(runWithApiKeyUser(technician, () => dismissHeldReply(held.quarantine_id)))
          .rejects.toMatchObject({ code: 'EMAIL_HELD_SOURCE_FORBIDDEN' });
        const stranger = userOf(await administrator(await world()));
        await expect(runWithApiKeyUser(stranger, () => releaseHeldReply(held.quarantine_id, f.b.conversationId)))
          .rejects.toMatchObject({ code: 'EMAIL_HELD_SOURCE_UNAVAILABLE' });
        await expect(runWithApiKeyUser(stranger, () => dismissHeldReply(held.quarantine_id)))
          .rejects.toMatchObject({ code: 'EMAIL_HELD_SOURCE_UNAVAILABLE' });
        await release();
        await f.table('user_roles').where({ user_id: admin.user_id }).delete();
        await expect(release()).rejects.toMatchObject({ code: 'EMAIL_HELD_SOURCE_FORBIDDEN' });
        expect(await f.table(receipts)).toHaveLength(1);
      });

      it('refuses the wrong mailbox, a non-email kind and a ticket the administrator cannot access', async () => {
        const { f, admin, ticketRole, release } = await setup();
        const internal = await createConversation(db, f.actor, { tenant: f.tenant, ownerType: 'ticket', ownerId: f.ticketId }, {
          name: 'Internal', kind: 'internal', audience: 'organization_private', creationOperationId: randomUUID(),
        });
        const wrongMailbox = await f.mailbox('another@example.test');
        const different = await f.create(f.input(wrongMailbox.mailboxId));
        const refused = { code: 'EMAIL_HELD_DESTINATION_UNAVAILABLE' };
        await expect(release(different.conversationId)).rejects.toMatchObject(refused);
        await expect(release(internal.conversationId)).rejects.toMatchObject(refused);
        await f.table('user_roles').where({ user_id: admin.user_id, role_id: ticketRole.role_id }).delete();
        await expect(release()).rejects.toMatchObject(refused);
        expect(await f.table(receipts)).toHaveLength(0);
        expect(await f.table(quarantine).first()).toMatchObject({ status: 'open' });
      });

      it('lets an administrator read and dismiss an authentication failure', async () => {
        const { f, held, admin, release, dismiss } = await setup(false);
        expect(await readHeldReplySource(db, admin, held.quarantine_id)).toMatchObject({
          status: 'available', held: { senderAuthenticated: false },
        });
        await expect(release()).rejects.toMatchObject({ code: 'EMAIL_HELD_SENDER_UNAUTHENTICATED' });
        await expect(dismiss()).resolves.toEqual({ status: 'dismissed' });
        await expect(release()).rejects.toMatchObject({ code: 'EMAIL_HELD_REPLY_RESOLVED' });
        expect(await f.table(heldTable).first()).toMatchObject({
          resolution: 'dismissed', resolved_by: admin.user_id, resolved_at: expect.any(Date),
        });
        expect(await f.table(quarantine).first()).toMatchObject({ status: 'dismissed', dismissed_by: admin.user_id });
        expect(await f.table(receipts)).toHaveLength(0);
        expect(await f.table('comments')).toHaveLength(0);
      });

      it.each(['missing', 'expired', 'corrupt'] as const)('refuses %s source without partial acceptance', async (failure) => {
        const { f, held, release } = await setup();
        if (failure === 'missing') harness.sources.delete(held.object_key);
        if (failure === 'expired') await f.table(heldTable).update({ expires_at: new Date(0) });
        if (failure === 'corrupt') harness.sources.set(held.object_key, Buffer.from('tampered'));
        await expect(release()).rejects.toMatchObject({
          code: failure === 'corrupt' ? 'EMAIL_HELD_SOURCE_CORRUPT' : 'EMAIL_HELD_SOURCE_UNAVAILABLE',
        });
        expect(await f.table(quarantine).first()).toMatchObject({ status: 'open' });
        expect(await f.table(receipts)).toHaveLength(0);
        expect(await f.table('comments')).toHaveLength(0);
      });

      it('rolls back when the receipt cannot complete and lets the administrator retry', async () => {
        const { f, release } = await setup();
        const before = await effects(f);
        await db.raw(`ALTER TABLE email_conversation_inbound_receipts ADD CONSTRAINT s29_test_fail
          CHECK (tenant <> '${f.tenant}' OR publication_id IS NULL)`);
        try {
          await expect(release()).rejects.toMatchObject({ code: 'EMAIL_HELD_RELEASE_FAILED' });
          expect(await effects(f)).toEqual(before);
          expect(await f.table(heldTable).first()).toMatchObject({ resolution: null });
          expect(await f.table(quarantine).first()).toMatchObject({ status: 'open' });
        } finally {
          await db.raw('ALTER TABLE email_conversation_inbound_receipts DROP CONSTRAINT s29_test_fail');
        }
        await expect(release()).resolves.toMatchObject({ publicationId: expect.any(String) });
        expect(await f.table('comments')).toHaveLength(1);
      });

      it('honors the kill switch and tier downgrade while serving after the rollout flag goes off', async () => {
        const { f, release, dismiss } = await setup();
        vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
        invalidateCapability('ticket-conversations');
        const unavailable = { code: 'EMAIL_REPLY_MATCHER_UNAVAILABLE' };
        await expect(release()).rejects.toMatchObject(unavailable);
        await expect(dismiss()).rejects.toMatchObject(unavailable);
        vi.unstubAllEnvs();
        await f.table('tenants').update({ plan: 'essentials' });
        invalidateCapability('ticket-conversations');
        await expect(release()).rejects.toMatchObject(unavailable);
        await expect(dismiss()).rejects.toMatchObject(unavailable);
        await f.table('tenants').update({ plan: 'pro' });
        registerFeatureFlagChecker(async () => false);
        invalidateCapability('ticket-conversations');
        await expect(release()).resolves.toMatchObject({ publicationId: expect.any(String) });
      });

      it('uses the receipt if automatic redelivery has already accepted the same source', async () => {
        const f = await world();
        const tokenRoute = () => f.table(routes).where({ message_id: f.a.issued });
        await tokenRoute().update({ token_expires_at: new Date(0) });
        const msg = await message(f, { token: f.a.token });
        expect(await deliver(f, msg, 'legacy')).toMatchObject(invalid);
        const held = await f.table(heldTable).first();
        await tokenRoute().update({ token_expires_at: new Date(Date.now() + 60_000) });
        expect(await processInboundEmailInApp(msg.input)).toEqual(enabled);
        const before = await effects(f);
        const { release } = await resolutionActions(f, held.quarantine_id);
        await expect(release()).resolves.toEqual({
          conversationId: f.a.conversationId, publicationId: before.receipts[0].publication_id,
        });
        expect(await effects(f)).toEqual(before);
      });

      it('refuses a different digest under an identity already used by automatic acceptance', async () => {
        const f = await world();
        const conflict = await refusals.conversation_reply_identity_conflict.send(f);
        await processInboundEmailInApp(conflict.input);
        const row = await f.table(heldTable).first();
        const { release } = await resolutionActions(f, row.quarantine_id);
        const before = await effects(f);
        await expect(release()).rejects.toMatchObject({ code: 'EMAIL_HELD_IDENTITY_CONFLICT' });
        expect(await effects(f)).toEqual(before);
        expect(await f.table(quarantine).first()).toMatchObject({ status: 'open' });
      });
    });

    it('purges only after expiry, survives a storage failure, and runs for a downgraded, killed tenant', async () => {
      const f = await world();
      const msg = await message(f, { token: f.a.token, references: [f.b.issued] });
      const staged = await stage(f, msg);
      expect(await dispatch(f, staged.inbox_id)).toMatchObject(invalid);
      const row = await f.table(heldTable).first();
      const admin = await administrator(f);
      await db('tenants').where({ tenant: f.tenant }).update({ plan: 'essentials' });
      vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
      invalidateCapability('ticket-conversations');
      const due = async () => (await tenantsWithHeldReplySources(tenantDb(db, f.tenant))).map(({ tenant }) => tenant);
      expect(await due()).toContain(f.tenant);

      await purgeHeldReplySources(db, f.tenant);
      expect(await f.table(heldTable)).toEqual([row]);
      expect(harness.sources.get(row.object_key)).toEqual(msg.rawMime);

      await f.table(heldTable).update({ expires_at: new Date(Date.now() - 1000) });
      expect(await readHeldReplySource(db, admin, row.quarantine_id)).toMatchObject({ status: 'expired' });
      harness.storageFail.delete = true;
      await expect(purgeHeldReplySources(db, f.tenant)).rejects.toThrow('could not be removed');
      expect(await f.table(heldTable).first()).toMatchObject({ purged_at: null, object_key: row.object_key });
      expect(harness.sources.has(row.object_key)).toBe(true);

      harness.storageFail.delete = false;
      await purgeHeldReplySources(db, f.tenant);
      expect(harness.sources.has(row.object_key)).toBe(false);
      expect(await f.table(heldTable).first()).toMatchObject({
        purged_at: expect.any(Date), reason: row.reason, evidence: row.evidence, source_sha256: row.source_sha256,
      });
      expect(await readHeldReplySource(db, admin, row.quarantine_id)).toMatchObject({ status: 'expired' });
      expect(await due()).not.toContain(f.tenant);
      const inbox = await f.table('inbound_email_inbox').where({ inbox_id: staged.inbox_id }).first();
      expect(harness.sources.get(inbox.source_object_key)).toEqual(msg.rawMime);
    });

    it('lets the quarantine record be deleted, then removes the source it left behind', async () => {
      const f = await world();
      await processInboundEmailInApp((await message(f, { token: f.a.token, authenticated: false })).input);
      const row = await f.table(heldTable).first();
      await f.table(quarantine).delete();
      expect(await f.table(heldTable)).toEqual([row]);
      await purgeHeldReplySources(db, f.tenant);
      expect(harness.sources.has(row.object_key)).toBe(false);
      expect(await f.table(heldTable).first()).toMatchObject({ purged_at: expect.any(Date) });
    });

    it('removes held objects, including unclaimed uploads, with the tenant', async () => {
      const target = await world();
      const other = await fixture();
      await processInboundEmailInApp((await message(target, { token: target.a.token, authenticated: false })).input);
      const unclaimed = await message(target, { token: target.a.token, references: [target.b.issued] });
      await db.transaction(async (trx) => {
        await processInboundEmailInApp(unclaimed.input, { durableExecution: { mode: 'enforce', trx, inboxId: randomUUID() } });
        throw new Error('rolled back');
      }).catch(() => undefined);
      expect(heldKeys(target)).toHaveLength(2);
      const bystander = `${prefix(other.tenant)}kept.eml`;
      harness.sources.set(bystander, Buffer.from('kept'));
      vi.stubEnv('STORAGE_LOCAL_BASE_PATH', '/tmp/s28-held-test');

      harness.storageFail.delete = true;
      await expect(removeTenantConversationFileObjects(target.tenant)).rejects.toThrow('could not be removed');
      expect(await target.table(heldTable).first()).toMatchObject({ purged_at: null });
      harness.storageFail.delete = false;

      expect(await deleteTenantData(target.tenant, randomUUID())).toMatchObject({ success: true });
      expect(heldKeys(target)).toEqual([]);
      expect(await target.table(heldTable)).toEqual([]);
      expect(harness.sources.has(bystander)).toBe(true);
    });
  });
});
