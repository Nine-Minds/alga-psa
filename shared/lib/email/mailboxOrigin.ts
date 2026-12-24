/**
 * Proof that a message whose From is the connected mailbox was really sent from inside that
 * mailbox. A From address alone can be forged, so the caller must treat "not proven" as
 * "do not attribute". Kept apart from `senderAuth`: SPF/DKIM/DMARC never exist on a
 * mailbox's own sent copy.
 */
import type { EmailMessageDetails, MailboxOriginEvidence } from '../../interfaces/inbound-email.interfaces';
import { isMicrosoftIntraOrgSender } from './senderAuthVerification';

/** Headers Gmail's own inbound delivery adds; an outside sender cannot remove them. */
const INBOUND_DELIVERY_HEADERS = new Set([
  'authentication-results',
  'arc-authentication-results',
  'received-spf',
  'delivered-to',
  'x-received',
]);

/** Gmail's system label as IMAP reports it. A user label can never carry the backslash. */
const GMAIL_SENT_LABEL = '\\sent';

/**
 * INGESTION-SIDE ONLY. `gmailLabels` is what the server returned for X-GM-LABELS; servers
 * without that extension return nothing, and then there is no evidence at all. Reads the raw
 * `headerLines` because the downstream header bag drops structured headers (`Delivered-To`).
 */
export function buildImapMailboxOriginEvidence(input: {
  parsed: any;
  gmailLabels: Iterable<string> | null | undefined;
}): MailboxOriginEvidence | undefined {
  if (!input.gmailLabels) return undefined;
  const lines = input.parsed?.headerLines;
  return {
    sentLabel: Array.from(input.gmailLabels).some((label) => String(label).toLowerCase() === GMAIL_SENT_LABEL),
    // Unreadable header lines count as a trace: fail closed.
    inboundDeliveryTrace: !Array.isArray(lines)
      || lines.some((line: any) => INBOUND_DELIVERY_HEADERS.has(String(line?.key ?? '').toLowerCase())),
  };
}

/** Reads evidence back from a stored jsonb value; anything malformed is "no evidence". */
export function readMailboxOriginEvidence(value: unknown): MailboxOriginEvidence | undefined {
  const raw = value as Partial<MailboxOriginEvidence> | null | undefined;
  if (typeof raw?.sentLabel !== 'boolean' || typeof raw.inboundDeliveryTrace !== 'boolean') return undefined;
  return { sentLabel: raw.sentLabel, inboundDeliveryTrace: raw.inboundDeliveryTrace };
}

/**
 * - microsoft: Exchange's intra-org stamp. Exchange strips it from outside mail and enforces
 *   Send As for authenticated senders.
 * - imap: Gmail's Sent label AND no inbound-delivery header. The label alone is not enough:
 *   Gmail may file delivered mail under Sent when its From matches the account.
 * - google: the Gmail API adapter refuses SENT messages, so there is nothing to prove here.
 */
export function isMailboxOriginProven(
  emailData: Pick<EmailMessageDetails, 'provider' | 'headers' | 'mailboxOrigin'>
): boolean {
  // A From recovered from a mailing-list rewrite was not sent by the mailbox itself.
  if (emailData.headers?.['x-resolved-original-sender']) return false;
  if (emailData.provider === 'microsoft') {
    return isMicrosoftIntraOrgSender(emailData.provider, emailData.headers);
  }
  if (emailData.provider === 'imap') {
    return emailData.mailboxOrigin?.sentLabel === true && emailData.mailboxOrigin.inboundDeliveryTrace === false;
  }
  return false;
}
