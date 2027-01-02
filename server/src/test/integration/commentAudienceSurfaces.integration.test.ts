import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { randomUUID } from 'node:crypto';
import {
  admitCommentAudienceReader,
  resolveCommentAudienceForRead,
  resolveCommentAudienceReader,
} from '@alga-psa/shared/lib/commentAudience';
import { audienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import { isContentAudienceVisible, type ContentAudienceReader } from '@alga-psa/shared/lib/contentAudience';
import { registerCapabilityParticipation, serves } from '@alga-psa/core/capability';
import { clearCapabilityCache, resetCapabilityRegistry } from '@alga-psa/core/capability/testing';
import { coManagedParticipants } from '@alga-psa/co-managed/capability';
import { createTicketReadScope, readableTicketIds } from '@alga-psa/authorization/ticketReadAuthorization';
import { applyPublicCommentAttachmentFilter, canReadCommentAttachment, filterReadableCommentAttachments } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { buildUnifiedTicketTimeline, readTicketActivity, writeTicketActivity } from '@alga-psa/shared/lib/ticketActivity';
import { ticketCommentIndexer } from '@alga-psa/search/indexers/ticket_comment';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { prepareSearchVisibility, registerSearchVisibilityVerifier, resolveSearchAclPrincipal, verifyResultVisibility, type SearchAclPrincipal } from '@alga-psa/search/acl';
import * as ticketReadAuthorization from '@alga-psa/authorization/ticketReadAuthorization';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { runSearchQuery } from '@alga-psa/search/query';
import { runAppSearch, runAppTypeahead } from '@alga-psa/search/runAppSearch';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createCloseRulesFixture, createSecondaryTenant, insertTicket } from './helpers/closeRulesFixture';
import { createUser } from '../../../test-utils/testDataFactory';
import { loadTicketCandidates, TICKET_RELEVANCE } from '../../../../ee/server/src/services/smartSearch/entities/ticket';
import { scoreBatch } from '../../../../ee/server/src/services/smartSearch/scoreBatch';
import Comment from '../../../../packages/tickets/src/models/comment';

/**
 * S18 (T023): the comment audience carried into the surfaces that show note content sideways.
 *
 * One ticket of a client with a live seat arrangement holds ten legacy internal notes (internal,
 * no stored audience), one shared IT note and one requester-visible comment; some carry an
 * attachment, each has an activity row and a search document. A seat technician of that client
 * reads none of the ten in the conversation, the activity list, attachments or search, and still
 * reads the other two. MSP staff read everything, as before.
 *
 * The seat technician is a real internal user holding an active assignment, written directly: no
 * invitation command is on main. Who is staff is decided by the seat tables, or with no SQL by
 * `users.seat_reader` on a loaded user row; never by the co-managed capability gate. The tenant
 * still holds an entitlement row and the process registers the production participation
 * resolver, so the cases below can put the gate in every state and show it changes nothing.
 */
type LoadedUser = { user_id: string; user_type: string; tenant: string; seat_reader?: boolean };

