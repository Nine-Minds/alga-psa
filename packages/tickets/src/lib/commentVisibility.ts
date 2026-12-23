import { isMspPrincipalUserType, type IComment } from '@alga-psa/types';
import { stripCommentBccFromMetadata } from '@shared/lib/tickets/commentEmailRecipientsCore';

/**
 * Comment visibility projection for non-MSP principals.
 *
 * The rules mirror the client-portal ticket loader (client-tickets.ts): a
 * comment is client-visible only when it is not internal, is not in an
 * internal thread, and is `published`. Soft-deleted comments are also hidden.
 * Anything that is not an MSP principal is treated as a client (fail closed).
 */

export interface CommentThreadVisibility {
  is_internal?: boolean | null;
}

/**
 * Columns a client principal may receive on a live comment. This is an allowlist:
 * any column not listed (scheduling bookkeeping, `comment_publication_payload`
 * event-outbox jsonb, future columns) is hidden by default. The set is what the
 * shared CommentItem / TicketConversation UI renders, including collaborator
 * attribution labels. `metadata` is listed but is sanitized separately.
 */
export const CLIENT_VISIBLE_COMMENT_FIELDS = [
  'comment_id',
  'ticket_id',
  'thread_id',
  'parent_comment_id',
  'user_id',
  'contact_id',
  'author_type',
  'actor_reference_id',
  'actor_display_name',
  'actor_organization_name',
  'note',
  'markdown_content',
  'is_internal',
  'is_resolution',
  'is_system_generated',
  'audience',
  'response_source',
  'publish_state',
  'published_at',
  'created_at',
  'updated_at',
  'deleted_at',
  'metadata',
] as const;

/**
 * Known-sensitive columns that must never reach a client. Not used to filter
 * (the allowlist above does that); kept as the explicit list regression tests
 * assert against.
 */
export const CLIENT_REDACTED_COMMENT_FIELDS = [
  'comment_publication_payload',
  'scheduled_publish_at',
  'scheduled_publish_tz',
  'schedule_job_id',
  'scheduled_publish_event_id',
  'scheduled_publish_dispatched_at',
  'scheduled_response_event_id',
  'scheduled_previous_response_state',
  'scheduled_response_dispatched_at',
] as const;

/** Top-level `metadata` keys that carry internal data (inbound-email provenance and recipients). */
export const CLIENT_REDACTED_METADATA_KEYS = ['email', 'mailboxOwnerReply'] as const;

export function commentVisibleToClient(
  comment: Pick<IComment, 'is_internal' | 'publish_state' | 'deleted_at'>,
  thread?: CommentThreadVisibility | null,
): boolean {
  if (comment.is_internal) return false;
  if (thread?.is_internal) return false;
  if (comment.publish_state !== 'published') return false;
  if (comment.deleted_at) return false;
  return true;
}

/**
 * A comment's metadata as a client principal may receive it: Bcc emptied, internal-only keys
 * dropped. Every client-facing read goes through this, including the REST comments endpoint.
 */
export function redactCommentMetadataForClient(metadata: unknown): Record<string, unknown> | null {
  // Strip Bcc first (handles jsonb strings), then drop internal-only keys.
  const stripped = stripCommentBccFromMetadata(metadata);
  // Unparseable jsonb text: never pass it through.
  if (!stripped || typeof stripped !== 'object') return null;
  const cleaned: Record<string, unknown> = { ...(stripped as Record<string, unknown>) };
  for (const key of CLIENT_REDACTED_METADATA_KEYS) {
    delete cleaned[key];
  }
  return cleaned;
}

export function redactCommentForClient<T extends IComment>(comment: T): T {
  const source = comment as unknown as Record<string, unknown>;
  const redacted: Record<string, unknown> = {};
  for (const field of CLIENT_VISIBLE_COMMENT_FIELDS) {
    if (field in source) redacted[field] = source[field];
  }

  if (comment.metadata) redacted.metadata = redactCommentMetadataForClient(comment.metadata);
  return redacted as unknown as T;
}

/** Placeholder body shown for a soft-deleted comment. */
export const DELETED_COMMENT_PLACEHOLDER = '[deleted]';

/**
 * Minimal client-facing tombstone for a soft-deleted comment. Built from an
 * allowlist; it never spreads the stored row, so metadata, scheduling columns
 * and any future column are absent by construction. `deleted_at` is kept
 * because the portal comment UI (CommentItem) keys the tombstone rendering on it.
 */
export function tombstoneCommentForClient(comment: IComment): Record<string, unknown> {
  return {
    comment_id: comment.comment_id,
    thread_id: comment.thread_id,
    parent_comment_id: comment.parent_comment_id,
    created_at: comment.created_at,
    deleted_at: comment.deleted_at,
    user_id: comment.user_id,
    contact_id: comment.contact_id,
    is_internal: false,
    publish_state: comment.publish_state,
    note: DELETED_COMMENT_PLACEHOLDER,
    markdown_content: DELETED_COMMENT_PLACEHOLDER,
  };
}

/**
 * MSP principals receive rows unchanged. Client principals receive only
 * client-visible comments, with sensitive metadata redacted.
 * `threads` maps thread_id -> thread visibility (comment_threads.is_internal).
 */
export function projectCommentsForPrincipal<T extends IComment>(
  user: { user_type?: string | null },
  comments: T[],
  threads?: ReadonlyMap<string, CommentThreadVisibility>,
): T[] {
  if (isMspPrincipalUserType(user?.user_type)) {
    return comments;
  }
  return comments
    .filter((comment) =>
      commentVisibleToClient(comment, comment.thread_id ? threads?.get(comment.thread_id) : undefined),
    )
    .map(redactCommentForClient);
}
