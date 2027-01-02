/**
 * alga-2026-0003763: a ticket notification row is created only for a recipient who can read the ticket.
 *
 * The in-app handlers run over real rows with the real authorization kernel, bundle service and RBAC.
 * Assignment, participation and mentions only nominate candidates. Every negative case names an
 * authorized user who must still be notified, so a filter that drops everyone fails.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getUserWithRoles, runWithTenant, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { authorizeTicketRecordAccess } from '@alga-psa/tickets/lib/ticketRecordAuthorization';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

let testDb: Knex;

vi.mock('../../../lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/db/db')>()),
  getConnection: async () => testDb,
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
}));

const sentEmails = vi.hoisted(() => [] as any[]);
vi.mock('../../../lib/notifications/sendEventEmail', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendEventEmail: vi.fn(async (params: any) => { sentEmails.push(params); }),
}));

type Handler = (event: any, opts?: any) => Promise<void>;

/** A BlockNote body, optionally @-mentioning users (or '@everyone'). */
const body = (text: string, mentions: string[] = []) => JSON.stringify([{
  type: 'paragraph',
  content: [
    { type: 'text', text, styles: {} },
    ...mentions.map((userId) => ({ type: 'mention', props: { userId, username: 'user', displayName: 'User' } })),
  ],
}]);

