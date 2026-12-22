/**
 * `comments.metadata.mailboxOwnerReply`: this comment is a reply the owner of a connected mailbox
 * sent from their own mail client. The people listed already received it as an email.
 */
import type { EmailMessageDetails } from '../../interfaces/inbound-email.interfaces';
import { normalizeEmailAddress } from '../email/addressUtils';

export interface MailboxOwnerReplyMetadata {
  /** Lower-cased addresses the original email reached; the comment email skips them. */
  alreadyDelivered: string[];
  /**
   * The other addresses of the contacts among them. The comment email skips these too: a ticket
   * mails a contact at the primary address, whichever one the reply was sent to.
   */
  sameContactAddresses?: string[];
}

/** The mailbox itself is listed too: it holds the sent copy, and mailing it would loop back in. */
export function buildMailboxOwnerReplyMetadata(
  emailData: Pick<EmailMessageDetails, 'from' | 'to' | 'cc'>,
  recipientContactAddresses: string[] = []
): MailboxOwnerReplyMetadata {
  const normalize = (emails: Array<string | undefined>) => Array.from(new Set(
    emails.map((email) => normalizeEmailAddress(email)).filter((email): email is string => Boolean(email))
  ));
  const alreadyDelivered = normalize(
    [emailData.from, ...(emailData.to ?? []), ...(emailData.cc ?? [])].map((entry) => entry?.email)
  );
  const sameContactAddresses = normalize(recipientContactAddresses).filter((email) => !alreadyDelivered.includes(email));
  return { alreadyDelivered, ...(sameContactAddresses.length ? { sameContactAddresses } : {}) };
}

export function readMailboxOwnerReply(metadata: unknown): MailboxOwnerReplyMetadata | null {
  const raw = (metadata as { mailboxOwnerReply?: Record<keyof MailboxOwnerReplyMetadata, unknown> } | null | undefined)?.mailboxOwnerReply;
  if (!raw || typeof raw !== 'object') return null;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((email): email is string => typeof email === 'string') : [];
  const sameContactAddresses = strings(raw.sameContactAddresses);
  return {
    alreadyDelivered: strings(raw.alreadyDelivered),
    ...(sameContactAddresses.length ? { sameContactAddresses } : {}),
  };
}

/** Every address the comment email must skip because its owner already has the reply. */
export function mailboxOwnerReplyReachedAddresses(reply: MailboxOwnerReplyMetadata | null): string[] {
  return reply ? [...reply.alreadyDelivered, ...(reply.sameContactAddresses ?? [])] : [];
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
