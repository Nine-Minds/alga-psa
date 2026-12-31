const COMMENT_HASH_PREFIX = '#comment-';
export const ALL_ACTIVITY = 'all';

export interface TicketConversationLocation {
  conversationId: string | null;
  commentId: string | null;
}

export const TICKET_STREAM: TicketConversationLocation = { conversationId: null, commentId: null };

export function readTicketConversationLocation(href: string): TicketConversationLocation {
  const url = new URL(href);
  const selections = url.searchParams.getAll('conversation');
  let commentId: string | null = null;
  if (url.hash.startsWith(COMMENT_HASH_PREFIX)) {
    try {
      commentId = decodeURIComponent(url.hash.slice(COMMENT_HASH_PREFIX.length)).toLowerCase();
    } catch {
      commentId = '';
    }
  }
  return {
    conversationId: selections.length > 1 ? '' : selections[0]?.toLowerCase() ?? null,
    commentId,
  };
}

export function ticketConversationHref(href: string, target: TicketConversationLocation): string {
  const url = new URL(href);
  if (target.conversationId === null) url.searchParams.delete('conversation');
  else url.searchParams.set('conversation', target.conversationId);
  if (target.commentId !== null) url.hash = COMMENT_HASH_PREFIX + encodeURIComponent(target.commentId);
  else if (url.hash.startsWith(COMMENT_HASH_PREFIX)) url.hash = '';
  return url.href;
}

/** The ticket stream behind a drawer may hold the same anchors, so a drawer prefixes its own. */
export function ticketConversationMessageAnchorId(id: string, commentId: string, isInDrawer?: boolean) {
  return `${isInDrawer ? `${id}-` : ''}comment-${commentId}`;
}
