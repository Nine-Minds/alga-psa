/**
 * Where a client's ticket notice links, per recipient. A hidden-board ticket raised from a
 * Service Request must not send its requester to a page that refuses them. The real email and
 * in-app handlers run over the migrated schema; only the mail transport is replaced.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { resolveTicketNoticeUrl } from '../../lib/notifications/serviceRequestNoticeLink';

const sent: any[] = [];
const vanity: { portal: string | null } = { portal: null };
const coManaged: { requesterOnly: boolean } = { requesterOnly: false };
let db: Knex;

vi.mock('../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db/db')>()),
  getConnection: async () => db,
}));
vi.mock('../../lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/db')>()),
  createTenantKnex: async (tenant?: string) => ({ knex: db, tenant }),
}));
vi.mock('../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/notifications/sendEventEmail')>()),
  sendEventEmail: vi.fn(async (params: any) => { sent.push(params); }),
}));
vi.mock('@alga-psa/tenancy/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/tenancy/server')>()),
  resolveTenantAppBase: async (_tenant: string, surface: string) => surface === 'client_portal' && vanity.portal
    ? { baseUrl: vanity.portal, source: 'vanity' }
    : { baseUrl: 'https://app.example.com', source: 'canonical' },
}));
// Stands in for a shared ticket: the audience step names the requester as the one reader.
vi.mock('../../lib/notifications/coManagedCommentDelivery', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../lib/notifications/coManagedCommentDelivery')>();
  return {
    ...original,
    resolveCoManagedCommentStep: async (...args: Parameters<typeof original.resolveCoManagedCommentStep>) =>
      coManaged.requesterOnly ? { plan: { audience: 'requester' } } as any : original.resolveCoManagedCommentStep(...args),
    audienceRecipients: (...args: Parameters<typeof original.audienceRecipients>) =>
      coManaged.requesterOnly ? [args[1].requester!] : original.audienceRecipients(...args),
  };
});

const REQUESTER = 'requester@client.example.com';
const COLLEAGUE = 'colleague@client.example.com';
const ADMIN = 'group.member@client.example.com';
const OUTSIDER = 'nobody@elsewhere.example.com';
const REQUEST_PATH = '/client-portal/request-services/my-requests/';
const note = (text: string) => JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);

describe('client ticket notice links (migrated database)', () => {
  let email: Record<string, (event: any) => Promise<any>>;
  let inApp: Record<string, (event: any, options?: any) => Promise<any>>;
  let tenant: string;
  const fx = { client: '', tech: '', author: '', hidden: '', visible: '', priority: '', definition: '', version: '' };
  const statuses: Record<string, { open: string; closed: string }> = {};
  const contacts: Record<string, string> = {};
  const users: Record<string, string> = {};
  const table = (name: string) => tenantDb(db, tenant).table(name);

  const insertPortalUser = async (address: string) => {
    contacts[address] = uuidv4();
    await table('contacts').insert({ tenant, contact_name_id: contacts[address], client_id: fx.client, full_name: address.split('@')[0], email: address });
    users[address] = await createUser(db, tenant, { email: address, user_type: 'client', contact_id: contacts[address] });
  };

  /** A ticket the requester raised through a Service Request, unless `submitter` says otherwise. */
  const insertRequestTicket = async (board = fx.hidden, { submitter = REQUESTER, ...extra }: Record<string, unknown> = {}) => {
    const ticketId = uuidv4();
    await table('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: ticketId.slice(0, 8), title: 'Payroll access', client_id: fx.client,
      board_id: board, status_id: statuses[board].open, priority_id: fx.priority, contact_name_id: contacts[REQUESTER],
      assigned_to: fx.tech, entered_at: new Date(Date.now() - 10 * 60_000), attributes: {}, ...extra,
    });
    const submissionId = uuidv4();
    await table('service_request_submissions').insert({
      tenant, submission_id: submissionId, definition_id: fx.definition, definition_version_id: fx.version,
      client_id: fx.client, contact_id: contacts[submitter as string], requester_user_id: users[submitter as string],
      request_name: 'Payroll access', submitted_payload: {}, execution_status: 'succeeded', created_ticket_id: ticketId,
    });
    return { ticketId, submissionId };
  };

  beforeAll(async () => {
    // The in-app builder takes its scheme for a custom domain from the app's own URL.
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    db = await createTestDbConnection();
    ({ ticketEmailSubscriberTestHarness: email } = await import('../../lib/eventBus/subscribers/ticketEmailSubscriber') as any);
    ({ internalNotificationSubscriberTestHarness: inApp } = await import('../../lib/eventBus/subscribers/internalNotificationSubscriber') as any);
    tenant = await createTenant(db, `Notice links ${uuidv4().slice(0, 8)}`);
    fx.client = await createClient(db, tenant, 'Acme');
    fx.tech = await createUser(db, tenant, { email: 'tech@msp.example.com' });
    fx.author = await createUser(db, tenant, { email: 'author@msp.example.com' });
    for (const address of [REQUESTER, COLLEAGUE, ADMIN]) await insertPortalUser(address);

    const roleId = uuidv4();
    await table('roles').insert({ tenant, role_id: roleId, role_name: 'Portal reader', client: true, msp: false });
    const flags = { resource: 'ticket', action: 'read', client: true, msp: false };
    let permissionId = (await table('permissions').where(flags).first('permission_id'))?.permission_id;
    if (!permissionId) {
      permissionId = uuidv4();
      await table('permissions').insert({ tenant, permission_id: permissionId, ...flags });
    }
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    for (const userId of Object.values(users)) await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });

    fx.priority = uuidv4();
    await table('priorities').insert({ tenant, priority_id: fx.priority, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: fx.tech });
    for (const [key, visible] of [['hidden', false], ['visible', true]] as const) {
      const boardId = fx[key] = uuidv4();
      await table('boards').insert({ tenant, board_id: boardId, board_name: key, client_portal_visible: visible });
      statuses[boardId] = { open: uuidv4(), closed: uuidv4() };
      await table('statuses').insert([
        { tenant, status_id: statuses[boardId].open, board_id: boardId, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false },
        { tenant, status_id: statuses[boardId].closed, board_id: boardId, name: 'Closed', status_type: 'ticket', item_type: 'ticket', order_number: 2, is_default: false, is_closed: true },
      ]);
    }

    fx.definition = uuidv4();
    fx.version = uuidv4();
    const provider = {
      execution_provider: 'store-only', execution_config: {}, form_behavior_provider: 'basic', form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users', visibility_config: {},
    };
    await table('service_request_definitions').insert({ tenant, definition_id: fx.definition, name: 'Payroll access', form_schema: { fields: [] }, lifecycle_state: 'published', ...provider });
    await table('service_request_definition_versions').insert({ tenant, definition_id: fx.definition, version_id: fx.version, version_number: 1, name: 'Payroll access', form_schema_snapshot: { fields: [] }, ...provider });
  }, 900_000);

  afterAll(async () => { vi.unstubAllEnvs(); await db?.destroy(); });

  beforeEach(() => {
    sent.length = 0;
    vanity.portal = null;
    coManaged.requesterOnly = false;
  });

  const event = (eventType: string, ticketId: string, extra: Record<string, unknown> = {}) => ({
    id: uuidv4(), eventType, timestamp: new Date().toISOString(),
    payload: { tenantId: tenant, ticketId, occurredAt: new Date().toISOString(), userId: fx.author, actorUserId: fx.author, actorType: 'USER', ...extra },
  });
  const addComment = async (ticketId: string, metadata?: unknown) => {
    const content = note('We have started on this.');
    const { comment_id } = await db.transaction((trx) => TicketModel.createComment({
      ticket_id: ticketId, content, author_type: 'internal', author_id: fx.author, is_internal: false,
    } as any, tenant, trx));
    if (metadata) await table('comments').where({ comment_id }).update({ metadata: JSON.stringify(metadata) });
    return event('TICKET_COMMENT_ADDED', ticketId, { comment: { id: comment_id, content, author: 'Morgan', isInternal: false } });
  };
  const changes = { title: { old: 'Payroll', new: 'Payroll access' } };

  const notices = {
    comment: async (ticketId: string) => ({ handler: 'handleTicketCommentAdded', event: await addComment(ticketId), template: 'ticket-comment-added-client' }),
    updated: async (ticketId: string) => ({ handler: 'handleTicketUpdated', event: event('TICKET_UPDATED', ticketId, { changes }), template: 'ticket-updated-client' }),
    closed: async (ticketId: string) => ({ handler: 'handleTicketClosed', event: event('TICKET_CLOSED', ticketId), template: 'ticket-closed-client' }),
  };

  const mailTo = (address: string) => {
    const mails = sent.filter((mail) => mail.to === address);
    expect(mails, `one message to ${address}`).toHaveLength(1);
    return mails[0];
  };
  const inAppLink = async (ticketId: string, notice: { handler: string; event: any; template: string }, address = REQUESTER) => {
    await table('internal_notifications').del();
    await runWithTenant(tenant, () => inApp[notice.handler](notice.event, { db, propagateErrors: true }));
    const rows = await table('internal_notifications').where({ user_id: users[address], template_name: notice.template });
    expect(rows, `${notice.template} for ${ticketId}`).toHaveLength(1);
    return rows[0].link as string;
  };
  const emailLink = async (notice: { handler: string; event: any }, address = REQUESTER) => {
    sent.length = 0;
    await runWithTenant(tenant, () => email[notice.handler](notice.event));
    return mailTo(address).context.ticket.url as string;
  };

  it.each(['comment', 'updated', 'closed'] as const)('%s: sends a hidden-board requester to the request, by email and in the app', async (kind) => {
    const { ticketId, submissionId } = await insertRequestTicket();
    const notice = await notices[kind](ticketId);

    for (const link of [await inAppLink(ticketId, notice), await emailLink(notice)]) {
      expect(new URL(link).pathname).toBe(`${REQUEST_PATH}${submissionId}`);
      expect(new URL(link).searchParams.get('tenant')).toBeTruthy();
    }
  });

  it.each(['comment', 'updated', 'closed'] as const)('%s: keeps the ticket link for a requester who can open the ticket', async (kind) => {
    const { ticketId, submissionId } = await insertRequestTicket(fx.visible);
    const notice = await notices[kind](ticketId);

    for (const link of [await inAppLink(ticketId, notice), await emailLink(notice)]) {
      expect(new URL(link).pathname).toBe(`/client-portal/tickets/${ticketId}`);
      expect(link).not.toContain(submissionId);
    }
  });

  it.each(['comment', 'updated', 'closed'] as const)('%s: names no request to someone who cannot read it', async (kind) => {
    const { ticketId, submissionId } = await insertRequestTicket(fx.hidden, { submitter: COLLEAGUE });
    const notice = await notices[kind](ticketId);

    expect(new URL(await inAppLink(ticketId, notice)).pathname).toBe(`/client-portal/tickets/${ticketId}`);
    expect(JSON.stringify(await table('internal_notifications'))).not.toContain(submissionId);
    expect(new URL(await emailLink(notice)).pathname).toBe(`/client-portal/tickets/${ticketId}`);
    expect(JSON.stringify(mailTo(REQUESTER))).not.toContain(submissionId);
  });

  it('decides the co-managed requester path the same way', async () => {
    const { ticketId, submissionId } = await insertRequestTicket();
    const comment = await addComment(ticketId);
    coManaged.requesterOnly = true;
    await table('internal_notifications').del();
    const created = vi.spyOn(await import('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions'), 'createNotificationFromTemplateInternal')
      .mockResolvedValue(null as any);
    try {
      await runWithTenant(tenant, () => inApp.handleTicketCommentAdded(comment, { db, propagateErrors: true }));
      expect(created.mock.calls.map(([, request]) => [request.user_id, new URL(request.link!).pathname]))
        .toEqual([[users[REQUESTER], `${REQUEST_PATH}${submissionId}`]]);
    } finally {
      created.mockRestore();
    }
  });

  it('gives two readers of one reply the link each of them can use', async () => {
    // The colleague's group reaches the board; the requester's does not.
    const groups: Record<string, string> = {};
    for (const [address, boards] of [[REQUESTER, [fx.hidden]], [COLLEAGUE, [fx.visible]]] as const) {
      groups[address] = uuidv4();
      await table('client_portal_visibility_groups').insert({ tenant, group_id: groups[address], client_id: fx.client, name: address, ticket_scope: 'client' });
      for (const board_id of boards) await table('client_portal_visibility_group_boards').insert({ tenant, group_id: groups[address], board_id });
      await setContactGroups(db, tenant, contacts[address], groups[address]);
    }
    try {
      const { ticketId, submissionId } = await insertRequestTicket(fx.visible, { attributes: { watch_list: [{ email: COLLEAGUE, active: true }] } });
      const reply = { handler: 'handleTicketCommentAdded', event: await addComment(ticketId) };

      expect(new URL(await emailLink(reply)).pathname).toBe(`${REQUEST_PATH}${submissionId}`);
      const watcher = mailTo(COLLEAGUE);
      expect(new URL(watcher.context.ticket.url).pathname).toBe(`/client-portal/tickets/${ticketId}`);
      expect(JSON.stringify(watcher)).not.toContain(submissionId);
    } finally {
      for (const address of [REQUESTER, COLLEAGUE]) {
        await setContactGroups(db, tenant, contacts[address]);
        await table('client_portal_visibility_group_boards').where({ group_id: groups[address] }).del();
        await table('client_portal_visibility_groups').where({ group_id: groups[address] }).del();
      }
    }
  });

  it.each([['cc'], ['bcc']])('keeps the ticket link when someone unqualified is in %s', async (role) => {
    const { ticketId, submissionId } = await insertRequestTicket();
    const comment = await addComment(ticketId, { email_recipients: { cc: [], bcc: [], [role]: [{ email: OUTSIDER }] } });

    expect(new URL(await emailLink({ handler: 'handleTicketCommentAdded', event: comment })).pathname)
      .toBe(`/client-portal/tickets/${ticketId}`);
    expect(JSON.stringify(sent)).not.toContain(submissionId);
  });

  it('judges a bundled child on the child ticket', async () => {
    const master = await insertRequestTicket(fx.visible);
    const child = await insertRequestTicket(fx.hidden, { submitter: COLLEAGUE, contact_name_id: contacts[COLLEAGUE], master_ticket_id: master.ticketId });
    const reply = { handler: 'handleTicketCommentAdded', event: await addComment(master.ticketId) };

    expect(new URL(await emailLink(reply, COLLEAGUE)).pathname).toBe(`${REQUEST_PATH}${child.submissionId}`);
    expect(new URL(mailTo(REQUESTER).context.ticket.url).pathname).toBe(`/client-portal/tickets/${master.ticketId}`);
  });

  it('keeps the portal custom domain on the request link', async () => {
    vanity.portal = 'https://portal.acme.test';
    const { ticketId, submissionId } = await insertRequestTicket();
    const notice = await notices.comment(ticketId);

    expect(await inAppLink(ticketId, notice)).toBe(`https://portal.acme.test${REQUEST_PATH}${submissionId}`);
    expect(await emailLink(notice)).toBe(`https://portal.acme.test${REQUEST_PATH}${submissionId}`);
  });

  it('treats a request whose ticket reference a policy redacts as unreadable', async () => {
    const { ticketId, submissionId } = await insertRequestTicket();
    const ticketUrl = `https://app.example.com/client-portal/tickets/${ticketId}?tenant=acme`;
    const resolve = () => runWithTenant(tenant, () =>
      resolveTicketNoticeUrl(db, tenant, ticketId, ticketUrl, [{ userId: users[REQUESTER] }]));
    expect(await resolve()).toBe(`https://app.example.com${REQUEST_PATH}${submissionId}?tenant=acme`);

    const actorUserId = fx.tech;
    const bundle = await createAuthorizationBundle(db, { tenant, name: `Redaction ${uuidv4()}`, actorUserId });
    await upsertBundleRule(db, {
      tenant, ...bundle, resourceType: 'service_request_submission', action: 'read', templateKey: 'same_client',
      actorUserId, constraintKey: 'hide_sensitive_fields', config: { redactedFields: ['created_ticket_id'] },
    });
    await publishBundleRevision(db, { tenant, ...bundle, actorUserId });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: users[REQUESTER], actorUserId });
    try {
      expect(await resolve()).toBe(ticketUrl);
    } finally {
      // Test order is shuffled; the policy must not follow the requester into other cases.
      await table('authorization_bundle_assignments').where({ bundle_id: bundle.bundleId }).del();
    }
  });

  it('keeps the ticket link, and the caller’s transaction, when a lookup fails', async () => {
    const { ticketId } = await insertRequestTicket();
    const ticketUrl = `https://app.example.com/client-portal/tickets/${ticketId}`;

    await db.transaction(async (trx) => {
      expect(await resolveTicketNoticeUrl(trx, tenant, ticketId, ticketUrl, [{ userId: 'not-a-uuid' }])).toBe(ticketUrl);
      await expect(trx.raw('select 1')).resolves.toBeTruthy();
    });
  });
});
