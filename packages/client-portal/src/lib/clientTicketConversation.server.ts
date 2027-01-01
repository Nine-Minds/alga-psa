/* eslint-disable custom-rules/no-feature-to-feature-imports -- Shared projection for client-facing ticket conversations. */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isInteractiveUserType, type IComment } from '@alga-psa/types';
import { commentAudienceVisibleSql, mainStreamThreadSql } from '@alga-psa/shared/lib/commentAudience';
import { mailboxOwnerReplyAuthorName } from '@alga-psa/shared/lib/tickets/mailboxOwnerReply';
import { redactCommentForClient, tombstoneCommentForClient } from '@alga-psa/tickets/lib/commentVisibility';
import { getContactAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';

/** The comments the portal serves for one ticket, or for a batch of tickets. */
export function portalPublicTicketComments(trx: Knex, tenant: string, ticketId: string | string[]): Knex.QueryBuilder {
  const scopedDb = tenantDb(trx, tenant);
  const conversationsQuery = scopedDb.table('comments');
  scopedDb.tenantJoin(conversationsQuery, 'comment_threads as ct', 'comments.thread_id', 'ct.thread_id', { type: 'left' });
  scopedDb.tenantJoin(conversationsQuery, 'comments as rc', 'rc.comment_id', 'ct.root_comment_id', { type: 'left' });
  return conversationsQuery
    .whereIn('comments.ticket_id', Array.isArray(ticketId) ? ticketId : [ticketId])
    .where({
      'comments.is_internal': false,
      // Scheduled comments are an MSP-only draft state.  Keep this in the
      // query (rather than the UI) so portal callers cannot infer them.
      'comments.publish_state': 'published',
    })
    .where(function (this: Knex.QueryBuilder) {
      this.whereNull('ct.is_internal')
        .orWhere('ct.is_internal', false);
    })
    .where(function (this: Knex.QueryBuilder) {
      this.whereNull('comments.thread_id').orWhereRaw('?? = ??', ['ct.ticket_id', 'comments.ticket_id']);
    })
    // Same-ticket root. Citus rejects this comparison inside the outer join; the requester audience
    // below already needs a root row, so filtering here serves the same comments.
    .whereRaw('?? = ??', ['rc.ticket_id', 'comments.ticket_id'])
    .whereRaw('?', [mainStreamThreadSql(trx, 'ct')])
    // Audience is an additional restriction (never a grant): thread, root and comment flags must
    // agree on `requester`, so a damaged or relabelled row can only narrow what the portal sees.
    .whereRaw('?', [commentAudienceVisibleSql(trx, { kind: 'requester', tenant }, { thread: 'ct', root: 'rc', comment: 'comments', ownerTenant: 'comments.tenant' })]);
}

/**
 * When the newest comment the portal serves on each ticket became readable. A scheduled comment
 * counts from publication, not from when it was written. Deleted comments count: the conversation
 * still shows their placeholder. Tickets with no served comment are absent.
 */
export async function latestPortalPublicCommentTimes(
  trx: Knex, tenant: string, ticketIds: string[],
): Promise<Map<string, Date>> {
  if (ticketIds.length === 0) return new Map();
  const rows: Array<{ ticket_id: string; latest_at: Date }> = await portalPublicTicketComments(trx, tenant, ticketIds)
    .select('comments.ticket_id')
    .max({ latest_at: trx.raw('COALESCE(??, ??)', ['comments.published_at', 'comments.created_at']) })
    .groupBy('comments.ticket_id');
  return new Map(rows.map(row => [row.ticket_id, row.latest_at]));
}

export function loadPortalPublicTicketComments(
  trx: Knex, tenant: string, ticketId: string, includeBundleProvenance = false,
): Knex.QueryBuilder<ConversationRow, ConversationRow[]> {
  const query = portalPublicTicketComments(trx, tenant, ticketId);
  if (includeBundleProvenance) {
    tenantDb(trx, tenant).tenantJoin(query, 'ticket_bundle_mirrors as bm', 'comments.comment_id', 'bm.child_comment_id', { type: 'left' });
    query.select('bm.source_comment_id as bundle_mirror_source_comment_id');
  }
  return query
    .select<ConversationRow[]>('comments.*',
      // Keep microseconds when the conversation reorders historical comments;
      // a distinct alias avoids duplicating `created_at` alongside `comments.*` under Citus.
      trx.raw(`to_char(?? AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ??`, ['comments.created_at', 'created_at_iso']),
    )
    .orderBy('comments.created_at', 'asc');
}

export function portalConversationUsers(trx: Knex, tenant: string): Knex.QueryBuilder<ConversationUser, ConversationUser[]> {
  const scopedDb = tenantDb(trx, tenant);
  const usersQuery = scopedDb.table<ConversationUser>('users as u')
    .distinct<ConversationUser[]>(
      'u.user_id',
      'u.first_name',
      'u.last_name',
      'u.contact_id',
      'u.user_type',
      'd.file_id as avatar_file_id',
      'ef.mime_type as avatar_mime_type',
      'd.updated_at as avatar_updated_at'
    );
  scopedDb.tenantJoin(usersQuery, 'document_associations as da', 'da.entity_id', 'u.user_id', {
    type: 'left',
    on: (join) => {
      join.andOn('da.entity_type', '=', trx.raw('?', ['user']));
      join.andOn('da.is_entity_logo', '=', trx.raw('?', [true]));
    },
  });
  scopedDb.tenantJoin(usersQuery, 'documents as d', 'd.document_id', 'da.document_id', { type: 'left' });
  scopedDb.tenantJoin(usersQuery, 'external_files as ef', 'd.file_id', 'ef.file_id', { type: 'left' });
  return usersQuery;
}

interface ConversationUser {
  user_id: string;
  first_name?: string | null;
  last_name?: string | null;
  contact_id?: string | null;
  user_type: string;
  avatar_file_id?: string | null;
  avatar_mime_type?: string | null;
  avatar_updated_at?: Date | string | null;
}

type ConversationRow = IComment & {
  bundle_mirror_source_comment_id?: string | null;
  created_at_iso?: string;
};

function avatarUrlFromJoinedUser(user: ConversationUser): string | null {
  if (typeof user.avatar_file_id !== 'string' || !user.avatar_mime_type?.startsWith('image/')) return null;
  const timestamp = user.avatar_updated_at ? new Date(user.avatar_updated_at).getTime() : 0;
  return `/api/documents/view/${user.avatar_file_id}?t=${timestamp}`;
}

export async function projectPortalTicketConversation(
  conn: Knex,
  tenant: string,
  conversations: ConversationRow[],
  users: ConversationUser[],
  { viewerUserId, canEditOwn }: { viewerUserId?: string; canEditOwn?: boolean } = {},
) {
  const userAvatarUrls = new Map(users.map(user => [
    user.user_id,
    user.user_type === 'internal' ? avatarUrlFromJoinedUser(user) : null,
  ]));
  const contactIds = [...new Set(users.flatMap(user =>
    user.user_type === 'client' && user.contact_id ? [user.contact_id] : []))];
  let contactAvatarUrls = new Map<string, string | null>();
  if (contactIds.length > 0) {
    try {
      contactAvatarUrls = await getContactAvatarUrlsBatchAction(contactIds, tenant);
    } catch {
      // An unavailable avatar does not hide an otherwise readable comment.
    }
  }
  const usersById = new Map(users.map(user => [user.user_id, user]));
  const commentContactIds = [...new Set(conversations.flatMap(comment => comment.contact_id ? [comment.contact_id] : []))];
  const commentContacts: Array<{ contact_name_id: string; full_name: string | null }> = commentContactIds.length > 0
    ? await tenantDb(conn, tenant).table('contacts')
      .select('contact_name_id', 'full_name')
      .whereIn('contact_name_id', commentContactIds)
    : [];
  const contactsById = new Map(commentContacts.map(contact => [contact.contact_name_id, contact]));

  // Every portal comment goes through the shared client projection: deleted rows become an
  // allowlisted tombstone, all others are redacted (scheduling columns, Bcc, metadata.email).
  // Parent masking runs on the projected objects: a reply never points at a parent the portal
  // was not served.
  const servedIds = new Set(conversations.map((c) => c.comment_id));
  const projectedConversations = conversations.map((comment) => {
    const { bundle_mirror_source_comment_id, created_at_iso, ...commentRow } = comment;
    if (created_at_iso !== undefined) commentRow.created_at = created_at_iso;
    const projected = commentRow.deleted_at
      ? tombstoneCommentForClient(commentRow) as Partial<IComment>
      : redactCommentForClient(commentRow);
    const authorUser = commentRow.user_id ? usersById.get(commentRow.user_id) : undefined;
    const authorContact = commentRow.contact_id ? contactsById.get(commentRow.contact_id) : undefined;
    const mailboxAuthorName = !commentRow.user_id && !commentRow.contact_id
      ? mailboxOwnerReplyAuthorName(commentRow.metadata)
      : null;

    let safeAuthor: IComment['portal_author'];
    if (projected.actor_display_name && projected.actor_organization_name) {
      safeAuthor = { name: `${projected.actor_display_name} (${projected.actor_organization_name})`, role: 'collaborator', avatarUrl: null };
    } else if (authorUser) {
      const avatarUrl = authorUser.user_type === 'client' && authorUser.contact_id
        ? contactAvatarUrls.get(authorUser.contact_id)
        : userAvatarUrls.get(authorUser.user_id);
      const role = authorUser.user_type === 'internal' ? 'staff' : isInteractiveUserType(authorUser.user_type) ? 'client' : 'service';
      safeAuthor = { name: [authorUser.first_name, authorUser.last_name].filter(Boolean).join(' ').trim(), role, avatarUrl: avatarUrl ?? null };
    } else if (authorContact) {
      safeAuthor = { name: authorContact.full_name || '', role: 'contact', avatarUrl: null };
    } else if (mailboxAuthorName) {
      safeAuthor = { name: mailboxAuthorName, role: 'staff', avatarUrl: null };
    } else if (projected.is_system_generated) {
      safeAuthor = { name: 'System', role: 'system', avatarUrl: null };
    }

    const { user_id: _userId, contact_id: _contactId, actor_reference_id: _actorId, ...safeComment } = projected;
    const parentId = safeComment.parent_comment_id;
    const canModify = Boolean(canEditOwn && !projected.is_system_generated && !projected.actor_display_name && commentRow.user_id === viewerUserId);
    return {
      ...safeComment,
      ...(parentId && !servedIds.has(parentId) ? { parent_comment_id: null } : {}),
      ...(safeAuthor ? { portal_author: safeAuthor } : {}),
      ...(!projected.deleted_at ? { portal_can_edit: canModify, portal_can_delete: canModify } : {}),
      bundle_mirror_source: bundle_mirror_source_comment_id ? { source_comment_id: bundle_mirror_source_comment_id } : null,
    } as IComment;
  });

  return { conversations: projectedConversations, userAvatarUrls };
}
