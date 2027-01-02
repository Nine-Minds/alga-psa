import { conversationErrorKey } from '@alga-psa/tickets/components/ticket/conversation/errorKeys';

const EMAIL_ERRORS = new Set([
  'EMAIL_RECIPIENTS_INVALID', 'EMAIL_BODY_INVALID', 'EMAIL_SUBJECT_INVALID', 'EMAIL_MAILBOX_UNAVAILABLE',
  'EMAIL_MAILBOX_CANNOT_SEND', 'EMAIL_MAILBOX_CANNOT_RECEIVE', 'EMAIL_MAILBOX_RECEIVE_ADDRESS_MISMATCH',
  'EMAIL_REPLY_MATCHER_UNAVAILABLE', 'EMAIL_SEND_NOT_RETRYABLE', 'EMAIL_DUPLICATE_WARNING_REQUIRED',
  'EMAIL_MAILBOX_CHANGED',
]);

/** A `features/tickets` key that says what a refusal means. Codes are never shown. */
export function emailErrorKey(code: string): string {
  return EMAIL_ERRORS.has(code) ? `navigator.email.errors.${code}` : conversationErrorKey(code);
}