describe('comment audience in attachments, activity and search (integration)', () => {
  let knex: Knex;
  let tenant: string;
  let ticketId: string;
  let clientId: string;
  let mspUser: string;
  let seatUser: string;
  let arrangementId: string;
  /** True when this file wrote the tenant's entitlement row and must remove it. */
  let entitlementAdded = false;
  const participation = () => registerCapabilityParticipation('co-managed', ({ tenantIds }) => coManagedParticipants(tenantIds, knex));
  const TERM = `quillfeather${randomUUID().slice(0, 8)}`;
  const privateNotes: string[] = [];
  let sharedNote: string;
  let requesterComment: string;
  /** comment id -> document id of its attachment. */
  const attachments = new Map<string, string>();
  const deletedCommentId = randomUUID();
  /** A ticket document that is no comment's attachment. */
  const plainDocumentId = randomUUID();
  const auditIds: string[] = [];

  const t = (table: string) => tenantDb(knex, tenant).table(table);
  const mine = () => [...privateNotes, sharedNote, requesterComment];
  const sorted = (ids: Iterable<string>) => [...ids].sort();
  const onlyMine = (ids: Array<string | null | undefined>) => sorted(ids.filter((id): id is string => !!id && mine().includes(id)));

  async function comment(fields: Record<string, unknown>, author?: ContentAudienceReader | null) {
    return Comment.insert(knex, tenant, {
      ticket_id: ticketId, user_id: mspUser, author_type: 'internal', is_resolution: false, ...fields,
    } as any, undefined, author);
  }

  async function attach(commentId: string) {
    const documentId = randomUUID();
    await t('documents').insert({ tenant, document_id: documentId, document_name: `${TERM}-${documentId.slice(0, 6)}.png`, user_id: mspUser, created_by: mspUser });
    await t('ticket_comment_attachments').insert({ tenant, ticket_id: ticketId, document_id: documentId, created_by: mspUser,
      comment_id: commentId, state: 'attached', expires_at: new Date(Date.now() + 86_400_000) });
    attachments.set(commentId, documentId);
    return documentId;
  }

  async function activity(eventType: string, entityType: 'comment' | 'document' | 'ticket', entityId: string, sink: string[] = auditIds) {
    const before = new Set((await t('ticket_audit_logs').where({ ticket_id: ticketId }).select('audit_id')).map(row => row.audit_id));
    await writeTicketActivity(knex, { tenant, ticketId, eventType, entityType, entityId,
      actor: { actorType: 'user', userId: mspUser }, source: 'ui', details: { marker: TERM } } as any);
    const added = (await t('ticket_audit_logs').where({ ticket_id: ticketId }).select('audit_id')).map(row => row.audit_id).filter(id => !before.has(id));
    sink.push(...added);
  }

  /** `reader`: a user id (the principal is resolved from the seat tables) or the loaded user row. */
  async function searchPrincipal(reader: string | LoadedUser): Promise<SearchAclPrincipal> {
    const user = typeof reader === 'string' ? { user_id: reader, user_type: 'internal', tenant } : reader;
    const principal = await runWithTenant(tenant, () => resolveSearchAclPrincipal(knex, user as any, { mode: 'all' }));
    // The audience is the subject here, not RBAC: both readers hold ticket:read.
    const acl = { ...principal, permissions: [...new Set([...principal.permissions, 'ticket:read'])] };
    await runWithTenant(tenant, () => prepareSearchVisibility(knex, acl, { ...user, roles: [] } as any, ['ticket_comment']));
    return acl;
  }

  const searchHits = (acl: SearchAclPrincipal) => runSearchQuery({ knex, tenant, query: TERM, allowedTypes: ['ticket_comment'] as any, acl, limit: 50 });

  beforeAll(async () => {
    knex = await createTestDbConnection();
    (globalThis as any).__algaWriteAdmissionState = undefined;
    (globalThis as any).__algaWriteAdmissionResolver = undefined;
    const d = tenantDb(knex, '__test_discovery__');
    const found = (await d.unscoped('tickets as t', 'test discovery')
      .whereNotNull('t.client_id')
      .whereRaw(`NOT EXISTS (SELECT 1 FROM co_managed_seat_arrangements ar WHERE ar.tenant = t.tenant AND ar.client_id = t.client_id AND ar.state <> 'ended')`)
      .whereRaw(`(SELECT count(*) FROM users u WHERE u.tenant = t.tenant AND u.user_type = 'internal' AND u.is_inactive = false) >= 2`)
      .select('t.tenant', 't.ticket_id', 't.client_id').first()) as { tenant: string; ticket_id: string; client_id: string } | undefined;
    if (!found) throw new Error('fixture: need a client ticket in a tenant with two internal users');
    ({ tenant, ticket_id: ticketId, client_id: clientId } = found);
    const users = await t('users').where({ user_type: 'internal', is_inactive: false })
      .whereRaw(`NOT EXISTS (SELECT 1 FROM co_managed_seat_assignments sa WHERE sa.tenant = users.tenant AND sa.user_id = users.user_id AND sa.state <> 'revoked')`)
      .orderBy('user_id').limit(2).select('user_id');
    if (users.length < 2) throw new Error('fixture: two free internal users are required');
    [mspUser, seatUser] = users.map(row => row.user_id);

    if (!await t('co_managed_entitlements').first('tenant')) {
      await t('co_managed_entitlements').insert({ tenant, source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 1,
        verified_at: new Date(Date.now() - 86_400_000), valid_until: new Date(Date.now() + 365 * 86_400_000) });
      entitlementAdded = true;
    }
    delete process.env.FORCE_CAPABILITIES;
    participation();
    expect((await serves('co-managed', tenant)).reasons.served).toBe('open');

    arrangementId = randomUUID();
    await t('co_managed_seat_arrangements').insert({ tenant, arrangement_id: arrangementId, client_id: clientId, allocation_id: randomUUID(), state: 'active' });
    // The seat baseline is closed: a technician reads a ticket only on a board in the arrangement's scope.
    const ticketBoard = await t('tickets').where({ ticket_id: ticketId }).first('board_id');
    await t('co_managed_seat_board_scopes').insert({ tenant, arrangement_id: arrangementId, board_id: ticketBoard.board_id, can_create: false });
    await knex.transaction((trx) => retainBuiltinResolverSubject(trx, { tenant, userId: seatUser }, CO_MANAGED_SEAT_RESOLVER_ID));
    await t('co_managed_seat_assignments').insert({ tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: seatUser, state: 'active' });
    expect(await resolveCommentAudienceReader(knex, tenant, { userId: mspUser, userType: 'internal' })).toEqual({ kind: 'staff', tenant });
    expect(await resolveCommentAudienceReader(knex, tenant, { userId: seatUser, userType: 'internal' })).toEqual({ kind: 'seat', tenant, clientId });

    for (let n = 0; n < 10; n++) {
      // A legacy internal note: internal, no audience named.
      const body = `${TERM} private note ${n}`;
      privateNotes.push(await comment({ is_internal: true, note: body, markdown_content: body }));
    }
    sharedNote = await comment({ is_internal: true, collaboration_audience: 'shared_it', note: `${TERM} shared note`, markdown_content: `${TERM} shared note` });
    requesterComment = await comment({ is_internal: false, note: `${TERM} requester comment`, markdown_content: `${TERM} requester comment` });
    const legacy = await t('comment_threads').whereIn('root_comment_id', privateNotes).select('collaboration_audience', 'is_internal');
    expect(legacy).toHaveLength(10);
    expect(legacy.every(thread => thread.collaboration_audience === null && thread.is_internal === true)).toBe(true);

    for (const id of [...privateNotes.slice(0, 3), sharedNote, requesterComment]) await attach(id);

    for (const id of privateNotes) await activity('TICKET_INTERNAL_NOTE_ADDED', 'comment', id);
    await activity('TICKET_COMMENT_UPDATED', 'comment', privateNotes[0]);
    await activity('TICKET_DOCUMENT_ATTACHED', 'document', attachments.get(privateNotes[0])!);
    await activity('TICKET_INTERNAL_NOTE_ADDED', 'comment', sharedNote);
    await activity('TICKET_DOCUMENT_ATTACHED', 'document', attachments.get(sharedNote)!);
    await activity('TICKET_COMMENT_ADDED', 'comment', requesterComment);
    // A comment that no longer exists cannot prove its audience.
    await activity('TICKET_INTERNAL_NOTE_ADDED', 'comment', deletedCommentId);
    // Not about a comment at all: a plain ticket event and a document that is no comment's attachment.
    await activity('TICKET_STATUS_CHANGED', 'ticket', ticketId);
    await activity('TICKET_DOCUMENT_ATTACHED', 'document', plainDocumentId);

    for (const id of mine()) {
      const doc = await ticketCommentIndexer.loadOne(knex, tenant, id);
      expect(doc).not.toBeNull();
      await upsertSearchDoc(knex, doc!);
    }
  }, 300_000);

  afterAll(async () => {
    if (!knex) return;
    if (tenant) {
      const ids = [...privateNotes, sharedNote, requesterComment].filter(Boolean);
      await knex('app_search_index').where({ tenant, object_type: 'ticket_comment' }).whereIn('object_id', ids).delete().catch(() => undefined);
      await t('ticket_audit_logs').whereIn('audit_id', auditIds).delete().catch(() => undefined);
      await t('ticket_comment_attachments').whereIn('document_id', [...attachments.values()]).delete().catch(() => undefined);
      await t('documents').whereIn('document_id', [...attachments.values()]).delete().catch(() => undefined);
      for (const id of ids) {
        const c = await t('comments').where({ comment_id: id }).first('thread_id');
        if (!c) continue;
        await t('comment_threads').where({ thread_id: c.thread_id }).delete().catch(() => undefined);
        await t('comments').where({ comment_id: id }).delete().catch(() => undefined);
        await t('comment_threads').where({ thread_id: c.thread_id }).delete().catch(() => undefined);
      }
      if (arrangementId) {
        await t('co_managed_seat_board_scopes').where({ arrangement_id: arrangementId }).delete().catch(() => undefined);
        await t('co_managed_seat_assignments').where({ arrangement_id: arrangementId }).delete().catch(() => undefined);
        await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).delete().catch(() => undefined);
      }
      if (entitlementAdded) await t('co_managed_entitlements').delete().catch(() => undefined);
    }
    resetCapabilityRegistry();
    await knex.destroy();
  });

  describe('T023 a seat technician sees none of ten legacy internal notes', () => {
    it('in the conversation (F038)', async () => {
      const read = await Comment.getAllbyTicketId(knex, tenant, ticketId, seatUser);
      expect(onlyMine(read.map(c => c.comment_id))).toEqual(sorted([sharedNote, requesterComment]));
      for (const id of privateNotes) expect(await Comment.get(knex, tenant, id, seatUser)).toBeUndefined();
      expect((await Comment.get(knex, tenant, sharedNote, seatUser))?.comment_id).toBe(sharedNote);
    });

    it('in the activity list and the unified timeline (F044)', async () => {
      const rows = (await readTicketActivity(knex, tenant, ticketId, { internalReaderId: seatUser })).filter(row => auditIds.includes(row.audit_id));
      const about = rows.map(row => `${row.entity_type}:${row.entity_id}`).sort();
      expect(about).toEqual([
        `comment:${sharedNote}`, `comment:${requesterComment}`,
        `document:${attachments.get(sharedNote)}`, `ticket:${ticketId}`,
        `document:${plainDocumentId}`,
      ].sort());
      // Nothing about a private note, its attachment or an unresolvable comment.
      const hidden = new Set([...privateNotes, attachments.get(privateNotes[0])!, deletedCommentId]);
      expect(rows.some(row => hidden.has(row.entity_id ?? ''))).toBe(false);

      const timeline = await buildUnifiedTicketTimeline(knex, tenant, ticketId, { internalReaderId: seatUser });
      expect(onlyMine(timeline.filter(e => e.type === 'comment').map(e => e.comment?.comment_id as string))).toEqual(sorted([sharedNote, requesterComment]));
      expect(timeline.some(e => e.type === 'activity' && hidden.has(e.activity?.entity_id ?? ''))).toBe(false);
      expect(JSON.stringify(timeline)).not.toContain(`${TERM} private note`);
    });

    it('in attachments and inline images (F043)', async () => {
      for (const id of privateNotes.slice(0, 3)) {
        expect(await canReadCommentAttachment(knex, tenant, seatUser, attachments.get(id)!)).toBe(false);
      }
      expect(await canReadCommentAttachment(knex, tenant, seatUser, attachments.get(sharedNote)!)).toBe(true);
      expect(await canReadCommentAttachment(knex, tenant, seatUser, attachments.get(requesterComment)!)).toBe(true);
      const listed = await filterReadableCommentAttachments(knex, tenant, seatUser, [...attachments.values()].map(document_id => ({ document_id })));
      expect(sorted(listed.map(d => d.document_id))).toEqual(sorted([attachments.get(sharedNote)!, attachments.get(requesterComment)!]));
    });

    it('in search: neither the index predicate nor the per-row check returns them (F045)', async () => {
      const acl = await searchPrincipal(seatUser);
      expect(acl.audienceReader).toEqual({ kind: 'seat', tenant, clientId });
      const hits = await searchHits(acl);
      expect(sorted(hits.map(h => h.id))).toEqual(sorted([sharedNote, requesterComment]));
      expect(JSON.stringify(hits)).not.toContain('private note');
      // The per-row check alone, handed every row as if the index had returned it.
      const verified = await verifyResultVisibility(knex, acl, mine().map(id => ({ type: 'ticket_comment' as const, id })));
      expect(sorted(verified.map(r => r.id))).toEqual(sorted([sharedNote, requesterComment]));
    });

    it('a row indexed before the audience was carried is hidden from a seat technician', async () => {
      const where = { tenant, object_type: 'ticket_comment', object_id: sharedNote };
      const before = await knex('app_search_index').where(where).first('metadata');
      await knex('app_search_index').where(where).update({ metadata: knex.raw(`metadata - 'audience'`) });
      try {
        expect((await searchHits(await searchPrincipal(seatUser))).map(h => h.id)).toEqual([requesterComment]);
        expect((await searchHits(await searchPrincipal(mspUser))).map(h => h.id)).toContain(sharedNote);
      } finally {
        await knex('app_search_index').where(where).update({ metadata: before.metadata });
      }
    });

    it('a seat user whose arrangement has ended reads no comment at all', async () => {
      await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).update({ state: 'ended', ended_at: new Date() });
      try {
        expect(await resolveCommentAudienceReader(knex, tenant, { userId: seatUser, userType: 'internal' })).toBeNull();
        expect(onlyMine((await Comment.getAllbyTicketId(knex, tenant, ticketId, seatUser)).map(c => c.comment_id))).toEqual([]);
        expect(await canReadCommentAttachment(knex, tenant, seatUser, attachments.get(requesterComment)!)).toBe(false);
        const rows = (await readTicketActivity(knex, tenant, ticketId, { internalReaderId: seatUser })).filter(row => auditIds.includes(row.audit_id));
        expect(rows.some(row => row.entity_type === 'comment')).toBe(false);
        const acl = await searchPrincipal(seatUser);
        expect(await searchHits(acl)).toEqual([]);
        expect(await verifyResultVisibility(knex, acl, mine().map(id => ({ type: 'ticket_comment' as const, id })))).toEqual([]);
      } finally {
        await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).update({ state: 'active', ended_at: null });
      }
    });
  });

  describe('T011 a comment attachment is requester by audience and governed by its comment', () => {
    // A comment-attachment document is stored `requester` (S4, F022). What hides it from a seat technician is the comment
    // gate in canReadCommentAttachment, which this test leaves untouched: the document's own audience never widens it.
    const stored = async (documentId: string) => t('documents').where({ document_id: documentId }).first('audience', 'is_client_visible');

    it('a document attached to a private note stays hidden from the seat although its own audience is requester', async () => {
      const documentId = attachments.get(privateNotes[0])!;
      await t('documents').where({ document_id: documentId }).update({ ...audienceColumns('requester') });
      expect(await stored(documentId)).toEqual({ audience: 'requester', is_client_visible: true });
      expect(await canReadCommentAttachment(knex, tenant, seatUser, documentId)).toBe(false);
      expect(await filterReadableCommentAttachments(knex, tenant, seatUser, [{ document_id: documentId }])).toEqual([]);
      expect(await canReadCommentAttachment(knex, tenant, mspUser, documentId)).toBe(true);
    });

    it('the same requester audience on a document attached to a comment the seat can read is readable', async () => {
      for (const commentId of [sharedNote, requesterComment]) {
        const documentId = attachments.get(commentId)!;
        await t('documents').where({ document_id: documentId }).update({ ...audienceColumns('requester') });
        expect(await canReadCommentAttachment(knex, tenant, seatUser, documentId)).toBe(true);
      }
    });
  });

  describe('T011 a client-portal reader cannot read a requester attachment on an internal comment', () => {
    // The portal path: canReadCommentAttachment decides a client user by the parent comment being public, not by the
    // document's own audience; applyPublicCommentAttachmentFilter is the same rule as SQL for the portal document lists.
    let portalUser: string;
    let portalContact: string;

    beforeAll(async () => {
      portalContact = randomUUID();
      portalUser = randomUUID();
      await t('contacts').insert({ tenant, contact_name_id: portalContact, full_name: `${TERM} portal`, client_id: clientId, email: `${TERM}-portal@example.com` });
      await t('users').insert({ tenant, user_id: portalUser, username: `${TERM}-portal`, hashed_password: 'not-used',
        email: `${TERM}-portal@example.com`, user_type: 'client', is_inactive: false, contact_id: portalContact });
    });

    afterAll(async () => {
      if (portalUser) await t('users').where({ user_id: portalUser }).delete().catch(() => undefined);
      if (portalContact) await t('contacts').where({ contact_name_id: portalContact }).delete().catch(() => undefined);
    });

    it('a portal user cannot read a requester attachment on an internal note, but can read one on a public comment', async () => {
      const privateDocument = attachments.get(privateNotes[0])!;
      const publicDocument = attachments.get(requesterComment)!;
      for (const documentId of [privateDocument, publicDocument]) {
        await t('documents').where({ document_id: documentId }).update({ ...audienceColumns('requester') });
      }
      expect(await t('documents').where({ document_id: privateDocument }).first('audience', 'is_client_visible'))
        .toEqual({ audience: 'requester', is_client_visible: true });

      expect(await canReadCommentAttachment(knex, tenant, portalUser, privateDocument)).toBe(false);
      expect(await filterReadableCommentAttachments(knex, tenant, portalUser, [{ document_id: privateDocument }])).toEqual([]);
      // The control: the same reader, on a comment the portal may see, reads its attachment (the gate is not closed to every portal read).
      expect(await canReadCommentAttachment(knex, tenant, portalUser, publicDocument)).toBe(true);

      // The portal document-list filter agrees.
      const listed = await applyPublicCommentAttachmentFilter(t('documents').whereIn('document_id', [privateDocument, publicDocument]).select('document_id') as any,
        knex, tenant, portalUser, null, 'documents');
      expect((listed as any[]).map(row => row.document_id)).toEqual([publicDocument]);
    });
  });

  describe('MSP staff read exactly what they read before', () => {
    it('every note in the conversation, with and without a named reader', async () => {
      const unfiltered = await Comment.getAllbyTicketId(knex, tenant, ticketId);
      const asStaff = await Comment.getAllbyTicketId(knex, tenant, ticketId, mspUser);
      expect(asStaff.map(c => c.comment_id)).toEqual(unfiltered.map(c => c.comment_id));
      expect(onlyMine(asStaff.map(c => c.comment_id))).toEqual(sorted(mine()));
    });

    it('every activity row, including one about a deleted comment', async () => {
      const unfiltered = await readTicketActivity(knex, tenant, ticketId);
      const asStaff = await readTicketActivity(knex, tenant, ticketId, { internalReaderId: mspUser });
      expect(asStaff.map(row => row.audit_id)).toEqual(unfiltered.map(row => row.audit_id));
      expect(auditIds.every(id => asStaff.some(row => row.audit_id === id))).toBe(true);
      const timeline = await buildUnifiedTicketTimeline(knex, tenant, ticketId, { internalReaderId: mspUser });
      expect(timeline).toHaveLength((await buildUnifiedTicketTimeline(knex, tenant, ticketId)).length);
    });

    it('every attachment', async () => {
      for (const documentId of attachments.values()) expect(await canReadCommentAttachment(knex, tenant, mspUser, documentId)).toBe(true);
    });

    it('every note in search', async () => {
      const acl = await searchPrincipal(mspUser);
      expect(acl.audienceReader).toEqual({ kind: 'staff', tenant });
      expect(sorted((await searchHits(acl)).map(h => h.id))).toEqual(sorted(mine()));
      const verified = await verifyResultVisibility(knex, acl, mine().map(id => ({ type: 'ticket_comment' as const, id })));
      expect(verified).toHaveLength(mine().length);
    });
  });

  /**
   * A comment saved before attachment rows existed owns its inline image only through the upload
   * URL in its note: the document is associated with the ticket and has no
   * `ticket_comment_attachments` row. The parent's audience still decides the file bytes gate, the
   * document list and the document's activity event for a seat technician.
   */
  describe('documents owned only by the upload URL in a comment note', () => {
    const legacyAudit: string[] = [];
    const legacyComments: string[] = [];
    const documents: Record<'private' | 'shared' | 'both' | 'standalone', string> = {
      private: randomUUID(), shared: randomUUID(), both: randomUUID(), standalone: randomUUID(),
    };
    const files = new Map<string, string>();
    const all = () => Object.values(documents);
    const inlineImage = (text: string, ...fileIds: string[]) => JSON.stringify([
      { id: randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] },
      ...fileIds.map(fileId => ({ id: randomUUID(), type: 'image', props: { url: `/api/documents/view/${fileId}`, name: 'legacy.png' }, children: [] })),
    ]);

    beforeAll(async () => {
      for (const documentId of all()) {
        const fileId = randomUUID();
        files.set(documentId, fileId);
        await t('external_files').insert({ tenant, file_id: fileId, file_name: `${TERM}.png`, original_name: `${TERM}.png`,
          mime_type: 'image/png', file_size: 1, storage_path: `${TERM}/${fileId}`, uploaded_by_id: mspUser });
        await t('documents').insert({ tenant, document_id: documentId, document_name: `${TERM}-legacy.png`, file_id: fileId, user_id: mspUser, created_by: mspUser });
        await t('document_associations').insert({ tenant, document_id: documentId, entity_id: ticketId, entity_type: 'ticket' });
      }
      const file = (key: keyof typeof documents) => files.get(documents[key])!;
      legacyComments.push(await comment({ is_internal: true, note: inlineImage(`${TERM} legacy private image`, file('private'), file('both')) }));
      legacyComments.push(await comment({ is_internal: true, collaboration_audience: 'shared_it', note: inlineImage(`${TERM} legacy shared image`, file('shared'), file('both')) }));
      // Saving a comment today claims its uploads; the legacy state is the same rows without the claim.
      await t('ticket_comment_attachments').whereIn('document_id', all()).delete();
      for (const documentId of all()) await activity('TICKET_DOCUMENT_ATTACHED', 'document', documentId, legacyAudit);
    }, 120_000);

    afterAll(async () => {
      if (!tenant) return;
      await t('ticket_audit_logs').whereIn('audit_id', legacyAudit).delete().catch(() => undefined);
      await t('ticket_comment_attachments').whereIn('document_id', all()).delete().catch(() => undefined);
      await t('document_associations').whereIn('document_id', all()).delete().catch(() => undefined);
      await t('documents').whereIn('document_id', all()).delete().catch(() => undefined);
      await t('external_files').whereIn('file_id', [...files.values()]).delete().catch(() => undefined);
      for (const id of legacyComments) {
        const c = await t('comments').where({ comment_id: id }).first('thread_id');
        if (!c) continue;
        await t('comment_threads').where({ thread_id: c.thread_id }).delete().catch(() => undefined);
        await t('comments').where({ comment_id: id }).delete().catch(() => undefined);
        await t('comment_threads').where({ thread_id: c.thread_id }).delete().catch(() => undefined);
      }
    });

    /** What one reader gets of the four documents on each surface. */
    async function surfaces(userId: string) {
      const bytes: string[] = [];
      for (const documentId of all()) if (await canReadCommentAttachment(knex, tenant, userId, documentId)) bytes.push(documentId);
      const listed = await filterReadableCommentAttachments(knex, tenant, userId, all().map(document_id => ({ document_id })));
      const events = (await readTicketActivity(knex, tenant, ticketId, { internalReaderId: userId })).filter(row => legacyAudit.includes(row.audit_id));
      const timeline = (await buildUnifiedTicketTimeline(knex, tenant, ticketId, { internalReaderId: userId }))
        .filter(e => e.type === 'activity' && all().includes(e.activity?.entity_id ?? ''));
      return {
        bytes: sorted(bytes), listed: sorted(listed.map(d => d.document_id)),
        events: sorted(events.map(row => row.entity_id as string)), timeline: sorted(timeline.map(e => e.activity?.entity_id as string)),
      };
    }

    it('the fixture is the legacy state: associated with the ticket, named in a note, no attachment row', async () => {
      expect(await t('ticket_comment_attachments').whereIn('document_id', all())).toHaveLength(0);
      expect(await t('document_associations').whereIn('document_id', all()).where({ entity_type: 'ticket', entity_id: ticketId })).toHaveLength(4);
      const [privateNote] = legacyComments;
      expect((await t('comments').where({ comment_id: privateNote }).first('note')).note).toContain(`/api/documents/view/${files.get(documents.private)}`);
      expect(await Comment.get(knex, tenant, privateNote, seatUser)).toBeUndefined();
    });

    it('a seat technician gets the shared image and the standalone document, never the private image', async () => {
      const visible = sorted([documents.shared, documents.standalone]);
      // `both` is named by the private note too: every owner must be visible.
      expect(await surfaces(seatUser)).toEqual({ bytes: visible, listed: visible, events: visible, timeline: visible });
    });

    it('MSP staff get all four on every surface', async () => {
      const everything = sorted(all());
      expect(await surfaces(mspUser)).toEqual({ bytes: everything, listed: everything, events: everything, timeline: everything });
    });

    it('a private note that only mentions another file id leaves the standalone document alone', async () => {
      // The owner is found by the upload URL, not by any text that happens to contain the id.
      const mention = await comment({ is_internal: true, note: inlineImage(`${TERM} see file ${files.get(documents.standalone)} and https://example.test/view/${files.get(documents.standalone)}`) });
      legacyComments.push(mention);
      expect(await canReadCommentAttachment(knex, tenant, seatUser, documents.standalone)).toBe(true);
    });

    it('a mapped attachment of a shared note is still hidden when a private note also names its file', async () => {
      const documentId = attachments.get(sharedNote)!;
      const fileId = randomUUID();
      await t('external_files').insert({ tenant, file_id: fileId, file_name: `${TERM}.png`, original_name: `${TERM}.png`,
        mime_type: 'image/png', file_size: 1, storage_path: `${TERM}/${fileId}`, uploaded_by_id: mspUser });
      files.set(`mapped:${documentId}`, fileId);
      await t('documents').where({ document_id: documentId }).update({ file_id: fileId });
      await t('document_associations').insert({ tenant, document_id: documentId, entity_id: ticketId, entity_type: 'ticket' });
      try {
        expect(await canReadCommentAttachment(knex, tenant, seatUser, documentId)).toBe(true);
        // Written straight to the row: saving such a note today is refused, a legacy row just has it.
        const note = await comment({ is_internal: true, note: inlineImage(`${TERM} legacy private reuse`) });
        legacyComments.push(note);
        await t('comments').where({ comment_id: note }).update({ note: inlineImage(`${TERM} legacy private reuse`, fileId) });
        expect(await canReadCommentAttachment(knex, tenant, seatUser, documentId)).toBe(false);
        expect(await canReadCommentAttachment(knex, tenant, mspUser, documentId)).toBe(true);
        await t('comments').where({ comment_id: note }).update({ note: inlineImage(`${TERM} legacy private reuse`) });
        expect(await canReadCommentAttachment(knex, tenant, seatUser, documentId)).toBe(true);
      } finally {
        await t('document_associations').where({ document_id: documentId }).delete();
        await t('documents').where({ document_id: documentId }).update({ file_id: null });
      }
    });
  });

  /**
   * A requester comment made private, deleted or unpublished after it was indexed keeps a row that
   * still says requester. The public search functions must drop it from hits, groups, totals and
   * cursors alike, or the counts tell a seat technician which words the hidden note holds.
   */
  describe('search counts and typeahead for a comment hidden after it was indexed', () => {
    const roleId = randomUUID();
    let permissionId: string;
    /** True when this block wrote the tenant's ticket:read permission and must remove it. */
    let permissionAdded = false;
    // Queries also match by prefix: neither word may be a prefix of the other or of TERM.
    const WORD = `zebrafinch${randomUUID().slice(0, 8)}`;
    const ABSENT_WORD = `marmotledger${randomUUID().slice(0, 8)}`;
    const visibleToSeat = () => [sharedNote, requesterComment];

    beforeAll(async () => {
      const existing = await t('permissions').where({ resource: 'ticket', action: 'read', msp: true }).first('permission_id');
      permissionId = existing?.permission_id ?? randomUUID();
      if (!existing) {
        await t('permissions').insert({ tenant, permission_id: permissionId, resource: 'ticket', action: 'read', msp: true, client: false });
        permissionAdded = true;
      }
      await t('roles').insert({ tenant, role_id: roleId, role_name: `Comment search reader ${roleId}`, msp: true, client: false });
      await t('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
      for (const userId of [mspUser, seatUser]) await t('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    });

    afterAll(async () => {
      if (!tenant) return;
      await t('user_roles').where({ role_id: roleId }).delete();
      await t('role_permissions').where({ role_id: roleId }).delete();
      await t('roles').where({ role_id: roleId }).delete();
      if (permissionAdded) await t('permissions').where({ permission_id: permissionId }).delete();
    });

    /** Full search and typeahead as the app runs them: permissions and visibility come from the database. */
    async function search(userId: string, query: string) {
      const user = { ...await t('users').where({ user_id: userId }).first(), roles: [] };
      const input = { query, types: ['ticket_comment' as const] };
      return runWithTenant(tenant, async () => ({
        full: await runAppSearch(knex, tenant, user, { ...input, limit: 10 }),
        typeahead: await runAppTypeahead(knex, tenant, user, input),
      }));
    }

    async function expectFound(userId: string, query: string, ids: string[]) {
      for (const result of Object.values(await search(userId, query))) {
        expect(sorted(result.results.map(row => row.id))).toEqual(sorted(ids));
        expect(result.groups.ticket_comment).toBe(ids.length);
        expect(result.totalCount).toBe(ids.length);
        expect(result.nextCursor).toBeUndefined();
      }
    }

    const indexRow = (commentId: string) => knex('app_search_index')
      .where({ tenant, object_type: 'ticket_comment', object_id: commentId }).first();

    /** A newest, indexed requester comment holding TERM and WORD, removed again afterwards. */
    async function withIndexedComment(run: (commentId: string, threadId: string) => Promise<void>) {
      const body = `${TERM} ${WORD}`;
      const commentId = await comment({ is_internal: false, note: body, markdown_content: body });
      const { thread_id: threadId } = await t('comments').where({ comment_id: commentId }).first('thread_id');
      try {
        await upsertSearchDoc(knex, (await ticketCommentIndexer.loadOne(knex, tenant, commentId))!);
        await run(commentId, threadId);
      } finally {
        await knex('app_search_index').where({ tenant, object_type: 'ticket_comment', object_id: commentId }).delete();
        await t('comment_threads').where({ thread_id: threadId }).delete().catch(() => undefined);
        await t('comments').where({ comment_id: commentId }).delete();
        await t('comment_threads').where({ thread_id: threadId }).delete();
      }
    }

    /** Changes the live rows only, checks the index did not follow, and puts the rows back. */
    async function whileHidden(commentId: string, threadId: string, hide: () => Promise<unknown>, run: () => Promise<void>) {
      const before = await indexRow(commentId);
      expect(before).toMatchObject({ is_internal_only: false, metadata: { audience: 'requester' } });
      const liveComment = await t('comments').where({ comment_id: commentId }).first('is_internal', 'deleted_at', 'publish_state');
      const liveThread = await t('comment_threads').where({ thread_id: threadId }).first('is_internal', 'collaboration_audience');
      try {
        await hide();
        expect(await indexRow(commentId)).toEqual(before);
        await run();
      } finally {
        await t('comments').where({ comment_id: commentId }).update(liveComment);
        await t('comment_threads').where({ thread_id: threadId }).update(liveThread);
      }
      expect(await indexRow(commentId)).toEqual(before);
    }

    const makePrivate = (commentId: string, threadId: string) => async () => {
      await t('comments').where({ comment_id: commentId }).update({ is_internal: true });
      await t('comment_threads').where({ thread_id: threadId }).update({ is_internal: true, collaboration_audience: 'organization_private' });
    };

    /** The seat technician learns nothing of the hidden comment, and still counts the other two. */
    async function expectNoTraceForSeat() {
      const hidden = await search(seatUser, WORD);
      for (const result of Object.values(hidden)) {
        expect(result.results).toEqual([]);
        expect(result.groups.ticket_comment).toBe(0);
        expect(result.totalCount).toBe(0);
        expect(result.nextCursor).toBeUndefined();
      }
      // No oracle: a word in the hidden comment answers exactly as a word found nowhere.
      expect(hidden).toEqual(await search(seatUser, ABSENT_WORD));
      await expectFound(seatUser, TERM, visibleToSeat());
    }

    it('baseline: the seat technician is counted exactly the shared and requester comments', async () => {
      await expectFound(seatUser, TERM, visibleToSeat());
    });

    it('a comment made private without reindexing leaves no hit, count or cursor', async () => {
      await withIndexedComment(async (commentId, threadId) => {
        await expectFound(seatUser, WORD, [commentId]);
        await whileHidden(commentId, threadId, makePrivate(commentId, threadId), async () => {
          await expectNoTraceForSeat();
          await expectFound(mspUser, WORD, [commentId]);
        });
        // Requester-visible again: the same index row is a hit and a count again.
        await expectFound(seatUser, WORD, [commentId]);
        await expectFound(seatUser, TERM, [...visibleToSeat(), commentId]);
      });
    });

    it('cursors return each visible comment once, with stable totals and no empty page', async () => {
      await withIndexedComment(async (commentId, threadId) => {
        await whileHidden(commentId, threadId, makePrivate(commentId, threadId), async () => {
          // The hidden comment is the newest, so it would take the first page's only slot.
          const newest = await knex('app_search_index').where({ tenant, object_type: 'ticket_comment' })
            .whereIn('object_id', [...mine(), commentId]).orderBy('source_updated_at', 'desc').first('object_id');
          expect(newest.object_id).toBe(commentId);

          const user = { ...await t('users').where({ user_id: seatUser }).first(), roles: [] };
          const seen: string[] = [];
          let cursor: string | undefined;
          let pages = 0;
          do {
            const page = await runWithTenant(tenant, () => runAppSearch(knex, tenant, user,
              { query: TERM, types: ['ticket_comment'], limit: 1, sort: 'recent', cursor }));
            expect(page.results).toHaveLength(1);
            expect(page.groups.ticket_comment).toBe(2);
            expect(page.totalCount).toBe(2);
            seen.push(page.results[0].id);
            cursor = page.nextCursor;
          } while (cursor && ++pages < 5);
          expect(cursor).toBeUndefined();
          expect(sorted(seen)).toEqual(sorted(visibleToSeat()));
        });
      });
    });

    it.each<[string, Record<string, unknown>]>([
      ['deleted', { deleted_at: new Date() }],
      ['returned to scheduled', { publish_state: 'scheduled' }],
    ])('a comment %s without reindexing leaves no hit, count or cursor, for staff either', async (_state, change) => {
      await withIndexedComment(async (commentId, threadId) => {
        await expectFound(seatUser, WORD, [commentId]);
        await whileHidden(commentId, threadId, () => t('comments').where({ comment_id: commentId }).update(change), async () => {
          await expectNoTraceForSeat();
          await expectFound(mspUser, WORD, []);
        });
        await expectFound(seatUser, WORD, [commentId]);
      });
    });
  });

  describe('who is read as staff', () => {
    /** Every statement `run` sends, as SQL text. */
    /**
     * The authorization kernel's own seat-facts load (BuiltinResolverFactSource, one statement per
     * request in a tenant that has seat technicians) is not the audience reader. These tests pin
     * the audience reader, which must run no seat SQL for a loaded staff row.
     */
    const isKernelSeatFacts = (text: string) => text.startsWith('select jsonb_build_object(') && text.includes(`'assignments'`);
    const seatSqlOutsideKernel = (sql: string[]) => sql.filter(text => /co_managed_/.test(text) && !isKernelSeatFacts(text));
    async function statements(run: () => Promise<unknown>): Promise<string[]> {
      const seen: string[] = [];
      const listen = (query: { sql: string }) => { seen.push(query.sql); };
      knex.on('query', listen);
      try { await run(); } finally { knex.removeListener('query', listen); }
      return seen;
    }
    /** The user row as a request loads it (`getUserWithRoles` selects every column). */
    const loaded = async (userId: string): Promise<LoadedUser> => (await t('users').where({ user_id: userId }).first()) as LoadedUser;
    const readEverySurface = (reader: string | LoadedUser) => async () => {
      await Comment.getAllbyTicketId(knex, tenant, ticketId, reader);
      await Comment.get(knex, tenant, sharedNote, reader);
      await buildUnifiedTicketTimeline(knex, tenant, ticketId, { internalReaderId: reader });
      await canReadCommentAttachment(knex, tenant, reader, attachments.get(sharedNote)!);
      await canReadCommentAttachment(knex, tenant, reader, plainDocumentId);
      await searchPrincipal(reader);
    };
    /** What one reader gets on each of the four surfaces, over this file's rows. */
    const surfaces = async (reader: string | LoadedUser) => ({
      comments: onlyMine((await Comment.getAllbyTicketId(knex, tenant, ticketId, reader)).map(c => c.comment_id)),
      privateAttachmentReadable: await canReadCommentAttachment(knex, tenant, reader, attachments.get(privateNotes[0])!),
      sharedAttachmentReadable: await canReadCommentAttachment(knex, tenant, reader, attachments.get(sharedNote)!),
      privateActivityEvents: (await readTicketActivity(knex, tenant, ticketId, { internalReaderId: reader }))
        .filter(row => privateNotes.includes(row.entity_id as string)).length,
      searchHits: sorted((await searchHits(await searchPrincipal(reader))).map(h => h.id)),
    });
    const seatSurfaces = () => ({
      comments: sorted([sharedNote, requesterComment]), privateAttachmentReadable: false, sharedAttachmentReadable: true,
      privateActivityEvents: 0, searchHits: sorted([sharedNote, requesterComment]),
    });
    const staffSurfaces = () => ({
      comments: sorted(mine()), privateAttachmentReadable: true, sharedAttachmentReadable: true,
      privateActivityEvents: 11, searchHits: sorted(mine()),
    });
    /**
     * A revoked technician reads comments as staff do (the audience reader), but stays in the seat
     * authority class, which grants nothing: no ticket access, so no attachment bytes and no search
     * rows. Search applies the ticket read policy; the audience alone does not admit a comment.
     */
    const revokedSeatSurfaces = () => ({ ...staffSurfaces(), privateAttachmentReadable: false, sharedAttachmentReadable: false, searchHits: [] });
    const readableTicketsOf = async (userId: string) => runWithTenant(tenant, async () =>
      readableTicketIds(knex, await createTicketReadScope(knex, tenant, { user_id: userId, user_type: 'internal', tenant, roles: [] } as any), [ticketId]));
    /** The seat technician, named by id and by loaded row, reads only its audiences on every surface. */
    const seatReadsOnlyItsAudiences = async () => {
      expect(await surfaces(seatUser)).toEqual(seatSurfaces());
      expect(await surfaces(await loaded(seatUser))).toEqual(seatSurfaces());
    };
    const restore = () => { delete process.env.FORCE_CAPABILITIES; participation(); clearCapabilityCache(); };

    it('a loaded staff row reads every surface in full with no seat table in any statement', async () => {
      const staff = await loaded(mspUser);
      expect(staff.seat_reader).toBe(false);
      expect(await admitCommentAudienceReader(knex, tenant, { userId: mspUser, userType: 'internal', seatReader: staff.seat_reader })).toEqual({ kind: 'staff', tenant });
      const sql = await statements(readEverySurface(staff));
      expect(sql.length).toBeGreaterThan(0);
      expect(seatSqlOutsideKernel(sql)).toEqual([]);
      expect(await surfaces(staff)).toEqual(staffSurfaces());
    });

    it('a bare user id is never presumed staff: the statement asks the seat tables', async () => {
      expect((await statements(readEverySurface(mspUser))).some(text => /co_managed_seat_assignments/.test(text))).toBe(true);
      expect(await surfaces(mspUser)).toEqual(staffSurfaces());
      // A row loaded without the marker says nothing either, and is checked the same way.
      const { seat_reader: _unknown, ...unmarked } = await loaded(mspUser);
      expect((await statements(readEverySurface(unmarked))).some(text => /co_managed_seat_assignments/.test(text))).toBe(true);
    });

    it('the seat technician is filtered whether named by id or by loaded row', async () => {
      expect((await loaded(seatUser)).seat_reader).toBe(true);
      expect(await admitCommentAudienceReader(knex, tenant, { userId: seatUser, userType: 'internal', seatReader: true })).toEqual({ kind: 'seat', tenant, clientId });
      expect(await admitCommentAudienceReader(knex, tenant, { userId: seatUser, userType: 'internal' })).toEqual({ kind: 'seat', tenant, clientId });
      await seatReadsOnlyItsAudiences();
    });

    it.each<[string, () => void, string]>([
      ['never registered', () => registerCapabilityParticipation('co-managed', null), 'resolver-unregistered'],
      ['whose participation read fails', () => registerCapabilityParticipation('co-managed', async () => { throw new Error('participation read failed'); }), 'participation-error'],
      ['forced off', () => { process.env.FORCE_CAPABILITIES = 'co-managed:off'; }, 'forced-off'],
      ['forced on', () => { process.env.FORCE_CAPABILITIES = 'co-managed:on'; }, 'forced-on'],
      ['forced to a malformed value', () => { process.env.FORCE_CAPABILITIES = 'co-managed:sideways'; }, 'forced-malformed'],
    ])('a co-managed capability %s changes nothing for a seat technician or for staff', async (_name, arrange, reason) => {
      arrange();
      clearCapabilityCache();
      try {
        expect((await serves('co-managed', tenant)).reasons.served).toBe(reason);
        await seatReadsOnlyItsAudiences();
        const staff = await loaded(mspUser);
        expect(await surfaces(staff)).toEqual(staffSurfaces());
        expect(seatSqlOutsideKernel(await statements(readEverySurface(staff)))).toEqual([]);
      } finally { restore(); }
    });

    it('a seat bound just after the capability gate cached "not participating" is filtered on the next read', async () => {
      const entitlement = await t('co_managed_entitlements').first();
      const assignment = { arrangement_id: arrangementId, user_id: seatUser };
      await t('co_managed_seat_assignments').where(assignment).update({ state: 'revoked', revoked_at: new Date() });
      await t('co_managed_entitlements').delete();
      clearCapabilityCache();
      try {
        // The gate reads the tenant before its first entitlement row and caches the negative.
        expect((await serves('co-managed', tenant)).reasons.served).toBe('not-participating');
        expect(await readableTicketsOf(seatUser)).toEqual(new Set());
        expect(await surfaces(await loaded(seatUser))).toEqual(revokedSeatSurfaces());

        await t('co_managed_entitlements').insert(entitlement);
        await t('co_managed_seat_assignments').insert({ tenant, assignment_id: randomUUID(), ...assignment, state: 'active' });
        // Still cached, and it does not matter.
        expect((await serves('co-managed', tenant)).reasons.served).toBe('not-participating');
        await seatReadsOnlyItsAudiences();
      } finally {
        if (!await t('co_managed_entitlements').first('tenant')) await t('co_managed_entitlements').insert(entitlement);
        if (!await t('co_managed_seat_assignments').where(assignment).whereNot('state', 'revoked').first('assignment_id')) {
          await t('co_managed_seat_assignments').insert({ tenant, assignment_id: randomUUID(), ...assignment, state: 'active' });
        }
        restore();
      }
    });

    it('a seat user whose assignment is not yet active reads nothing, on every surface', async () => {
      await t('co_managed_seat_assignments').where({ arrangement_id: arrangementId, user_id: seatUser }).whereNot('state', 'revoked').update({ state: 'invited' });
      try {
        for (const reader of [seatUser, await loaded(seatUser)]) {
          expect(await searchPrincipal(reader)).toMatchObject({ audienceReader: null });
          expect(onlyMine((await Comment.getAllbyTicketId(knex, tenant, ticketId, reader)).map(c => c.comment_id))).toEqual([]);
          expect(await canReadCommentAttachment(knex, tenant, reader, attachments.get(requesterComment)!)).toBe(false);
          const rows = (await readTicketActivity(knex, tenant, ticketId, { internalReaderId: reader })).filter(row => auditIds.includes(row.audit_id));
          expect(rows.some(row => row.entity_type === 'comment')).toBe(false);
          expect(await searchHits(await searchPrincipal(reader))).toEqual([]);
        }
      } finally {
        await t('co_managed_seat_assignments').where({ arrangement_id: arrangementId, user_id: seatUser }).whereNot('state', 'revoked').update({ state: 'active' });
      }
    });

    describe('the users.seat_reader marker', () => {
      const marker = async (userId: string) => (await loaded(userId)).seat_reader;
      const live = () => t('co_managed_seat_assignments').where({ arrangement_id: arrangementId, user_id: seatUser }).whereNot('state', 'revoked');

      it('cannot say "not bound" while an assignment binds the user: the foreign key refuses it', async () => {
        expect(await marker(seatUser)).toBe(true);
        await expect(t('users').where({ user_id: seatUser }).update({ seat_reader: false }))
          .rejects.toMatchObject({ code: '23503', constraint: 'co_managed_seat_assignments_seat_reader_foreign' });
        expect(await marker(seatUser)).toBe(true);
      });

      it('an invited assignment that names no user binds nobody', async () => {
        const assignmentId = randomUUID();
        await t('co_managed_seat_assignments').insert({ tenant, assignment_id: assignmentId, arrangement_id: arrangementId, state: 'invited' });
        try {
          expect((await t('co_managed_seat_assignments').where({ assignment_id: assignmentId }).first('binds_seat_reader')).binds_seat_reader).toBeNull();
        } finally {
          await t('co_managed_seat_assignments').where({ assignment_id: assignmentId }).delete();
        }
      });

      it('where no trigger runs (Citus), binding an unmarked user is refused until the command marks them', async () => {
        const rollback = new Error('rollback');
        await expect(knex.transaction(async (trx) => {
          const tt = (table: string) => tenantDb(trx, tenant).table(table);
          await trx.raw('ALTER TABLE co_managed_seat_assignments DISABLE TRIGGER co_managed_seat_assignment_marks_reader');
          await retainBuiltinResolverSubject(trx, { tenant, userId: mspUser }, CO_MANAGED_SEAT_RESOLVER_ID);
          const binding = { tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: mspUser, state: 'active' };
          await trx.raw('SAVEPOINT unmarked');
          await expect(tt('co_managed_seat_assignments').insert(binding))
            .rejects.toMatchObject({ code: '23503', constraint: 'co_managed_seat_assignments_seat_reader_foreign' });
          await trx.raw('ROLLBACK TO SAVEPOINT unmarked');
          await tt('users').where({ user_id: mspUser }).update({ seat_reader: true });
          await tt('co_managed_seat_assignments').insert(binding);
          throw rollback;
        })).rejects.toBe(rollback);
        expect(await marker(mspUser)).toBe(false);
      });

      // Plain Postgres keeps the marker in step by trigger; on Citus the binding command does.
      it('follows an assignment written directly: set when it binds, cleared when the last one is revoked or deleted', async () => {
        expect(await marker(mspUser)).toBe(false);
        await live().update({ state: 'revoked', revoked_at: new Date() });
        try {
          expect(await marker(seatUser)).toBe(false);
          expect(await surfaces(await loaded(seatUser))).toEqual(revokedSeatSurfaces());

          const assignmentId = randomUUID();
          await t('co_managed_seat_assignments').insert({ tenant, assignment_id: assignmentId, arrangement_id: arrangementId, user_id: seatUser, state: 'invited' });
          expect(await marker(seatUser)).toBe(true);
          await t('co_managed_seat_assignments').where({ assignment_id: assignmentId }).delete();
          expect(await marker(seatUser)).toBe(false);
        } finally {
          if (!await live().first('assignment_id')) {
            await t('co_managed_seat_assignments').insert({ tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: seatUser, state: 'active' });
          }
        }
        expect(await marker(seatUser)).toBe(true);
        await seatReadsOnlyItsAudiences();
      });
    });
  });

  /**
   * alga-2026-0003767: smart search reads comment text from the index and sends it to an external
   * scorer, so the live comment has to admit the row. Nothing here reindexes after a change unless
   * it says so: that is the lost or late reindex the check exists for. These cases use their own
   * tickets, so the exact comment sets asserted on the shared ticket are untouched.
   */
  describe('ticket smart search checks the live comment', () => {
    let smartTicket: string;
    let otherTicket: string;
    let portalUser: string;
    const contactId = randomUUID();
    const roleIds: string[] = [];
    /** Permission rows this block had to add; seeded rows are used as they are. */
    const permissionIds: string[] = [];
    const created: string[] = [];

    async function grantTicketRead(userIds: string[], portal: boolean) {
      const roleId = randomUUID();
      const audience = { msp: !portal, client: portal };
      let permissionId: string | undefined = (await t('permissions').where({ resource: 'ticket', action: 'read', ...(portal ? { client: true } : { msp: true }) }).first('permission_id'))?.permission_id;
      if (!permissionId) {
        permissionId = randomUUID();
        await t('permissions').insert({ tenant, permission_id: permissionId, resource: 'ticket', action: 'read', ...audience });
        permissionIds.push(permissionId);
      }
      await t('roles').insert({ tenant, role_id: roleId, role_name: `Smart search ${roleId}`, ...audience });
      await t('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
      for (const userId of userIds) await t('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
      roleIds.push(roleId);
    }

    async function newTicket() {
      const base = await t('tickets').where({ ticket_id: ticketId }).first('board_id', 'status_id', 'priority_id', 'contact_name_id');
      return insertTicket(knex, {
        tenantId: tenant, userId: mspUser, clientId, boardId: base.board_id, openStatusId: base.status_id,
        priorityId: base.priority_id, contactId: base.contact_name_id,
      } as any);
    }

    async function index(commentId: string) {
      const doc = await ticketCommentIndexer.loadOne(knex, tenant, commentId);
      expect(doc).not.toBeNull();
      await upsertSearchDoc(knex, doc!);
    }

    const AUDIENCES = {
      requester: { is_internal: false },
      shared_it: { is_internal: true, collaboration_audience: 'shared_it' },
      private: { is_internal: true },
    } as const;

    /** An indexed comment whose text is a marker of its own. */
    async function indexed(audience: keyof typeof AUDIENCES, onTicket = smartTicket) {
      const marker = `marker${randomUUID().replace(/-/g, '')}`;
      const id = await comment({ ticket_id: onTicket, ...AUDIENCES[audience], note: marker, markdown_content: marker });
      created.push(id);
      await index(id);
      return { id, marker };
    }

    const indexRow = (commentId: string) => t('app_search_index').where({ object_type: 'ticket_comment', object_id: commentId });
    const threadOf = async (commentId: string) => (await t('comments').where({ comment_id: commentId }).first('thread_id')).thread_id as string;

    async function makePrivate(commentId: string) {
      await t('comment_threads').where({ thread_id: await threadOf(commentId) }).update({ is_internal: true, collaboration_audience: 'organization_private' });
      await t('comments').where({ comment_id: commentId }).update({ is_internal: true });
    }

    /** Candidates as the smart search runner loads them, with the statements it sent. */
    async function load(userId: string, ticketIds = [smartTicket], readerTenant = tenant) {
      const user = await t('users').where({ user_id: userId }).first();
      if (user.user_type === 'client') user.clientId = clientId;
      const queries: Array<{ sql: string; bindings: unknown[] }> = [];
      const candidates = await runWithTenant(readerTenant, () => knex.transaction((trx) => {
        trx.on('query', (query: { sql: string; bindings: unknown[] }) => queries.push(query));
        return loadTicketCandidates(trx, readerTenant, user, ticketIds, new Map(ticketIds.map(id => [id, []])));
      }));
      return { candidates, queries, text: JSON.stringify(candidates) };
    }

    const commentText = (candidates: Awaited<ReturnType<typeof load>>['candidates']) =>
      candidates.flatMap(candidate => (candidate.state.comments as Array<{ text: string }>).map(c => c.text));

    /** The requests the scorer receives for these candidates. */
    async function score(candidates: Awaited<ReturnType<typeof load>>['candidates']) {
      const requests: unknown[] = [];
      await scoreBatch({
        systemOne: async (request: any) => {
          requests.push(request);
          return { model: 'fake', answers: Object.fromEntries(Object.keys(request.questions).map(ref => [ref, { type: 'noul', noul: 0.5 }])) };
        },
      } as any, TICKET_RELEVANCE, 'marker', candidates, new AbortController().signal);
      return requests;
    }

    beforeAll(async () => {
      smartTicket = await newTicket();
      otherTicket = await newTicket();
      await grantTicketRead([mspUser, seatUser], false);
      await t('contacts').insert({ tenant, contact_name_id: contactId, full_name: 'Smart search requester', client_id: clientId, email: `smart-${contactId}@example.com` });
      portalUser = await createUser(knex, tenant, { user_type: 'client', contact_id: contactId });
      await grantTicketRead([portalUser], true);
    }, 120_000);

    afterEach(async () => {
      for (const id of created.splice(0)) {
        await indexRow(id).delete();
        const found = await t('comments').where({ comment_id: id }).first('thread_id');
        if (!found) continue;
        await t('comment_threads').where({ thread_id: found.thread_id }).delete().catch(() => undefined);
        await t('comments').where({ comment_id: id }).delete().catch(() => undefined);
        await t('comment_threads').where({ thread_id: found.thread_id }).delete().catch(() => undefined);
      }
    });

    afterAll(async () => {
      for (const roleId of roleIds) {
        await t('user_roles').where({ role_id: roleId }).delete();
        await t('role_permissions').where({ role_id: roleId }).delete();
        await t('roles').where({ role_id: roleId }).delete();
      }
      await t('permissions').whereIn('permission_id', permissionIds).delete();
      if (portalUser) await t('users').where({ user_id: portalUser }).delete().catch(() => undefined);
      await t('contacts').where({ contact_name_id: contactId }).delete().catch(() => undefined);
      await t('tickets').whereIn('ticket_id', [smartTicket, otherTicket].filter(Boolean)).delete().catch(() => undefined);
    });

    it('text of a comment made private after indexing neither reaches the scorer nor the candidate', async () => {
      const { id, marker } = await indexed('requester');
      expect((await load(seatUser)).text).toContain(marker);

      await makePrivate(id);
      const stale = await indexRow(id).first('body', 'metadata');
      expect(stale.body).toContain(marker);
      expect(stale.metadata.audience).toBe('requester');

      const { candidates, text } = await load(seatUser);
      const requests = await score(candidates);
      expect(requests).toHaveLength(1);
      expect(candidates.map(c => c.id)).toEqual([smartTicket]);
      expect.soft(text).not.toContain(marker);
      expect.soft(JSON.stringify(requests)).not.toContain(marker);
    });

    it('sends no comment moved into a named conversation after indexing, to any reader', async () => {
      const moved = await indexed('requester');
      const kept = await indexed('requester');
      // Moved after indexing: the indexer refuses a comment already in a named conversation.
      const conversationId = randomUUID();
      await t('conversations').insert({
        tenant, conversation_id: conversationId, owner_type: 'ticket', owner_id: smartTicket, name: 'Vendor case',
        kind: 'internal', audience: 'organization_private', created_by: mspUser, creation_operation_id: randomUUID(),
      });
      const threadId = await threadOf(moved.id);
      try {
        await t('comment_threads').where({ thread_id: threadId }).update({ conversation_id: conversationId });
        expect((await indexRow(moved.id).first('body')).body).toContain(moved.marker);

        for (const reader of [mspUser, seatUser, portalUser]) {
          const { candidates, text } = await load(reader);
          const requests = await score(candidates);
          expect(requests).toHaveLength(1);
          expect(JSON.stringify(requests)).toContain(kept.marker);
          expect.soft(text).not.toContain(moved.marker);
          expect.soft(JSON.stringify(requests)).not.toContain(moved.marker);
        }
      } finally {
        // The thread references the conversation; afterEach removes both comments.
        await t('comment_threads').where({ thread_id: threadId }).update({ conversation_id: null });
        await t('conversations').where({ conversation_id: conversationId }).delete();
      }
    });

    it('sends unchanged requester and shared IT comments to a seat technician', async () => {
      const requester = await indexed('requester');
      const shared = await indexed('shared_it');
      const { text } = await load(seatUser);
      expect(text).toContain(requester.marker);
      expect(text).toContain(shared.marker);
    });

    it('still sends a comment made private to MSP staff', async () => {
      const { id, marker } = await indexed('requester');
      await makePrivate(id);
      expect((await load(mspUser)).text).toContain(marker);
    });

    it('does not send a private comment to a seat technician, even when the index row says requester', async () => {
      const { id, marker } = await indexed('private');
      expect((await load(seatUser)).text).not.toContain(marker);
      await indexRow(id).update({ is_internal_only: false, metadata: knex.raw(`metadata || '{"audience":"requester"}'::jsonb`) });
      expect((await load(seatUser)).text).not.toContain(marker);
      expect((await load(mspUser)).text).toContain(marker);
    });

    it.each([
      ['deleted', { deleted_at: new Date() }],
      ['unpublished', { publish_state: 'scheduled' }],
    ])('does not send a comment %s after indexing to any reader', async (_name, change) => {
      const changed = await indexed('requester');
      const kept = await indexed('requester');
      await t('comments').where({ comment_id: changed.id }).update(change);
      for (const reader of [mspUser, seatUser, portalUser]) {
        const { text } = await load(reader);
        expect(text).not.toContain(changed.marker);
        expect(text).toContain(kept.marker);
      }
    });

    it('sends a moved comment under neither ticket until it is reindexed', async () => {
      const { id, marker } = await indexed('requester');
      const threadId = await threadOf(id);
      await t('comment_threads').where({ thread_id: threadId }).update({ ticket_id: otherTicket });
      await t('comments').where({ comment_id: id }).update({ ticket_id: otherTicket });
      for (const reader of [mspUser, seatUser]) expect((await load(reader, [smartTicket, otherTicket])).text).not.toContain(marker);

      await index(id);
      const { candidates } = await load(seatUser, [smartTicket, otherTicket]);
      expect(commentText(candidates.filter(c => c.id === otherTicket))).toEqual([marker]);
      expect(commentText(candidates.filter(c => c.id === smartTicket))).toEqual([]);
    });

    it('sends no comment to a seat user whose arrangement has ended', async () => {
      await indexed('requester');
      await indexed('shared_it');
      await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).update({ state: 'ended', ended_at: new Date() });
      try {
        const { candidates } = await load(seatUser);
        expect(candidates).toHaveLength(1);
        expect(commentText(candidates)).toEqual([]);
      } finally {
        await t('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).update({ state: 'active', ended_at: null });
      }
    });

    it('sends a portal requester their requester comments and no internal or shared IT comment', async () => {
      const requester = await indexed('requester');
      const internal = await indexed('private');
      const shared = await indexed('shared_it');
      const madePrivate = await indexed('requester');
      await makePrivate(madePrivate.id);
      const { candidates } = await load(portalUser);
      expect(commentText(candidates)).toEqual([requester.marker]);
      for (const hidden of [internal, shared, madePrivate]) expect(JSON.stringify(candidates)).not.toContain(hidden.marker);
    });

    it('does not let 40 newer hidden rows use up the limit of an older visible one', async () => {
      const visible = await indexed('requester');
      await indexRow(visible.id).update({ source_updated_at: new Date('2000-01-01T00:00:00Z') });
      for (let n = 0; n < 40; n++) {
        const hidden = await indexed('requester');
        await t('comments').where({ comment_id: hidden.id }).update({ deleted_at: new Date() });
      }
      expect(commentText((await load(seatUser)).candidates)).toEqual([visible.marker]);
    }, 120_000);

    it('admits the same comments under a policy SQL cannot express, evaluating only the chunk tickets', async () => {
      const requester = await indexed('requester');
      const shared = await indexed('shared_it');
      const hidden = await indexed('private');
      const bundle = await createAuthorizationBundle(knex, { tenant, name: `Smart search ${randomUUID()}`, actorUserId: mspUser });
      const target = { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: mspUser };
      await upsertBundleRule(knex, { ...target, resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientId] } });
      await t('authorization_bundle_rules').where({ revision_id: bundle.revisionId }).update({ constraint_key: 'future_ticket_visibility' });
      await publishBundleRevision(knex as any, target);
      await createBundleAssignment(knex, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: seatUser, actorUserId: mspUser });
      try {
        const { candidates, queries, text } = await load(seatUser);
        expect(commentText(candidates).sort()).toEqual([requester.marker, shared.marker].sort());
        expect(text).not.toContain(hidden.marker);
        // The per-row fallback loads its authorization rows with DISTINCT ON; it must see the chunk only.
        const evaluated = queries.filter(query => /distinct on \("t"\."ticket_id"\)/.test(query.sql));
        expect(evaluated.length).toBeGreaterThan(0);
        for (const query of evaluated) {
          expect(query.bindings).toContain(smartTicket);
          expect(query.bindings).not.toContain(otherTicket);
          expect(query.sql).toMatch(/"t"\."ticket_id" in \(/);
        }
      } finally {
        await t('authorization_bundle_assignments').where({ bundle_id: bundle.bundleId }).delete();
        await t('authorization_bundles').where({ bundle_id: bundle.bundleId }).update({ published_revision_id: null });
        await t('authorization_bundle_rules').where({ bundle_id: bundle.bundleId }).delete();
        await t('authorization_bundle_revisions').where({ bundle_id: bundle.bundleId }).delete();
        await t('authorization_bundles').where({ bundle_id: bundle.bundleId }).delete();
      }
    });

    it('sends ticket fields and no comment text when policy resolution throws', async () => {
      const { marker } = await indexed('requester');
      const resolver = vi.spyOn(ticketReadAuthorization, 'createTicketReadScope').mockRejectedValue(new Error('resolver unavailable'));
      try {
        const { candidates, text } = await load(seatUser);
        expect(resolver).toHaveBeenCalled();
        expect(candidates.map(c => c.id)).toEqual([smartTicket]);
        expect(candidates[0].state.title).toBeTruthy();
        expect(text).not.toContain(marker);
      } finally {
        resolver.mockRestore();
      }
    });

    it('sends ticket fields and no comment text when a custom comment verifier is registered', async () => {
      const { marker } = await indexed('requester');
      const restore = registerSearchVisibilityVerifier('ticket_comment', async () => true);
      try {
        const { candidates, text } = await load(mspUser);
        expect(candidates.map(c => c.id)).toEqual([smartTicket]);
        expect(text).not.toContain(marker);
      } finally {
        restore();
      }
      expect((await load(mspUser)).text).toContain(marker);
    });

    it('does not admit a comment that exists only in another tenant under the same id', async () => {
      const { id, marker } = await indexed('requester');
      const foreign = await createSecondaryTenant(knex);
      const fixture = await createCloseRulesFixture(knex, foreign.tenantId, foreign.userId);
      const foreignTicket = await insertTicket(knex, fixture);
      const threadId = await threadOf(id);
      const live = await t('comments').where({ comment_id: id }).first();
      const thread = await t('comment_threads').where({ thread_id: threadId }).first();
      const theirs = (table: string) => tenantDb(knex, foreign.tenantId).table(table);
      await theirs('comment_threads').insert({ ...thread, tenant: foreign.tenantId, ticket_id: foreignTicket, created_by: foreign.userId });
      await theirs('comments').insert({ ...live, tenant: foreign.tenantId, ticket_id: foreignTicket, user_id: foreign.userId });
      try {
        await t('comments').where({ comment_id: id }).update({ deleted_at: new Date() });
        expect((await load(mspUser)).text).not.toContain(marker);
      } finally {
        await theirs('comments').where({ comment_id: id }).delete();
        await theirs('comment_threads').where({ thread_id: threadId }).delete();
      }
    });
  });

  it('ordinary search with live source visibility returns the same comments', async () => {
    for (const [userId, expected] of [[mspUser, mine()], [seatUser, [sharedNote, requesterComment]]] as const) {
      const user = await t('users').where({ user_id: userId }).first();
      const acl = await searchPrincipal(userId);
      await runWithTenant(tenant, () => prepareSearchVisibility(knex, acl, user, ['ticket_comment'] as any));
      expect(acl.fallbackTypes).toEqual([]);
      expect(sorted((await searchHits(acl)).map(h => h.id))).toEqual(sorted(expected));
    }
  });

  it('the in-statement reader agrees with the resolver and the TypeScript predicate on every row', async () => {
    const rows = await tenantDb(knex, tenant).table('comments as c')
      .join('comment_threads as th', function () { this.on('th.thread_id', 'c.thread_id').andOn('th.tenant', 'c.tenant'); })
      .join('comments as root', function () { this.on('root.comment_id', 'th.root_comment_id').andOn('root.tenant', 'th.tenant'); })
      .where('c.ticket_id', ticketId).where('c.tenant', tenant)
      .select('c.comment_id', 'th.collaboration_audience', 'th.is_internal', 'root.is_internal as root_is_internal', 'c.is_internal as comment_is_internal');
    for (const userId of [mspUser, seatUser]) {
      const reader = await resolveCommentAudienceReader(knex, tenant, { userId, userType: 'internal' });
      const expected = rows.filter(row => isContentAudienceVisible(resolveCommentAudienceForRead(row), { tenant, clientId }, reader)).map(row => row.comment_id);
      const actual = (await Comment.getAllbyTicketId(knex, tenant, ticketId, userId)).map(c => c.comment_id as string);
      expect(sorted(actual)).toEqual(sorted(expected));
    }
  });
});
