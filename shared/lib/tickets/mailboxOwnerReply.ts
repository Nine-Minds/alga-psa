/**
 * `comments.metadata.mailboxOwnerReply`: this comment is a reply the owner of a connected mailbox
 * sent from their own mail client. The people listed already received it as an email.
 */
import type { EmailMessageDetails } from '../../interfaces/inbound-email.interfaces';
import { normalizeEmailAddress } from '../email/addressUtils';

export interface MailboxOwnerReplyMetadata {
  /** Lower-cased addresses the original email reached; the comment email skips them. */
  alreadyDelivered: string[];
}

/** The mailbox itself is listed too: it holds the sent copy, and mailing it would loop back in. */
export function buildMailboxOwnerReplyMetadata(
  emailData: Pick<EmailMessageDetails, 'from' | 'to' | 'cc'>
): MailboxOwnerReplyMetadata {
  const addresses = [emailData.from, ...(emailData.to ?? []), ...(emailData.cc ?? [])]
    .map((entry) => normalizeEmailAddress(entry?.email))
    .filter((email): email is string => Boolean(email));
  return { alreadyDelivered: Array.from(new Set(addresses)) };
}

export function readMailboxOwnerReply(metadata: unknown): MailboxOwnerReplyMetadata | null {
  const raw = (metadata as { mailboxOwnerReply?: { alreadyDelivered?: unknown } } | null | undefined)?.mailboxOwnerReply;
  if (!raw || typeof raw !== 'object') return null;
  return {
    alreadyDelivered: Array.isArray(raw.alreadyDelivered)
      ? raw.alreadyDelivered.filter((email): email is string => typeof email === 'string')
      : [],
  };
}

/** Who the owner's reply was addressed to: everyone it reached except the mailbox that sent it. */
export function mailboxOwnerReplyRecipients(metadata: unknown): string[] {
  const reply = readMailboxOwnerReply(metadata);
  if (!reply) return [];
  const from = normalizeEmailAddress((metadata as { email?: { fromAddress?: string } }).email?.fromAddress);
  return reply.alreadyDelivered.filter((email) => email !== from);
}

/**
 * Display name of a mailbox-owner reply that no user is the author of (a shared mailbox).
 * Null for every other comment.
 */
export function mailboxOwnerReplyAuthorName(metadata: unknown): string | null {
  if (!readMailboxOwnerReply(metadata)) return null;
  const email = (metadata as { email?: { fromName?: unknown; fromAddress?: unknown } }).email;
  for (const value of [email?.fromName, email?.fromAddress]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}
