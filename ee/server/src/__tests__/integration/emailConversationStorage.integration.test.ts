import { randomUUID } from 'node:crypto';
import knexFactory, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../../server/test-utils/dbConfig';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { invalidateCapability } from '@alga-psa/core/capability';
import { EmailProviderManager } from '@alga-psa/email';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { tenantDeletionOrder, tenantExportOrder } from '@alga-psa/db/tenantTableManifest';
import { createConversation, getConversation, getConversationKind, unregisterConversationKind } from '@alga-psa/conversations/server';
import { deleteTicketChildRecords } from '@alga-psa/tickets/lib/deleteTicketChildRecords';
import {
  addEmailConversationCorrespondents, createTicketEmailConversation, registerEmailConversationMatcherAvailability,
} from '@alga-psa/ee-email-conversations';
import { registerEmailConversationKind } from '../../lib/conversations/registerEmailConversationKind';
import { exportTenantData } from '../../lib/tenant-management/tenant-export';
import { exportTenantData as exportTenantDataActivity } from '../../../../temporal-workflows/src/activities/tenant-export-activities';
import { startSmtpCapture, type SmtpCapture } from './helpers/smtpCapture';
import emailConversationStorageMigration from '../../../migrations/20261227172835_create_email_conversation_storage.cjs';

const harness = vi.hoisted(() => {
  process.env.EDITION = 'enterprise';
  return { admin: undefined as Knex | undefined, uploads: [] as string[] };
});
vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), debug: vi.fn(), error: vi.fn() } }) },
}));
vi.mock('@alga-psa/db/admin.js', () => ({ getAdminConnection: async () => harness.admin }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => harness.admin }));
vi.mock('@alga-psa/db', async (load) => ({
  ...await load() as typeof import('@alga-psa/db'),
  getConnection: async () => harness.admin,
}));
vi.mock('@ee/lib/storage/s3-client', () => ({
  getBucket: () => 'test-bucket',
  putObject: async (_key: string, body: Buffer) => { harness.uploads.push(body.toString('utf8')); },
}));

const channels = 'email_conversation_channels';
const correspondents = 'email_conversation_correspondents';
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

  async function transport(type: 'smtp' | 'microsoft', enabled = true) {
    const settings = {
      email_provider: type,
      provider_configs: JSON.stringify([{
        providerId: randomUUID(), providerType: type, isEnabled: enabled,
        config: { host: smtp.host, port: smtp.port, secure: false, from: 'support@example.test' },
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
    create: (request = input()) => createTicketEmailConversation(app, actor, ticketId, request),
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
