import type { NativeCommentAudience } from '@alga-psa/shared/lib/commentAudience';
import { extractTicketRichTextPlainText } from './ticketRichText';

const MAX_NOTES_LENGTH = 2000;

/**
 * Notes for a time entry logged with a comment. Time entry notes travel further than an internal
 * note may (the co-managed effort view reads them), so only a comment the requester can read lends its
 * text; any other comment leaves the author's own work description, or nothing.
 */
export function commentTimeEntryNotes(input: {
  isInternal: boolean;
  audience?: NativeCommentAudience | null;
  content: string;
  workDescription?: string | null;
}): string | null {
  const requesterCanRead = !input.isInternal && (input.audience == null || input.audience === 'requester');
  const text = (requesterCanRead ? extractTicketRichTextPlainText(input.content) : input.workDescription)?.trim();
  if (!text) return null;
  return text.length > MAX_NOTES_LENGTH ? `${text.slice(0, MAX_NOTES_LENGTH - 1)}…` : text;
}
