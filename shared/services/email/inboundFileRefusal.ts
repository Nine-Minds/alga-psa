/** Why a file on an accepted conversation reply was refused on purpose. */
export type InboundFileRefusal = 'too_large' | 'too_many' | 'type' | 'security' | 'invalid';

/**
 * The reason a reader is given for a `skipped` attachment ledger row. The ledger text is the one
 * vocabulary for fresh results and duplicates. Null means there is nothing to say: an inline image
 * is imported under its embedded id, and an unavailable conversation has no reader.
 */
export function conversationFileRefusal(errorMessage: string | null | undefined): InboundFileRefusal | null {
  const message = errorMessage ?? '';
  if (message.startsWith('Inline/CID attachments referenced in body') || message === 'conversation_unavailable') return null;
  if (message.startsWith('attachment_too_large:')) return 'too_large';
  if (message === 'attachment_limit_exceeded') return 'too_many';
  if (message.startsWith('attachment_type_not_allowed:')
    || message === 'Embedded extraction only supports image MIME types') return 'type';
  if (message === 'attachment_contains_reply_routing') return 'security';
  return 'invalid';
}