describe('ticket notification recipients must be able to read the ticket', () => {
  let tenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let clientId: string;
  const boardId = uuidv4();
  const statusId = uuidv4();
  const priorityId = uuidv4();
  const TITLE = 'RESTRICTED-TICKET-TITLE';

  /** `author` acts; `agent` is unrestricted; the `restricted*` users are narrowed to own_or_assigned. */
  const users = {
    author: '', agent: '', restricted: '', restrictedAssignee: '', noRead: '', inactive: '', client: '',
  };

  let commentAdded: Handler;
  let commentUpdated: Handler;
  let ticketCreated: Handler;
  let ticketUpdated: Handler;
  let ticketClosed: Handler;
  let ticketAssigned: Handler;
  let anyEvent: (event: any) => Promise<void>;
  let mentionEmails: (event: any, reachedEmails: ReadonlySet<string>) => Promise<void>;

  beforeAll(async () => {
    testDb = await createTestDbConnection();
    (globalThis as any).__algaWriteAdmissionState = undefined;
    (globalThis as any).__algaWriteAdmissionResolver = undefined;
    const { internalNotificationSubscriberTestHarness: harness } =
      await import('../../../lib/eventBus/subscribers/internalNotificationSubscriber');
    commentAdded = harness.handleTicketCommentAdded;
    commentUpdated = harness.handleTicketCommentUpdated;
    ticketCreated = harness.handleTicketCreated;
    ticketUpdated = harness.handleTicketUpdated;
    ticketClosed = harness.handleTicketClosed;
    ticketAssigned = harness.handleTicketAssigned;
    anyEvent = harness.handleInternalNotificationEvent;
    const { ticketEmailSubscriberTestHarness } = await import('../../../lib/eventBus/subscribers/ticketEmailSubscriber');
    mentionEmails = ticketEmailSubscriberTestHarness.sendTicketCommentMentionEmails;

    tenant = await createTenant(testDb, `RecipientAuthz ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(testDb, tenant);
    clientId = await createClient(testDb, tenant, 'Authz Client');

    users.author = await createUser(testDb, tenant, { first_name: 'Ada', last_name: 'Author' });
    users.agent = await createUser(testDb, tenant, { first_name: 'Una', last_name: 'Restricted-Not' });
    users.restricted = await createUser(testDb, tenant, { first_name: 'Rex', last_name: 'Restricted' });
    users.restrictedAssignee = await createUser(testDb, tenant, { first_name: 'Rae', last_name: 'Assignee' });
    users.noRead = await createUser(testDb, tenant, { first_name: 'Nia', last_name: 'NoRead' });
    users.inactive = await createUser(testDb, tenant, { first_name: 'Ian', last_name: 'Inactive', is_inactive: true });
    const contactId = uuidv4();
    await scoped.table('contacts').insert({
      tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Cleo Client', email: `cleo.${uuidv4().slice(0, 6)}@client.test`,
    });
    users.client = await createUser(testDb, tenant, { user_type: 'client', contact_id: contactId });
    const clientRoleId = uuidv4();
    const clientPermissionId = uuidv4();
    await scoped.table('roles').insert({ tenant, role_id: clientRoleId, role_name: 'Portal user', msp: false, client: true });
    await scoped.table('permissions').insert({ tenant, permission_id: clientPermissionId, resource: 'ticket', action: 'read', msp: false, client: true });
    await scoped.table('role_permissions').insert({ tenant, role_id: clientRoleId, permission_id: clientPermissionId });
    await scoped.table('user_roles').insert({ tenant, role_id: clientRoleId, user_id: users.client });

    const roleId = uuidv4();
    const permissionId = uuidv4();
    await scoped.table('roles').insert({ tenant, role_id: roleId, role_name: 'Technician', msp: true, client: false });
    await scoped.table('permissions').insert({ tenant, permission_id: permissionId, resource: 'ticket', action: 'read', msp: true, client: false });
    await scoped.table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    await scoped.table('user_roles').insert(
      [users.author, users.agent, users.restricted, users.restrictedAssignee, users.inactive]
        .map((userId) => ({ tenant, role_id: roleId, user_id: userId })),
    );

    await scoped.table('boards').insert({ tenant, board_id: boardId, board_name: 'Support', is_default: true });
    await scoped.table('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_default: true, is_closed: false });
    await scoped.table('priorities').insert({ tenant, priority_id: priorityId, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: users.author });

    const bundle = await createAuthorizationBundle(testDb, { tenant, name: `own-or-assigned-${uuidv4().slice(0, 6)}`, actorUserId: users.author });
    await upsertBundleRule(testDb, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
      resourceType: 'ticket', action: 'read', templateKey: 'own_or_assigned', config: {}, actorUserId: users.author,
    });
    await publishBundleRevision(testDb as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: users.author });
    for (const targetId of [users.restricted, users.restrictedAssignee]) {
      await createBundleAssignment(testDb, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId, actorUserId: users.author });
    }
  }, 900_000);

  afterAll(async () => {
    await testDb?.destroy();
  });

  beforeEach(async () => {
    await scoped.table('internal_notifications').delete();
    sentEmails.length = 0;
  });

  async function createTicket(extra: Record<string, unknown> = {}): Promise<string> {
    const ticketId = uuidv4();
    await scoped.table('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: `T-${uuidv4().slice(0, 6)}`, title: TITLE,
      client_id: clientId, board_id: boardId, status_id: statusId, priority_id: priorityId,
      entered_by: users.author, assigned_to: users.agent, entered_at: new Date(),
      ...extra,
    });
    return ticketId;
  }

  /** The row time entry writes, with no access check. */
  const addResource = (ticketId: string, assignedTo: string, userId: string) => scoped.table('ticket_resources').insert({
    tenant, ticket_id: ticketId, assigned_to: assignedTo, additional_user_id: userId, role: 'support', assigned_at: new Date(),
  });

  async function createTeam(memberIds: string[]): Promise<string> {
    const teamId = uuidv4();
    await scoped.table('teams').insert({ tenant, team_id: teamId, team_name: `Team ${teamId.slice(0, 6)}`, manager_id: users.author });
    await scoped.table('team_members').insert(memberIds.map((userId) => ({ tenant, team_id: teamId, user_id: userId })));
    return teamId;
  }

  const event = (eventType: string, payload: Record<string, unknown>) => ({
    id: uuidv4(), eventType, timestamp: new Date().toISOString(),
    payload: { tenantId: tenant, userId: users.author, actorUserId: users.author, actorType: 'USER', occurredAt: new Date().toISOString(), ...payload },
  });

  async function storedComment(ticketId: string, content: string, isInternal = false): Promise<string> {
    const created = await testDb.transaction((trx) => TicketModel.createComment({
      ticket_id: ticketId, content, author_type: 'internal', author_id: users.author, is_internal: isInternal,
    } as any, tenant, trx));
    return created.comment_id;
  }

  async function addComment(ticketId: string, content: string, options: { isInternal?: boolean; payloadIsInternal?: boolean } = {}) {
    const isInternal = options.isInternal ?? false;
    const id = await storedComment(ticketId, content, isInternal);
    await run(commentAdded, event('TICKET_COMMENT_ADDED', {
      ticketId, comment: { id, content, author: 'Ada Author', isInternal: options.payloadIsInternal ?? isInternal },
    }));
  }

  async function editComment(ticketId: string, before: string, after: string) {
    const id = await storedComment(ticketId, after);
    await run(commentUpdated, event('TICKET_COMMENT_UPDATED', {
      ticketId,
      oldComment: { id, content: before, author: 'Ada Author', isInternal: false },
      newComment: { id, content: after, author: 'Ada Author', isInternal: false },
    }));
  }

  const run = (handler: Handler, input: any) => runWithTenant(tenant, () => handler(input, { db: testDb, propagateErrors: true }));

  const rowsFor = async (userId: string): Promise<Array<{ template_name: string; title: string; message: string; metadata: unknown }>> =>
    (await scoped.table('internal_notifications').where({ user_id: userId })) as any;
  const templatesFor = async (userId: string) => (await rowsFor(userId)).map((row) => row.template_name).sort();

  async function canRead(userId: string, ticketId: string): Promise<boolean> {
    return runWithTenant(tenant, async () => {
      const user = await getUserWithRoles(userId, tenant);
      expect(await hasPermission(user!, 'ticket', 'read', testDb)).toBe(true);
      try {
        await authorizeTicketRecordAccess({ trx: testDb, tenant, user: user!, ticketId, action: 'read' });
        return true;
      } catch (error) {
        expect((error as Error).message).toContain('Permission denied');
        return false;
      }
    });
  }

  /** The premise of a negative case: the kernel denies `denied` and admits `allowed`. */
  async function expectAccess(ticketId: string, denied: string[], allowed: string[]) {
    for (const userId of denied) expect(await canRead(userId, ticketId)).toBe(false);
    for (const userId of allowed) expect(await canRead(userId, ticketId)).toBe(true);
  }

  async function expectNothingLeaked(userId: string, commentText: string) {
    const rows = await rowsFor(userId);
    expect(JSON.stringify(rows)).not.toContain(TITLE);
    expect(JSON.stringify(rows)).not.toContain(commentText);
    expect(rows).toEqual([]);
  }

  it('1. a comment with @everyone does not reach a bundle-restricted user', async () => {
    const ticketId = await createTicket({ assigned_to: users.author });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await addComment(ticketId, body('EVERYONE-COMMENT-TEXT', ['@everyone']));

    await expectNothingLeaked(users.restricted, 'EVERYONE-COMMENT-TEXT');
    expect(await templatesFor(users.agent)).toEqual(['user-mentioned-in-comment']);
  });

  it('2. a direct mention does not reach a bundle-restricted user', async () => {
    const ticketId = await createTicket({ assigned_to: users.author });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await addComment(ticketId, body('DIRECT-MENTION-TEXT', [users.restricted, users.agent]));

    await expectNothingLeaked(users.restricted, 'DIRECT-MENTION-TEXT');
    expect(await templatesFor(users.agent)).toEqual(['user-mentioned-in-comment']);
  });

  it.each([
    ['@everyone', () => ['@everyone']],
    ['a direct mention', () => [users.restricted, users.agent]],
  ])('3. a comment edited to add %s does not reach a bundle-restricted user', async (_label, mentions) => {
    const ticketId = await createTicket({ assigned_to: users.author });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await editComment(ticketId, body('EDITED-COMMENT-TEXT'), body('EDITED-COMMENT-TEXT', mentions()));

    await expectNothingLeaked(users.restricted, 'EDITED-COMMENT-TEXT');
    expect(await templatesFor(users.agent)).toEqual(['user-mentioned-in-comment']);
  });

  /** Both users carry the same restriction; only the primary assignment grants read. */
  async function ticketWithRestrictedResource() {
    const ticketId = await createTicket({ assigned_to: users.restrictedAssignee });
    await addResource(ticketId, users.restrictedAssignee, users.restricted);
    await expectAccess(ticketId, [users.restricted], [users.restrictedAssignee]);
    return ticketId;
  }

  it('4. a ticket update does not reach a restricted user who only has a ticket_resources row', async () => {
    const ticketId = await ticketWithRestrictedResource();

    await run(ticketUpdated, event('TICKET_UPDATED', { ticketId, changes: {} }));

    await expectNothingLeaked(users.restricted, TITLE);
    expect(await templatesFor(users.restrictedAssignee)).toEqual(['ticket-updated']);
  });

  it('5a. a ticket close does not reach the restricted resource user', async () => {
    const ticketId = await ticketWithRestrictedResource();

    await run(ticketClosed, event('TICKET_CLOSED', { ticketId }));

    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.restrictedAssignee)).toEqual(['ticket-closed']);
  });

  it('5b. a public comment does not reach the restricted resource user', async () => {
    const ticketId = await ticketWithRestrictedResource();

    await addComment(ticketId, body('PUBLIC-ASSIGNEE-TEXT'));

    await expectNothingLeaked(users.restricted, 'PUBLIC-ASSIGNEE-TEXT');
    expect(await templatesFor(users.restrictedAssignee)).toEqual(['ticket-comment-added']);
  });

  it('6a. a ticket created for a team notifies only the members who can read it', async () => {
    const teamId = await createTeam([users.restricted, users.agent]);
    const ticketId = await createTicket({ assigned_to: null, assigned_team_id: teamId });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await run(ticketCreated, event('TICKET_CREATED', { ticketId }));

    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.agent)).toEqual(['ticket-created']);
  });

  it('6b. a ticket created with an assignee who cannot read it notifies nobody else in their place', async () => {
    // A stored primary assignment grants read under own_or_assigned, so the denied assignee here lacks RBAC.
    const ticketId = await createTicket({ assigned_to: users.noRead });

    await run(ticketCreated, event('TICKET_CREATED', { ticketId }));

    expect(await scoped.table('internal_notifications').select('user_id')).toEqual([]);
  });

  it('6c. a team assignment notifies only the members who can read the ticket', async () => {
    const teamId = await createTeam([users.restricted, users.agent, users.author]);
    const ticketId = await createTicket({ assigned_to: users.author, assigned_team_id: teamId });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await run(ticketAssigned, event('TICKET_ASSIGNED', { ticketId, userId: users.author, assignedByUserId: users.author, assignedTeamId: teamId }));

    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.agent)).toEqual(['ticket-team-assigned']);
  });

  it('6d. a denied primary assignee does not stop the client or team notifications', async () => {
    const teamId = await createTeam([users.agent]);
    const contact = await scoped.table('users').where({ user_id: users.client }).first('contact_id');
    // Entered long enough ago that this is a later assignment, which also tells the client contact.
    const ticketId = await createTicket({
      assigned_to: users.agent, contact_name_id: contact.contact_id, entered_at: new Date(Date.now() - 3_600_000),
    });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    // The event names a user who is no longer the assignee by the time it is delivered.
    await run(ticketAssigned, event('TICKET_ASSIGNED', { ticketId, userId: users.restricted, assignedByUserId: users.author }));
    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.client)).toEqual(['ticket-agent-assigned-client']);

    await run(ticketAssigned, event('TICKET_ASSIGNED', { ticketId, userId: users.restricted, assignedByUserId: users.author, assignedTeamId: teamId }));
    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.agent)).toEqual(['ticket-team-assigned']);
  });

  const additionalAgent = (ticketId: string, primaryAgentId: string, additionalAgentId: string) =>
    runWithTenant(tenant, () => anyEvent(event('TICKET_ADDITIONAL_AGENT_ASSIGNED', {
      ticketId, primaryAgentId, additionalAgentId, assignedByUserId: users.author,
    })));

  it('6e. a denied additional agent is not told, and the primary agent still is', async () => {
    const ticketId = await createTicket({ assigned_to: users.agent });
    await addResource(ticketId, users.agent, users.restricted);
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await additionalAgent(ticketId, users.agent, users.restricted);

    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.agent)).toEqual(['ticket-additional-agent-added']);
  });

  it('6f. a denied primary agent is not told, and the new agent still is', async () => {
    const ticketId = await createTicket({ assigned_to: users.author });
    await expectAccess(ticketId, [users.restricted], [users.agent]);

    await additionalAgent(ticketId, users.restricted, users.agent);

    expect(await rowsFor(users.restricted)).toEqual([]);
    expect(await templatesFor(users.agent)).toEqual(['ticket-additional-agent-assigned']);
  });

  it('7. a mention reaches neither a user without ticket:read nor an inactive one', async () => {
    const ticketId = await createTicket();

    await addComment(ticketId, body('RBAC-TEXT', [users.noRead, users.inactive, users.author, users.agent]));
    // The author's own mention is skipped; the authorized user is told.
    expect(await templatesFor(users.agent)).toEqual(['user-mentioned-in-comment']);
    expect(await rowsFor(users.noRead)).toEqual([]);
    expect(await rowsFor(users.inactive)).toEqual([]);
  });

  it('8. a restricted user who is assigned the ticket and mentioned is told exactly once', async () => {
    const ticketId = await createTicket({ assigned_to: users.restricted });
    await expectAccess(ticketId, [users.restrictedAssignee], [users.restricted]);

    await addComment(ticketId, body('ASSIGNED-AND-MENTIONED', [users.restricted]));

    expect(await templatesFor(users.restricted)).toEqual(['user-mentioned-in-comment']);
    expect(await rowsFor(users.restrictedAssignee)).toEqual([]);
  });

  it('9a. a requester comment reaches a mentioned client only on a ticket of their own company', async () => {
    const contact = await scoped.table('users').where({ user_id: users.client }).first('contact_id');
    const own = await createTicket({ contact_name_id: contact.contact_id });
    const otherClientId = await createClient(testDb, tenant, 'Another Client');
    const other = await createTicket({ client_id: otherClientId });
    await expectAccess(other, [users.client], [users.agent]);

    await addComment(other, body('OTHER-COMPANY-TEXT', [users.client]));
    await expectNothingLeaked(users.client, 'OTHER-COMPANY-TEXT');

    await addComment(own, body('OWN-COMPANY-TEXT', [users.client]));
    expect(await templatesFor(users.client)).toContain('user-mentioned-in-comment');
  });

  it('9. an internal note is not sent to a mentioned client, even when the payload says it is public', async () => {
    const ticketId = await createTicket();

    await addComment(ticketId, body('INTERNAL-ONLY-TEXT', [users.client, users.agent]), { isInternal: true, payloadIsInternal: false });

    await expectNothingLeaked(users.client, 'INTERNAL-ONLY-TEXT');
    expect(await templatesFor(users.agent)).toContain('user-mentioned-in-comment');
  });

  it('10. the mention email for a new comment is not sent to a user who cannot read the ticket', async () => {
    const ticketId = await createTicket({ assigned_to: users.author });
    await expectAccess(ticketId, [users.restricted], [users.agent]);
    const content = body('MENTION-EMAIL-TEXT', [users.restricted, users.noRead, users.agent]);
    const id = await storedComment(ticketId, content);

    await runWithTenant(tenant, () => mentionEmails(event('TICKET_COMMENT_ADDED', {
      ticketId, comment: { id, content, author: 'Ada Author', isInternal: false },
    }), new Set()));

    expect(sentEmails.map((email) => email.recipientUserId)).toEqual([users.agent]);
    expect(JSON.stringify(sentEmails[0].context)).toContain('MENTION-EMAIL-TEXT');
  });
});
