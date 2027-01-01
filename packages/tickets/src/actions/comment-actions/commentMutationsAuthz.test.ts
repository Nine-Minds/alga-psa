// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createComment, updateComment, deleteComment, cancelScheduledComment, rescheduleScheduledComment } from './commentActions';
import { summarizeTicketActivityHistory } from '../../lib/ticketChangeCounts';
import { toggleCommentReaction, getCommentsReactionsBatch } from './commentReactionActions';
import { publishTicketUpdate } from '../../lib/liveUpdates';
import * as ticketAuthz from '../../lib/ticketRecordAuthorization';
import { cancelScheduledJob, scheduleJobAt } from '@alga-psa/core';
import { withdrawCommentAttachments } from '@shared/lib/ticketCommentAttachments';

// Real authorization kernel + real ticketRecordAuthorization; only the DB and the
// contact-visibility resolver are faked.

let currentUser: any;
let ticketRow: Record<string, unknown> | null;
let commentRow: Record<string, unknown> | null;
let writes: Array<{ table: string; op: string; value?: any }>;
// Rows returned by multi-row (awaited) queries, keyed by table. Unset => [].
let listRows: Record<string, any[]> = {};

const hasPermissionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
const commentUpdate = vi.fn();
const commentDelete = vi.fn();
const commentInsert = vi.fn();
const activityWrites: any[] = [];
let commentAuthorType = 'client';
let parentThreadRow: Record<string, unknown> | null = null;
let bundleRules: any[] = [];

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) => action(currentUser, { tenant: 'tenant-1' }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
  getCurrentUser: vi.fn(async () => null),
}));
const governedMock = vi.hoisted(() => vi.fn(async (..._args: any[]) => false));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({
  isResolverGovernedUser: (...args: any[]) => governedMock(...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...args: any[]) => hasPermissionMock(...args) }));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: (...args: any[]) => hasPermissionMock(...args) }));
vi.mock('@alga-psa/shared/lib/ticketActivity', () => ({
  TICKET_ACTIVITY_ACTOR: { USER: 'USER' },
  TICKET_ACTIVITY_ENTITY: { COMMENT: 'COMMENT' },
  TICKET_ACTIVITY_EVENT: { COMMENT_UPDATED: 'TICKET_COMMENT_UPDATED' },
  TICKET_ACTIVITY_SOURCE: { UI: 'UI' },
  writeTicketActivity: vi.fn(async (_trx: unknown, entry: any) => { activityWrites.push(entry); }),
}));

