/**
 * T003 (ticket conversations), co-managed reader: the conversation a partner and the owning tenant
 * read shows the main stream only.
 *
 * The named comment is written exactly as the main one is (same author, public flags, same thread
 * audience) and is newer, so the partner could read it: only the main-stream predicate hides it.
 * Stand-ins as in coManagedConversationAuthorShaping: admission wrappers, session expiry, capability
 * gate, auth/session seam. Comment rows, threads and the reader SQL are real.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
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
  getConnection: async () => testDb, createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant: tenant ?? currentUser?.tenant }) }));

let db: Knex, owner: string, sponsor: string, ownerUserId: string, sponsorTech: string, mainComment: string, namedComment: string;
let resource: any;

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection(); testDb = db;
  (globalThis as any).__algaWriteAdmissionResolver = undefined;
  owner = await createTenant(db, 'Owner Co'); sponsor = await createTenant(db, 'Sponsor MSP');
  ownerUserId = await createUser(db, owner, { first_name: 'Dana', last_name: 'Reyes' });
  sponsorTech = await createUser(db, sponsor, { first_name: 'Sam', last_name: 'Tech', user_type: 'internal' });
  const clientId = uuidv4(), ticketId = uuidv4(), relationshipId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4();
  await db('clients').insert({ tenant: owner, client_id: clientId, client_name: 'Acme', billing_cycle: 'monthly', is_tax_exempt: false });
  await db('boards').insert({ tenant: owner, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
  await db('priorities').insert({ tenant: owner, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: ownerUserId });
  await db('statuses').insert({ tenant: owner, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: ownerUserId });
  await db('tickets').insert({ tenant: owner, ticket_id: ticketId, ticket_number: `T-${Date.now()}`, title: 'Shared', client_id: clientId,
    board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: ownerUserId });
  await db('co_management_relationships').insert({ tenant: owner, relationship_id: relationshipId, sponsor_tenant: sponsor, sponsor_client_id: uuidv4() });
  resource = { kind: 'ticket', tenant: owner, relationshipId, id: ticketId };

  const { default: Comment } = await import('../../../../packages/tickets/src/models/comment');
  const write = (text: string) => Comment.insert(db, owner, { ticket_id: ticketId, is_internal: false, is_resolution: false,
    user_id: ownerUserId, author_type: 'internal', note: text, markdown_content: text } as any);
  mainComment = await write('mainline reply');
  namedComment = await write('namedsecret reply');
  const conversationId = uuidv4();
  await db('conversations').insert({ tenant: owner, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId,
    name: 'Vendor: case 4471', kind: 'internal', audience: 'organization_private', created_by: ownerUserId, creation_operation_id: uuidv4() });
  const { thread_id: threadId } = await db('comments').where({ tenant: owner, comment_id: namedComment }).first('thread_id');
  await db('comment_threads').where({ tenant: owner, thread_id: threadId }).update({ conversation_id: conversationId });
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
