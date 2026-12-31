import { dkimVerify, type DKIMVerifyOptions } from 'mailauth';
import { extractEmailDomain } from './addressUtils';

import { allowsContactSenderAttribution } from './authResultsChain';
import type { ContactDkimEvidence, EmailMessageDetails } from '../../interfaces/inbound-email.interfaces';

/** Upper bound for the whole verification, DNS lookups included. */
export const CONTACT_DKIM_TIMEOUT_MS = 5_000;

export const NO_CONTACT_DKIM: ContactDkimEvidence = { verified: false, signingDomain: null, aligned: false };

function domainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return (at >= 0 ? address.slice(at + 1) : '').trim().toLowerCase();
}

function isSameOrSubdomain(candidate: string, fromDomain: string): boolean {
  return candidate === fromDomain || candidate.endsWith(`.${fromDomain}`);
}

export interface VerifyContactDkimInput {
  /** The exact bytes fetched from the mailbox. Header text parsed by anyone else is never an input. */
  rawMime: Buffer;
  fromEmail: string | null | undefined;
  /** Injectable DNS resolver (tests, or a hardened production resolver). */
  resolver?: DKIMVerifyOptions['resolver'];
  timeoutMs?: number;
}

/**
 * Independent DKIM verification over the original MIME, for providers whose
 * Authentication-Results we cannot vouch for (IMAP with no trusted authserv-id).
 *
 * Fail closed and never throw: a DNS timeout/error, malformed MIME, a missing From, or any
 * verifier exception yields "not verified" and the message is still processed.
 *
 * `verified` = at least one signature passed under strict mode with rsa-sha1 rejected and
 * covered the whole body (an `l=` prefix signature lets an attacker append content).
 * `aligned`  = that signature's d= is the From domain or a subdomain of it AND the From
 * header the signature protected is that same address (so a signature over a different
 * author, or over a list-rewritten From, never aligns).
 */
export async function verifyContactDkim(input: VerifyContactDkimInput): Promise<ContactDkimEvidence> {
  const fromEmail = String(input.fromEmail ?? '').trim().toLowerCase();
  const fromDomain = extractEmailDomain(fromEmail)?.toLowerCase() ?? null;
  if (!fromDomain || !input.rawMime?.length) return NO_CONTACT_DKIM;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      dkimVerify(input.rawMime, { strict: true, rejectRsaSha1: true, resolver: input.resolver }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('contact_dkim_timeout')), input.timeoutMs ?? CONTACT_DKIM_TIMEOUT_MS);
      }),
    ]);

    const passing = result.results.filter((entry) =>
      entry.status.result === 'pass'
      && Boolean(entry.signingDomain)
      && (entry.status.underSized === undefined || entry.status.underSized === 0));
    if (passing.length === 0) return NO_CONTACT_DKIM;

    const signedFromIsSender = result.headerFrom.length > 0
      && result.headerFrom.every((address) => domainOf(address) === fromDomain);
    const alignedSignature = signedFromIsSender
      ? passing.find((entry) => isSameOrSubdomain(String(entry.signingDomain).toLowerCase(), fromDomain))
      : undefined;
    const chosen = alignedSignature ?? passing[0];
    return {
      verified: true,
      signingDomain: String(chosen.signingDomain).toLowerCase(),
      aligned: Boolean(alignedSignature),
    };
  } catch {
    return NO_CONTACT_DKIM;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Adds contact-only DKIM evidence to a message whose provider-stamped results do not already
 * credit the contact (so a mailbox with trusted authserv-ids pays no DNS cost). Shared by the
 * V1 IMAP mapper and the durable (V2) core processor so both paths behave identically.
 */
export async function withContactDkimEvidence(
  details: EmailMessageDetails,
  rawMime: Buffer,
  options: { resolver?: DKIMVerifyOptions['resolver']; timeoutMs?: number } = {}
): Promise<EmailMessageDetails> {
  const evidence = details.senderAuth;
  if (!evidence || allowsContactSenderAttribution(evidence.results)) return details;
  const contactDkim = await verifyContactDkim({
    rawMime,
    fromEmail: details.from?.email,
    resolver: options.resolver,
    timeoutMs: options.timeoutMs,
  });
  return { ...details, senderAuth: { ...evidence, contactDkim } };
}