function makeBuilder(table: string) {
  const builder: any = new Proxy(function () {}, {
    get(_t, prop: string) {
      if (prop === 'then') return (resolve: any) => resolve(listRows[table] ?? []);
      if (prop === 'first') {
        return async () => (table === 'tickets' ? ticketRow ?? undefined : table === 'comments' ? commentRow ?? undefined : table === 'comments as parent' ? parentThreadRow ?? undefined : undefined);
      }
      if (prop === 'insert' || prop === 'update' || prop === 'del' || prop === 'delete') {
        return (value?: any) => {
          writes.push({ table, op: prop, value });
          return Promise.resolve([]);
        };
      }
      return () => builder;
    },
  });
  return builder;
}
function makeTrx() {
  const trx: any = (table: string) => makeBuilder(table);
  trx.raw = async () => ({ rows: [] });
  trx.isTransaction = true;
  trx.fn = { now: () => new Date() };
  return trx;
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  registerAfterCommit: vi.fn(),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
    subquery: (table: string) => conn(table),
    tenantJoin: (query: any) => query,
    unscoped: (table: string) => conn(table),
    scoped: (table: string) => ({ builder: conn(table) }),
  }),
}));
vi.mock('../../models/comment', () => ({
  default: {
    get: vi.fn(async () => commentRow),
    insertRecord: async (...args: any[]) => ({ ...args[2], comment_id: await commentInsert(...args), thread_id: 'thread-1' }),
    update: (...args: any[]) => commentUpdate(...args),
    deleteRecord: (trx: any, tenant: string, row: any) => commentDelete(trx, tenant, row.comment_id),
  },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/shared/lib/ticketCommentAttachments', () => ({ persistCommentPublication: vi.fn() }));
vi.mock('@shared/lib/ticketCommentAttachments', () => ({ withdrawCommentAttachments: vi.fn() }));
vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({ convertBlockNoteToMarkdown: vi.fn(async () => 'md') }));
vi.mock('@alga-psa/core', () => ({ scheduleJobAt: vi.fn(), cancelScheduledJob: vi.fn() }));
vi.mock('../../lib/ticketRecordAuthorization', async (importActual) => {
  const actual: any = await importActual();
  return { ...actual, authorizeTicketRecordAccessConcealed: vi.fn(actual.authorizeTicketRecordAccessConcealed) };
});
// These cases cover the rules that follow the client comment gate. The gate itself needs real row locks and is
// covered in server/src/test/integration/portalCommentMutationGate.integration.test.ts; here the comment is visible.
vi.mock('../../lib/portalCommentMutationGate', () => ({
  lockPortalCommentForMutation: vi.fn(async () => ({})),
  PortalCommentRefusedError: class extends Error {},
}));
vi.mock('../../lib/liveUpdates', () => ({ publishTicketUpdate: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({
  getClientContactVisibilityContext: async () => ({
    effectiveTicketScope: 'contact', ticketScope: 'contact', contactId: 'contact-1', clientId: 'client-1',
    visibleBoardIds: ['board-1'], grantedTicketProfileIds: [], isClientAdmin: false, visibilityGroupIds: ['g'],
  }),
}));
vi.mock('@alga-psa/shared/lib/tickets/responseState', () => ({
  resolveCommentAuthor: vi.fn(async () => ({ authorType: commentAuthorType })),
  applyCommentResponseState: vi.fn(async () => ({ previousState: null, newState: null })),
}));
vi.mock('../../lib/cannedResponses/commentMerge', () => ({ resolveCommentMergeTokens: vi.fn(async (_t: any, _n: any, _a: any, _b: any, _c: any, note: string) => note) }));
vi.mock('../../lib/workflowTicketCommunicationEvents', () => ({ buildTicketCommunicationWorkflowEvents: vi.fn(() => []), publishTicketCommunicationWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/db/commentEventRegistry', () => ({ publishCommentEvent: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/tickets/actions/ticketBundleUtils', () => ({ maybeReopenBundleMasterFromChildReply: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/authorization/bundles/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>()),
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => bundleRules),
  authorizationEvaluationSnapshotQuery: vi.fn(() => ({ as: () => null })),
  loadAuthorizationEvaluationSnapshot: vi.fn(async () => ({
    roleIds: [], teamIds: [], managedUserIds: [], rules: bundleRules.map((r) => ({ rule_id: r.id, resource_type: r.resource, action: r.action, template_key: r.templateKey, constraint_key: r.constraintKey ?? null, config: {} })),
  })),
}));

const commentId = '2f037fa4-2b2a-4033-b804-10e6f6752330';
const missingCommentId = '085ab9ab-244a-405e-9186-049f58c8bf3c';
const visibleCommentId = '786f4409-25c5-45d3-a4e6-39ec897eb569';
const hiddenCommentId = '1e8cd91b-e404-4af7-adde-617df91cdfca';
const client = { user_id: 'client-user-1', user_type: 'client', tenant: 'tenant-1', contact_id: 'contact-1', clientId: 'client-1', roles: [{ role_id: 'rc' }] };
const ownTicket = { ticket_id: 'ticket-1', tenant: 'tenant-1', client_id: 'client-1', board_id: 'board-1', contact_name_id: 'contact-1', billing_profile_id: null, attributes: {}, assigned_to: null, entered_by: 'x', assigned_team_id: null };
const foreignTicket = { ...ownTicket, ticket_id: 'ticket-2', client_id: 'client-2', contact_name_id: 'contact-9' };
// A comment the client authored (e.g. planted through the old unguarded path) on a ticket it cannot see.
const ownComment = (ticket_id: string) => ({ comment_id: commentId, ticket_id, user_id: 'client-user-1', note: 'x', is_internal: false, publish_state: 'published', thread_id: 'th-1', deleted_at: null, tenant: 'tenant-1' });

// A bundle-restricted MSP user: ticket read+update narrowed to own_or_assigned records.
const mspUser = { user_id: 'i-1', user_type: 'internal', tenant: 'tenant-1', roles: [] };
const ownOrAssignedRules = ['read', 'update'].map((action) => ({ id: `rule-${action}`, resource: 'ticket', action, templateKey: 'own_or_assigned' }));
// Neither entered by nor assigned to i-1 (ownTicket is entered_by 'x', unassigned).
const mspOwnComment = (ticket_id: string) => ({ comment_id: commentId, ticket_id, user_id: 'i-1', note: 'x', is_internal: false, tenant: 'tenant-1' });

describe('comment mutations: client principals need record access to the owning ticket', () => {
  beforeEach(() => {
    writes = [];
    activityWrites.length = 0;
    listRows = {};
    vi.mocked(ticketAuthz.authorizeTicketRecordAccessConcealed).mockClear();
    commentInsert.mockReset().mockResolvedValue('new-comment-id');
    commentAuthorType = 'client';
    parentThreadRow = null;
    bundleRules = [];
    currentUser = client;
    ticketRow = foreignTicket;
    commentRow = ownComment('ticket-2');
    hasPermissionMock.mockReset().mockResolvedValue(true);
    governedMock.mockReset().mockResolvedValue(false);
    commentUpdate.mockReset();
    commentDelete.mockReset().mockImplementation(() => {
      writes.push({ table: 'comments', op: 'delete' });
    });
    createTenantKnexMock.mockReset().mockResolvedValue({ knex: { raw: (sql: string) => sql }, tenant: 'tenant-1' });
    withTransactionMock.mockReset().mockImplementation(async (_k: any, cb: any) => cb(makeTrx()));
  });

  it('updateComment: rejects a client editing their own comment on a ticket they cannot see', async () => {
    const result: any = await updateComment(commentId, { note: 'edited' }).catch((e) => e);
    expect(JSON.stringify(result?.message ?? result)).toMatch(/denied|permission/i);
    expect(commentUpdate).not.toHaveBeenCalled();
  });

  it('updateComment: still lets a client edit their own comment on a visible ticket', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');
    await updateComment(commentId, { note: 'edited' });
    expect(commentUpdate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ticketAuthz.authorizeTicketRecordAccessConcealed).mock.calls.at(-1)?.[0]).toMatchObject({ action: 'update' });
  });

  it('updateComment: ignores client attempts to change authorship and publication metadata', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');
    await updateComment(commentId, {
      note: 'edited',
      is_resolution: true,
      user_id: 'another-user',
      author_type: 'internal',
      publish_state: 'published',
      scheduled_publish_at: '2030-01-01T00:00:00.000Z',
      deleted_at: '2030-01-01T00:00:00.000Z',
    } as any);
    expect(commentUpdate).toHaveBeenCalledTimes(1);
    expect(commentUpdate.mock.calls[0][3]).toEqual(expect.objectContaining({ note: 'edited', markdown_content: 'md' }));
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('user_id');
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('author_type');
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('publish_state');
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('scheduled_publish_at');
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('deleted_at');
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('is_resolution');
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('is_internal');
  });

  it('updateComment: ignores client attempts to change comment visibility', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');
    await updateComment(commentId, { note: 'edited', is_internal: true });
    expect(commentUpdate).toHaveBeenCalledTimes(1);
    expect(commentUpdate.mock.calls[0][3]).toEqual(expect.objectContaining({ note: 'edited', markdown_content: 'md' }));
    expect(commentUpdate.mock.calls[0][3]).not.toHaveProperty('is_internal');
  });

  it('updateComment: allows an MSP to change resolution and visibility flags', async () => {
    ticketRow = ownTicket;
    commentRow = { ...ownComment('ticket-1'), user_id: 'msp-user', author_type: 'internal' };
    currentUser = { user_id: 'msp-user', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    await updateComment(commentId, { note: 'edited by MSP', is_resolution: true, is_internal: true });
    expect(commentUpdate).toHaveBeenCalledTimes(1);
    expect(commentUpdate.mock.calls[0][3]).toMatchObject({ note: 'edited by MSP', markdown_content: 'md', is_resolution: true, is_internal: true });
  });

  it('updateComment: authorship does not bypass ticket:update', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');
    hasPermissionMock.mockResolvedValue(false);
    await expect(updateComment(commentId, { note: 'edited' })).resolves.toMatchObject({ permissionError: expect.any(String) });
    expect(commentUpdate).not.toHaveBeenCalled();
  });

  it('deleteComment: authorship does not bypass ticket:delete', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');
    hasPermissionMock.mockImplementation(async (_user: any, _resource: string, action: string) => action !== 'delete');
    await expect(deleteComment(commentId)).resolves.toMatchObject({ permissionError: expect.any(String) });
    expect(hasPermissionMock).toHaveBeenCalledWith(client, 'ticket', 'delete', expect.anything());
    expect(commentDelete).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  // A seat technician (a governed subject) deletes their own comment on a ticket they may work, as on a project task.
  describe('a governed author (a co-managed seat technician)', () => {
    const seatUser = { user_id: 'seat-1', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    const seatComment = { comment_id: commentId, ticket_id: 'ticket-1', user_id: 'seat-1', note: 'x', is_internal: false, tenant: 'tenant-1' };
    const noTicketDelete = async (_user: any, _resource: string, action: string) => action !== 'delete';

    beforeEach(() => {
      governedMock.mockResolvedValue(true);
      currentUser = seatUser;
      ticketRow = ownTicket;
      // A seat technician never holds a ticket delete.
      hasPermissionMock.mockImplementation(noTicketDelete);
    });

    it('deletes their own comment with ticket update rights, without ticket:delete', async () => {
      commentRow = seatComment;
      await deleteComment(commentId);
      expect(vi.mocked(ticketAuthz.authorizeTicketRecordAccessConcealed).mock.calls.at(-1)?.[0]).toMatchObject({ action: 'update' });
      expect(commentDelete).toHaveBeenCalledTimes(1);
    });

    it('asks whether the subject is governed only after the delete rules refuse', async () => {
      currentUser = mspUser;
      commentRow = mspOwnComment('ticket-1');
      hasPermissionMock.mockResolvedValue(true);
      await deleteComment(commentId);
      expect(governedMock).not.toHaveBeenCalled();
      expect(commentDelete).toHaveBeenCalledTimes(1);
    });

    it('cannot delete anyone else\'s comment, including one with no author', async () => {
      commentRow = { ...seatComment, user_id: 'msp-user' };
      await expect(deleteComment(commentId)).resolves.toMatchObject({ actionError: 'You can only edit your own comments' });
      commentRow = { ...seatComment, user_id: null };
      await expect(deleteComment(commentId)).resolves.toMatchObject({ actionError: 'You can only delete your own comments' });
      expect(commentDelete).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    });

    it('cannot delete their own comment on a ticket they may not update', async () => {
      commentRow = seatComment;
      hasPermissionMock.mockResolvedValue(false);
      await expect(deleteComment(commentId)).resolves.toMatchObject({ permissionError: expect.any(String) });
      expect(commentDelete).not.toHaveBeenCalled();
    });
  });

  it('deleteComment: still checks ticket:delete for an orphaned comment', async () => {
    ticketRow = null;
    commentRow = { ...ownComment('ticket-1'), ticket_id: null };
    hasPermissionMock.mockResolvedValue(false);

    await expect(deleteComment(commentId)).resolves.toMatchObject({ permissionError: expect.any(String) });

    expect(hasPermissionMock).toHaveBeenCalledWith(client, 'ticket', 'delete', expect.anything());
    expect(commentDelete).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('deleteComment: denies an author when an exact delete rule denies a ticket allowed by update rules', async () => {
    currentUser = mspUser;
    commentRow = mspOwnComment('ticket-1');
    ticketRow = { ...ownTicket, assigned_to: 'i-1', entered_by: 'another-user' };
    bundleRules = [
      { id: 'update-assigned', resource: 'ticket', action: 'update', templateKey: 'assigned' },
      { id: 'delete-own', resource: 'ticket', action: 'delete', templateKey: 'own' },
    ];

    // The ticket is readable, so the refusal names the comment delete rather than hiding the ticket.
    await expect(deleteComment(commentId)).resolves.toMatchObject({ permissionError: 'Permission denied: Cannot delete comment' });

    expect(vi.mocked(ticketAuthz.authorizeTicketRecordAccessConcealed).mock.calls.at(-1)?.[0]).toMatchObject({ action: 'delete' });
    expect(commentRow).toMatchObject({ comment_id: commentId, ticket_id: 'ticket-1' });
    expect(commentDelete).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('deleteComment: allows an author with delete-specific ticket record access', async () => {
    currentUser = mspUser;
    commentRow = mspOwnComment('ticket-1');
    ticketRow = { ...ownTicket, entered_by: 'i-1' };
    bundleRules = [
      { id: 'update-assigned', resource: 'ticket', action: 'update', templateKey: 'assigned' },
      { id: 'delete-own', resource: 'ticket', action: 'delete', templateKey: 'own' },
    ];

    await deleteComment(commentId);

    expect(vi.mocked(ticketAuthz.authorizeTicketRecordAccessConcealed).mock.calls.at(-1)?.[0]).toMatchObject({ action: 'delete' });
    expect(hasPermissionMock).toHaveBeenCalledTimes(1);
    expect(hasPermissionMock).toHaveBeenCalledWith(mspUser, 'ticket', 'delete', expect.anything());
    expect(commentDelete).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([
      { table: 'comment_reactions', op: 'delete', value: undefined },
      { table: 'email_reply_tokens', op: 'update', value: { comment_id: null } },
      { table: 'comments', op: 'delete' },
    ]);
  });

  it('keeps an own comment edit out of external recovery activity', async () => {
    currentUser = { user_id: 'editor-1', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    commentRow = { ...ownComment('ticket-1'), user_id: 'editor-1' };
    ticketRow = ownTicket;
    commentUpdate.mockResolvedValue({ ...commentRow, note: 'edited by viewer' });
    await updateComment(commentId, { note: 'edited by viewer' });

    const audit = activityWrites[0];
    expect(audit).toMatchObject({ actor: { userId: 'editor-1' }, ticketId: 'ticket-1' });
    const history = summarizeTicketActivityHistory({
      entries: [{ actorUserId: audit.actor.userId, occurredAt: new Date().toISOString() }],
      currentUserId: 'editor-1',
      listSince: 0,
    });
    expect(history.listActivityActors).toEqual([]);
  });

  it('deleteComment: rejects a client deleting their own comment on a ticket they cannot see', async () => {
    const result: any = await deleteComment(commentId).catch((e) => e);
    expect(JSON.stringify(result?.message ?? result)).toMatch(/denied|permission/i);
    expect(commentDelete).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('deleteComment: clears email reply references before deleting the comment', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');

    await deleteComment(commentId);

    expect(writes).toEqual([
      { table: 'comment_reactions', op: 'delete', value: undefined },
      { table: 'email_reply_tokens', op: 'update', value: { comment_id: null } },
      { table: 'comments', op: 'delete' },
    ]);
  });

  it('toggleCommentReaction: rejects a client reacting on a comment of a ticket they cannot see', async () => {
    listRows = { comments: [commentRow] };
    const result: any = await toggleCommentReaction(commentId, '👍').catch((e) => e);
    expect(String(result?.message ?? result)).toMatch(/Permission denied/);
    expect(writes).toEqual([]);
  });

  it('toggleCommentReaction: gives a client the same denial for a missing comment', async () => {
    commentRow = null;
    const result: any = await toggleCommentReaction(missingCommentId, '👍').catch((e) => e);
    expect(String(result?.message ?? result)).toMatch(/Permission denied/);
  });

  it('toggleCommentReaction: allows a client on a visible ticket', async () => {
    ticketRow = ownTicket;
    commentRow = ownComment('ticket-1');
    listRows = { comments: [commentRow] };
    await expect(toggleCommentReaction(commentId, '👍')).resolves.toEqual({ added: true });
  });

  describe('bundle-restricted MSP principals (own_or_assigned)', () => {
    const DENIED = 'Permission denied: Cannot access ticket';
    beforeEach(() => {
      currentUser = mspUser;
      bundleRules = ownOrAssignedRules;
      ticketRow = ownTicket; // not entered by / assigned to i-1
      commentRow = mspOwnComment('ticket-1');
      listRows = { comments: [commentRow] };
    });

    it('updateComment: denies an MSP author editing a comment on a ticket they cannot see', async () => {
      const result: any = await updateComment(commentId, { note: 'edited' }).catch((e) => e);
      expect(result?.actionError).toContain('Ticket not found');
      expect(commentUpdate).not.toHaveBeenCalled();
    });

    it('updateComment: allows an MSP author on an assigned ticket', async () => {
      ticketRow = { ...ownTicket, assigned_to: 'i-1' };
      await updateComment(commentId, { note: 'edited' });
      expect(commentUpdate).toHaveBeenCalledTimes(1);
    });

    it('deleteComment: denies an MSP author deleting a comment on a ticket they cannot see', async () => {
      const result: any = await deleteComment(commentId).catch((e) => e);
      expect(result?.actionError).toContain('Ticket not found');
      expect(commentDelete).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    });

    it('toggleCommentReaction: denies an MSP user reacting on a ticket they cannot see', async () => {
      const result: any = await toggleCommentReaction(commentId, '👍').catch((e) => e);
      expect(String(result?.message ?? result)).toMatch(/Permission denied/);
      expect(writes).toEqual([]);
    });

    it('toggleCommentReaction: gives an MSP user the same denial for a missing comment', async () => {
      commentRow = null;
      listRows = { comments: [] };
      const result: any = await toggleCommentReaction(missingCommentId, '👍').catch((e) => e);
      expect(String(result?.message ?? result)).toMatch(/Permission denied/);
    });

    it('toggleCommentReaction: allows an MSP user on an assigned ticket', async () => {
      ticketRow = { ...ownTicket, assigned_to: 'i-1' };
      await expect(toggleCommentReaction(commentId, '👍')).resolves.toEqual({ added: true });
      expect(publishTicketUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
        updatedBy: { userId: 'i-1', displayName: 'Unknown User' },
      }));
    });
  });

  it('toggleCommentReaction: internal MSP users are now ticket-authorized (update) and may react to internal comments', async () => {
    currentUser = { user_id: 'i-1', user_type: 'internal', tenant: 'tenant-1', roles: [] };
    bundleRules = [];
    ticketRow = { ...ownTicket, assigned_to: 'i-1' };
    commentRow = { ...ownComment('ticket-1'), is_internal: true };
    listRows = { comments: [commentRow] };
    await expect(toggleCommentReaction(commentId, '👍')).resolves.toEqual({ added: true });
  });

  describe('toggleCommentReaction: comment-level visibility for clients', () => {
    beforeEach(() => { ticketRow = ownTicket; });
    const deniedFor = async (overrides: Record<string, unknown>, thread?: Record<string, unknown>) => {
      commentRow = { ...ownComment('ticket-1'), ...overrides };
      listRows = { comments: [commentRow], comment_threads: thread ? [thread] : [] };
      const result: any = await toggleCommentReaction(commentId, '👍').catch((e) => e);
      expect(String(result?.message ?? result)).toBe('Permission denied: Cannot access ticket');
      expect(writes).toEqual([]);
    };
    const allowedFor = async (overrides: Record<string, unknown>) => {
      commentRow = { ...ownComment('ticket-1'), ...overrides };
      listRows = { comments: [commentRow], comment_threads: [{ thread_id: 'th-1', is_internal: false }] };
      await expect(toggleCommentReaction(commentId, '👍')).resolves.toEqual({ added: true });
    };

    it('denies an internal comment on a ticket the client can see (no insert)', async () => {
      await deniedFor({ is_internal: true });
    });
    it('denies a comment in an internal thread', async () => {
      await deniedFor({}, { thread_id: 'th-1', is_internal: true });
    });
    it('denies an unpublished (scheduled) comment', async () => {
      await deniedFor({ publish_state: 'scheduled' });
    });
    it('denies a soft-deleted comment', async () => {
      await deniedFor({ deleted_at: '2030-01-01T00:00:00Z' });
    });
    it('allows a published, non-internal requester-audience comment (collaboration_audience requester <=> is_internal false)', async () => {
      await allowedFor({ is_internal: false });
    });
    it('fails closed for a comment with no ticket', async () => {
      await deniedFor({ ticket_id: null });
    });
  });

  describe('getCommentsReactionsBatch', () => {
    const visible = { ...ownComment('ticket-1'), comment_id: visibleCommentId };
    const hidden = { ...ownComment('ticket-1'), comment_id: hiddenCommentId, is_internal: true };
    beforeEach(() => {
      ticketRow = ownTicket;
      createTenantKnexMock.mockResolvedValue({ knex: makeTrx(), tenant: 'tenant-1' });
      listRows = {
        comments: [visible, hidden],
        comment_threads: [{ thread_id: 'th-1', is_internal: false }],
        comment_reactions: [{ comment_id: visibleCommentId, emoji: '👍', user_id: 'u-a' }],
        users: [{ user_id: 'u-a', first_name: 'Ann', last_name: 'A' }],
      };
    });

    it('returns reactions only for the visible comment and no names from the hidden one', async () => {
      const result = await getCommentsReactionsBatch([visibleCommentId, hiddenCommentId]);
      expect(Object.keys(result.reactions)).toEqual([visibleCommentId]);
      expect(Object.keys(result.userNames)).toEqual(['u-a']);
    });

    it('queries reactions only for authorized IDs', async () => {
      const seen: any[] = [];
      const trx = makeTrx();
      listRows.comment_reactions = [
        { comment_id: visibleCommentId, emoji: '👍', user_id: 'u-a' },
        { comment_id: hiddenCommentId, emoji: '🎉', user_id: 'u-secret' },
      ];
      // The fake returns whatever rows we list, so assert on the filter argument instead.
      const origTable = trx;
      const wrapped: any = (t: string) => {
        const b = origTable(t);
        if (t !== 'comment_reactions') return b;
        return new Proxy(b, { get(target, prop: string) {
          if (prop === 'whereIn') return (...a: any[]) => { seen.push(a); return target; };
          return target[prop];
        } });
      };
      wrapped.raw = (sql: string) => sql;
      createTenantKnexMock.mockResolvedValue({ knex: wrapped, tenant: 'tenant-1' });
      await getCommentsReactionsBatch([visibleCommentId, hiddenCommentId]);
      expect(seen[0]).toEqual(['comment_id', [visibleCommentId]]);
    });

    it('returns empty (no throw) for comments on a ticket the caller cannot see', async () => {
      ticketRow = foreignTicket;
      listRows.comments = [{ ...visible, ticket_id: 'ticket-2' }];
      await expect(getCommentsReactionsBatch([visibleCommentId])).resolves.toEqual({ reactions: {}, userNames: {} });
    });

    it('returns empty for missing IDs', async () => {
      listRows.comments = [];
      await expect(getCommentsReactionsBatch([missingCommentId])).resolves.toEqual({ reactions: {}, userNames: {} });
    });

    it('authorizes once per ticket, not once per comment', async () => {
      const ids = [visibleCommentId, hiddenCommentId, commentId];
      listRows.comments = ids.map((id) => ({ ...visible, comment_id: id }));
      await getCommentsReactionsBatch(ids);
      const spy = vi.mocked(ticketAuthz.authorizeTicketRecordAccessConcealed);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toMatchObject({ ticketId: 'ticket-1', action: 'read' });
    });
  });

  describe('createComment', () => {
    const DENIED = 'Permission denied: Cannot access ticket';
    const newComment = (ticket_id: string, extra: Record<string, unknown> = {}): any => ({ ticket_id, note: 'hello', is_internal: false, ...extra });
    const outcome = async (c: any) => createComment(c, null).then((r: any) => ({ returned: r }), (e: any) => ({ thrown: e?.message ?? String(e) }));

    it('denies a client on a same-client ticket belonging to another contact', async () => {
      ticketRow = { ...ownTicket, contact_name_id: 'contact-9' };
      const result = await outcome(newComment('ticket-1'));
      expect(JSON.stringify(result)).toContain(DENIED);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('denies a client on their own contact ticket on a hidden board', async () => {
      ticketRow = { ...ownTicket, board_id: 'board-hidden' };
      const result = await outcome(newComment('ticket-1'));
      expect(JSON.stringify(result)).toContain(DENIED);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('gives the identical denial shape for nonexistent, peer-contact and hidden-board tickets', async () => {
      ticketRow = null;
      const missing = await outcome(newComment('ticket-nope'));
      ticketRow = { ...ownTicket, contact_name_id: 'contact-9' };
      const peer = await outcome(newComment('ticket-1'));
      ticketRow = { ...ownTicket, board_id: 'board-hidden' };
      const hidden = await outcome(newComment('ticket-1'));
      expect(missing).toEqual({ returned: { permissionError: DENIED } });
      expect(peer).toEqual(missing);
      expect(hidden).toEqual(missing);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('allows a client on their own visible ticket and inserts as author_type client', async () => {
      ticketRow = ownTicket;
      const result: any = await outcome(newComment('ticket-1'));
      expect(result.returned).toBe('new-comment-id');
      expect(commentInsert).toHaveBeenCalledTimes(1);
      expect(commentInsert.mock.calls[0][2]).toMatchObject({ author_type: 'client', ticket_id: 'ticket-1', user_id: 'client-user-1' });
    });

    it('still rejects a client internal comment', async () => {
      ticketRow = ownTicket;
      const result = await outcome(newComment('ticket-1', { is_internal: true }));
      expect(JSON.stringify(result)).toMatch(/internal comments/);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('still rejects a client reply into an internal thread (after record authorization)', async () => {
      ticketRow = ownTicket;
      parentThreadRow = { thread_is_internal: true };
      const result = await outcome(newComment('ticket-1', { parent_comment_id: 'p-1' }));
      expect(JSON.stringify(result)).toMatch(/Reply visibility must match/);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('does not reveal the parent thread to a client without ticket access', async () => {
      ticketRow = { ...ownTicket, contact_name_id: 'contact-9' };
      parentThreadRow = { thread_is_internal: true };
      const result = await outcome(newComment('ticket-1', { parent_comment_id: 'p-1' }));
      expect(JSON.stringify(result)).toContain(DENIED);
      expect(JSON.stringify(result)).not.toMatch(/Reply visibility/);
    });

    it('still rejects client scheduling', async () => {
      ticketRow = ownTicket;
      const result = await outcome(newComment('ticket-1', { scheduled_publish_at: '2030-01-01T00:00:00Z' }));
      expect(JSON.stringify(result)).toMatch(/Only internal MSP users may schedule/);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('denies a bundle-restricted MSP user on a ticket they cannot see, with the nonexistent-ticket denial, and inserts nothing', async () => {
      currentUser = mspUser;
      commentAuthorType = 'internal';
      bundleRules = ownOrAssignedRules;
      ticketRow = null;
      const missing = await outcome(newComment('ticket-nope'));
      ticketRow = foreignTicket; // not entered by / assigned to i-1
      parentThreadRow = { thread_is_internal: true };
      const denied = await outcome(newComment('ticket-2', { parent_comment_id: 'p-1' }));
      expect((missing as any).returned.actionError).toContain('Ticket not found');
      expect(denied).toEqual(missing);
      expect(commentInsert).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    });

    it('fails closed for any principal when ticket_id is missing', async () => {
      currentUser = mspUser;
      commentAuthorType = 'internal';
      const result = await outcome(newComment(undefined as any));
      expect(JSON.stringify(result)).toMatch(/ticket_id is required/);
      expect(commentInsert).not.toHaveBeenCalled();
    });

    it('allows an MSP user on an assigned ticket and inserts as author_type internal', async () => {
      currentUser = mspUser;
      commentAuthorType = 'internal';
      bundleRules = ownOrAssignedRules;
      ticketRow = { ...foreignTicket, assigned_to: 'i-1' };
      const result: any = await outcome(newComment('ticket-2'));
      expect(result.returned).toBe('new-comment-id');
      expect(commentInsert.mock.calls[0][2]).toMatchObject({ author_type: 'internal' });
    });
  });
});

describe('scheduled comment management: real ticket authorization plus authorship', () => {
  const scheduledComment = (author: string) => ({
    comment_id: 'scheduled-1', ticket_id: 'ticket-1', user_id: author,
    author_type: 'internal', publish_state: 'scheduled', scheduled_publish_at: '2030-01-01T00:00:00.000Z',
    scheduled_publish_tz: 'UTC', schedule_job_id: 'job-1', tenant: 'tenant-1',
  });
  const scheduledAttachments = [{ attachment_id: 'attachment-1', comment_id: 'scheduled-1', state: 'attached' }];

  beforeEach(() => {
    writes = [];
    listRows = { ticket_comment_attachments: scheduledAttachments.map((row) => ({ ...row })) };
    bundleRules = [];
    currentUser = client;
    ticketRow = ownTicket;
    commentRow = scheduledComment('i-1');
    hasPermissionMock.mockReset().mockResolvedValue(true);
    createTenantKnexMock.mockReset().mockResolvedValue({ knex: { raw: (sql: string) => sql }, tenant: 'tenant-1' });
    withTransactionMock.mockReset().mockImplementation(async (_k: any, cb: any) => cb(makeTrx()));
    vi.mocked(cancelScheduledJob).mockReset().mockResolvedValue(true);
    vi.mocked(scheduleJobAt).mockReset().mockResolvedValue({ jobId: 'job-2' } as any);
    vi.mocked(withdrawCommentAttachments).mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ['cancel', () => cancelScheduledComment('scheduled-1')],
    ['reschedule', () => rescheduleScheduledComment('scheduled-1', '2030-01-02T00:00:00.000Z', 'UTC')],
  ] as const)('%s denies a client with ticket:update and current ticket access over another agent’s schedule', async (_operation, run) => {
    const original = { ...commentRow };

    await expect(run()).rejects.toThrow(/Permission denied/);

    expect(commentRow).toEqual(original);
    expect(listRows.ticket_comment_attachments).toEqual(scheduledAttachments);
    expect(writes).toEqual([]);
    expect(vi.mocked(withdrawCommentAttachments)).not.toHaveBeenCalled();
    expect(vi.mocked(cancelScheduledJob)).not.toHaveBeenCalled();
    expect(vi.mocked(scheduleJobAt)).not.toHaveBeenCalled();
  });

  it('allows an internal author to cancel after real ticket record authorization', async () => {
    currentUser = mspUser;
    commentRow = scheduledComment('i-1');

    await expect(cancelScheduledComment('scheduled-1')).resolves.toBeUndefined();

    expect(writes).toContainEqual(expect.objectContaining({
      table: 'comments',
      op: 'update',
      value: expect.objectContaining({
        publish_state: 'canceled',
        schedule_job_id: null,
        deleted_at: expect.any(Date),
        updated_at: expect.any(Date),
      }),
    }));
    expect(vi.mocked(withdrawCommentAttachments)).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'scheduled-1');
    expect(vi.mocked(cancelScheduledJob)).toHaveBeenCalledWith('job-1', 'tenant-1');
  });

  it('allows an internal author to reschedule after real ticket record authorization', async () => {
    currentUser = mspUser;
    commentRow = scheduledComment('i-1');

    await expect(rescheduleScheduledComment('scheduled-1', '2030-01-02T00:00:00.000Z', 'UTC')).resolves.toBeUndefined();

    expect(vi.mocked(cancelScheduledJob)).toHaveBeenCalledWith('job-1', 'tenant-1');
    expect(vi.mocked(scheduleJobAt)).toHaveBeenCalledTimes(1);
    expect(writes).toContainEqual(expect.objectContaining({
      table: 'comments',
      op: 'update',
      value: expect.objectContaining({
        schedule_job_id: expect.any(String),
        scheduled_publish_at: '2030-01-02T00:00:00.000Z',
        scheduled_publish_tz: 'UTC',
        updated_at: expect.any(Date),
      }),
    }));
  });

  it.each([
    ['cancel', () => cancelScheduledComment('scheduled-1')],
    ['reschedule', () => rescheduleScheduledComment('scheduled-1', '2030-01-02T00:00:00.000Z', 'UTC')],
  ] as const)('%s does not let an internal non-author manage another user’s schedule', async (_operation, run) => {
    currentUser = { ...mspUser, user_id: 'i-2' };

    await expect(run()).rejects.toThrow(/Permission denied/);

    expect(writes).toEqual([]);
    expect(vi.mocked(withdrawCommentAttachments)).not.toHaveBeenCalled();
    expect(vi.mocked(cancelScheduledJob)).not.toHaveBeenCalled();
    expect(vi.mocked(scheduleJobAt)).not.toHaveBeenCalled();
  });

  it.each([
    ['cancel', () => cancelScheduledComment('scheduled-1')],
    ['reschedule', () => rescheduleScheduledComment('scheduled-1', '2030-01-02T00:00:00.000Z', 'UTC')],
  ] as const)('%s denies the author when ticket:update is absent or record access is denied', async (_operation, run) => {
    currentUser = mspUser;
    commentRow = scheduledComment('i-1');
    hasPermissionMock.mockResolvedValue(false);

    await expect(run()).rejects.toThrow(/Permission denied/);
    expect(writes).toEqual([]);
    expect(vi.mocked(cancelScheduledJob)).not.toHaveBeenCalled();
    expect(vi.mocked(scheduleJobAt)).not.toHaveBeenCalled();

    hasPermissionMock.mockResolvedValue(true);
    bundleRules = ['read', 'update'].map((action) => ({ id: `rule-${action}`, resource: 'ticket', action, templateKey: 'own_or_assigned' }));
    ticketRow = ownTicket;
    await expect(run()).rejects.toThrow(/Ticket not found|Cannot access ticket|Permission denied/);
    expect(writes).toEqual([]);
    expect(vi.mocked(cancelScheduledJob)).not.toHaveBeenCalled();
    expect(vi.mocked(scheduleJobAt)).not.toHaveBeenCalled();
  });
});
