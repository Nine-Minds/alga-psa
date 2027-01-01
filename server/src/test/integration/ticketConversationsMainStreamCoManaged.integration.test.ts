/**
 * T003 (ticket conversations), co-managed readers: the conversation a partner and the owning tenant
 * read, its files, delivery plans, participation evidence and closing archive hold the main stream only.
 *
 * The named comment is written exactly as the main one is (same author, public flags, same thread
 * audience) and is newer, so the partner could read it: only the main-stream predicate hides it.
 * Stand-ins as in coManagedConversationAuthorShaping: admission wrappers, session expiry, capability
 * gate, auth/session seam, object storage. Comment rows, threads and the reader SQL are real.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

let currentUser: any, testDb: Knex;
const admit = async (db: Knex, actor: any, resource: any, _action: string, work: (context: any) => Promise<unknown>) => {
  const run = (trx: Knex.Transaction) => work({ trx, action: _action, actor: { tenant: actor.tenant, userId: actor.userId }, sessionId: actor.sessionId, resource, redactedFields: [] });
  return (db as any).isTransaction ? run(db as Knex.Transaction) : db.transaction(run);
};
vi.mock('../../../../packages/co-managed/src/sharedWork', async importOriginal => ({ ...(await importOriginal<any>()), withCoManagedSharedWork: admit }));
vi.mock('../../../../packages/co-managed/src/customerWork', async importOriginal => ({ ...(await importOriginal<any>()), withCoManagedCustomerTicket: admit }));
vi.mock('../../../../packages/co-managed/src/sharedWorkIdentity', async importOriginal => ({ ...(await importOriginal<any>()), assertCoManagedSessionUnexpired: async () => {} }));
vi.mock('@alga-psa/core/capability/server', () => ({ requireCapabilityForAction: async () => {} }));
vi.mock('../../lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async (user: any, tenant: string) => ({ kind: 'session', tenant, userId: user.user_id, sessionId: uuidv4() }) }));
vi.mock('@alga-psa/auth', async importOriginal => ({ ...(await importOriginal<any>()),
  withAuth: (action: any) => async (...args: any[]) => action(currentUser, { tenant: currentUser.tenant }, ...args) }));
vi.mock('@alga-psa/db', async importOriginal => ({ ...(await importOriginal<any>()),
  getConnection: async () => testDb, createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant: tenant ?? currentUser?.tenant }),
  withAdminTransaction: async (work: any) => testDb.transaction(work) }));
const BYTES = Buffer.from('file bytes');
vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({ StorageProviderFactory: { createProvider: async () => ({
  download: async () => new Uint8Array(BYTES), upload: async (bytes: Uint8Array, path: string) => ({ path, size: bytes.length }) }) } }));

let db: Knex, owner: string, sponsor: string, ownerUserId: string, sponsorTech: string, mainComment: string, namedComment: string;
let resource: any, requesterUserId: string;
const threads: Record<string, string> = {}, files: Record<string, string> = {};

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection(); testDb = db;
  (globalThis as any).__algaWriteAdmissionResolver = undefined;
  owner = await createTenant(db, 'Owner Co'); sponsor = await createTenant(db, 'Sponsor MSP');
  ownerUserId = await createUser(db, owner, { first_name: 'Dana', last_name: 'Reyes' });
  sponsorTech = await createUser(db, sponsor, { first_name: 'Sam', last_name: 'Tech', user_type: 'internal' });
  const clientId = uuidv4(), ticketId = uuidv4(), relationshipId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4();
  const contactId = uuidv4(), sponsorClientId = uuidv4(), sponsorBoardId = uuidv4(), workId = uuidv4();
  await db('clients').insert({ tenant: owner, client_id: clientId, client_name: 'Acme', billing_cycle: 'monthly', is_tax_exempt: false });
  await db('contacts').insert({ tenant: owner, contact_name_id: contactId, full_name: 'Rita Requester', email: `rita-${contactId}@example.com`, client_id: clientId });
  requesterUserId = await createUser(db, owner, { user_type: 'client', contact_id: contactId });
  const roleId = uuidv4(), permissionId = uuidv4();
  await db('permissions').insert({ tenant: owner, permission_id: permissionId, resource: 'ticket', action: 'read', msp: false, client: true });
  await db('roles').insert({ tenant: owner, role_id: roleId, role_name: 'Portal reader', msp: false, client: true });
  await db('role_permissions').insert({ tenant: owner, role_id: roleId, permission_id: permissionId });
  await db('user_roles').insert({ tenant: owner, user_id: requesterUserId, role_id: roleId });
  await db('clients').insert({ tenant: sponsor, client_id: sponsorClientId, client_name: 'Owner Co', billing_cycle: 'monthly', is_tax_exempt: false });
  await db('boards').insert({ tenant: sponsor, board_id: sponsorBoardId, board_name: 'Shared work', is_default: true, is_inactive: false });
  await db('boards').insert({ tenant: owner, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
  await db('priorities').insert({ tenant: owner, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: ownerUserId });
  await db('statuses').insert({ tenant: owner, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: ownerUserId });
  await db('tickets').insert({ tenant: owner, ticket_id: ticketId, ticket_number: `T-${Date.now()}`, title: 'Shared', client_id: clientId, contact_name_id: contactId,
    board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: ownerUserId });
  await db('co_management_relationships').insert({ tenant: owner, relationship_id: relationshipId, sponsor_tenant: sponsor, sponsor_client_id: sponsorClientId,
    state: 'active', accepted_by: ownerUserId, accepted_at: new Date() });
  // An escalated ticket the partner works on: what delivery, evidence and the archive require.
  await db('co_management_ticket_work').insert({ tenant: owner, relationship_id: relationshipId, ticket_id: ticketId, work_id: workId, revision: 1,
    responsibility: 'customer', can_collaborate: true, first_escalated_at: new Date(), last_transition_at: new Date() });
  await db('co_managed_ticket_references').insert({ tenant: sponsor, reference_id: uuidv4(), customer_tenant: owner, relationship_id: relationshipId,
    ticket_id: ticketId, work_id: workId, client_id: sponsorClientId, board_id: sponsorBoardId, created_at: new Date(), updated_at: new Date() });
  resource = { kind: 'ticket', tenant: owner, relationshipId, id: ticketId };

  const { default: Comment } = await import('../../../../packages/tickets/src/models/comment');
  const write = (text: string) => Comment.insert(db, owner, { ticket_id: ticketId, is_internal: false, is_resolution: false,
    user_id: ownerUserId, author_type: 'internal', note: text, markdown_content: text } as any);
  mainComment = await write('mainline reply');
  namedComment = await write('namedsecret reply');
  const conversationId = uuidv4();
  await db('conversations').insert({ tenant: owner, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId,
    name: 'Vendor: case 4471', kind: 'internal', audience: 'organization_private', created_by: ownerUserId, creation_operation_id: uuidv4() });
  const { retainCoManagedConversationParticipation } = await import('../../../../packages/co-managed/src/conversationParticipationEvidence');
  for (const [commentId, name] of [[mainComment, 'mainline.txt'], [namedComment, 'namedsecret.txt']]) {
    const { thread_id: threadId } = await db('comments').where({ tenant: owner, comment_id: commentId }).first('thread_id');
    const attachmentId = uuidv4();
    threads[commentId] = threadId; files[commentId] = attachmentId;
    await db('co_management_conversation_attachments').insert({ tenant: owner, attachment_id: attachmentId, customer_tenant: owner,
      relationship_id: relationshipId, ticket_id: ticketId, thread_id: threadId, comment_id: commentId, actor_tenant: owner, actor_user_id: ownerUserId,
      file_name: name, mime_type: 'text/plain', file_size: BYTES.length, content_hash: createHash('sha256').update(BYTES).digest('hex'),
      request_hash: 'a'.repeat(64), storage_path: `co-management/${owner}/${attachmentId}`, status: 'ready', ready_at: new Date() });
    // Evidence of both, taken before the second thread is named: the archive must not trust it for the file.
    await db.transaction(trx => retainCoManagedConversationParticipation(trx, owner, { eventId: uuidv4(), eventType: 'TICKET_COMMENT_ADDED',
      ticketId, commentId, threadId, occurredAt: new Date() }));
  }
  await db('comment_threads').where({ tenant: owner, thread_id: threads[namedComment] }).update({ conversation_id: conversationId });
}, 600_000);

afterAll(async () => { await db?.destroy(); });

describe('co-managed ticket conversation', () => {
  it.each(['getCoManagedTicketConversationAction', 'getCoManagedTicketConversationScreenAction'] as const)('%s shows the partner and the owner the main stream only', async name => {
    const actions = await import('../../lib/actions/coManagedTicketConversationActions');
    for (const [tenant, user_id] of [[sponsor, sponsorTech], [owner, ownerUserId]]) {
      currentUser = { user_id, tenant, user_type: 'internal' };
      const page = await actions[name](resource) as any;
      expect(page.items.map((item: any) => item.commentId)).toEqual([mainComment]);
      expect(JSON.stringify(page)).not.toContain('namedsecret');
    }
  });
});

describe('co-managed files, delivery and evidence', () => {
  const evidence = (operationId: string) => db('co_managed_participation_evidence')
    .where({ tenant: sponsor, operation_id: operationId, source_type: 'conversation' });
  const refused = async (work: Promise<unknown>) => {
    const { CoManagedSharedWorkError } = await import('../../../../packages/co-managed/src/sharedWorkIdentity');
    await expect(work).rejects.toBeInstanceOf(CoManagedSharedWorkError);
  };

  it('the partner and the owner list and open files of a main-stream comment only', async () => {
    const { listCoManagedConversationAttachments, downloadCoManagedConversationAttachment } = await import('../../../../packages/co-managed/src/conversationAttachments');
    for (const [tenant, userId] of [[sponsor, sponsorTech], [owner, ownerUserId]]) {
      const actor = { kind: 'session', tenant, userId, sessionId: uuidv4() } as any;
      const ref = (commentId: string) => ({ storeTenant: owner, threadId: threads[commentId], commentId });
      const open = (commentId: string) => downloadCoManagedConversationAttachment(db, actor, resource, { ...ref(commentId), attachmentId: files[commentId] }, async () => BYTES);
      expect((await listCoManagedConversationAttachments(db, actor, resource, ref(mainComment))).map(file => file.attachmentId)).toEqual([files[mainComment]]);
      expect((await open(mainComment)).attachment.fileName).toBe('mainline.txt');
      await refused(listCoManagedConversationAttachments(db, actor, resource, ref(namedComment)));
      await refused(open(namedComment));
    }
  });

  it('the requester lists files of a main-stream comment only', async () => {
    const { listPortalConversationAttachments } = await import('../../lib/co-managed/portalAttachments');
    const sessionId = uuidv4();
    await db('sessions').insert({ tenant: owner, session_id: sessionId, user_id: requesterUserId, created_at: db.fn.now(), expires_at: db.raw("now() + interval '1 day'") });
    const list = (commentId: string) => listPortalConversationAttachments(db, { kind: 'session', tenant: owner, userId: requesterUserId, sessionId } as any,
      { ticketId: resource.id, threadId: threads[commentId], commentId });
    expect((await list(mainComment)).map(file => file.attachmentId)).toEqual([files[mainComment]]);
    await refused(list(namedComment));
  });

  it('a delivery is planned for a main-stream comment only', async () => {
    const { createCoManagedDeliveryProvider } = await import('../../../../packages/co-managed/src/deliveryProvider');
    const provider = createCoManagedDeliveryProvider();
    expect(await provider.planTicketComment(owner, resource.id, mainComment)).toMatchObject({ threadId: threads[mainComment], audience: 'requester' });
    expect(await provider.planTicketComment(owner, resource.id, namedComment)).toBeNull();
  });

  it('evidence is captured from a main-stream comment only, by event and by snapshot', async () => {
    const { retainCoManagedConversationParticipation, retainCoManagedSharedConversationBeforeReduction } =
      await import('../../../../packages/co-managed/src/conversationParticipationEvidence');
    const captured = async (operationId: string) => (await evidence(operationId)).map((row: any) => row.payload.commentId);
    for (const commentId of [mainComment, namedComment]) {
      const eventId = uuidv4();
      await db.transaction(trx => retainCoManagedConversationParticipation(trx, owner, { eventId, eventType: 'TICKET_COMMENT_UPDATED',
        ticketId: resource.id, commentId, threadId: threads[commentId], occurredAt: new Date() }));
      expect(await captured(eventId)).toEqual(commentId === mainComment ? [mainComment] : []);
    }
    // A snapshot skips a comment whose latest state is already held, so both change first.
    await db('comments').where({ tenant: owner }).whereIn('comment_id', [mainComment, namedComment]).update({ updated_at: new Date(Date.now() + 1000) });
    const operationId = uuidv4();
    await db.transaction(trx => retainCoManagedSharedConversationBeforeReduction(trx, resource, operationId));
    expect(await captured(operationId)).toEqual([mainComment]);
  });

  it('the closing archive keeps the file of a main-stream comment only', async () => {
    const { finalizeCoManagedArchive } = await import('../../../../packages/co-managed/src/archiveFinalization');
    const context = { sponsorTenant: sponsor, customerTenant: owner, relationshipId: resource.relationshipId, operationId: uuidv4(),
      cutoffAt: new Date(Date.now() + 60_000), retentionFailures: [] };
    await db.transaction(trx => finalizeCoManagedArchive({ ...context, trx } as any));
    expect(context.retentionFailures).toEqual([]);
    expect(await db('co_managed_archive_files').where({ tenant: sponsor, customer_tenant: owner }).pluck('attachment_id')).toEqual([files[mainComment]]);
  });
});
