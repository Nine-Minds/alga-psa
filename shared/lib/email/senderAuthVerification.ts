import { extractEmailDomain } from './addressUtils';
import { parseAuthenticationResults, stripComments, unfoldHeader } from './authResultsChain';
import type { AuthServBlock, SenderAuthResults } from './authResultsChain';
import {
  GOOGLE_TRUSTED_AUTHSERV_IDS,
  MICROSOFT_TRUSTED_AUTHSERV_IDS,
  MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID,
} from './trustedAuthservIds';
import type { SenderAuthEvidence, UnifiedInboundEmailProvider } from '../../interfaces/inbound-email.interfaces';

// The comment-stripping and domain-alignment helpers live with the chain parser
// (authResultsChain.ts) and are re-exported so existing imports keep working.
export type { SenderAuthResults } from './authResultsChain';
export type { SenderAuthEvidence };
export { stripComments, unfoldHeader, extractDomain, domainAligned, allowsContactSenderAttribution } from './authResultsChain';

/**
 * INGESTION-SIDE ONLY. The authorization layer never calls this: it consumes the
 * provider-stamped `SenderAuthEvidence` instead (see `buildSenderAuthEvidence` /
 * `senderAuthResultsFromEvidence`).
 * Parses the Authentication-Results header added by the receiving MTA. Missing or
 * malformed headers deliberately return null: sender attribution must fail closed.
 * A single header is one authserv block; when callers supply multiple values, the
 * first value is the topmost (our-MTA) result per RFC 8601 handling policy.
 */
export function verifySenderAuthentication(
  authenticationResults: string | string[] | null | undefined,
  fromEmail: string | null | undefined
): SenderAuthResults | null {
  return parseAuthenticationResults(authenticationResults, fromEmail)[0]?.results ?? null;
}

/**
 * Returns the authserv-id of one Authentication-Results block (lower-cased), or null when
 * the block carries none. RFC 8601 puts it first (`authserv-id [version] ;`), but Exchange
 * Online omits it and starts straight at a result (`spf=pass (...) ...`).
 */
export function extractAuthservId(block: string): string | null {
  const head = stripComments(unfoldHeader(block)).split(';')[0]?.trim() ?? '';
  if (!head || head.includes('=')) return null;
  return head.split(/\s+/)[0].toLowerCase();
}

/**
 * Every Authentication-Results value of a mailparser `ParsedMail` in wire order (index 0 =
 * topmost). `headerLines` preserves wire order and duplicates; the `headers` Map is the
 * fallback (duplicates arrive as an array in encounter order).
 */
export function extractAuthenticationResultsInWireOrder(parsed: any): string[] {
  const lines = parsed?.headerLines;
  if (Array.isArray(lines) && lines.length) {
    return lines
      .filter((line: any) => String(line?.key || '').toLowerCase() === 'authentication-results')
      .map((line: any) => String(line?.line ?? '').replace(/^[^:]*:\s*/, ''));
  }
  const value = parsed?.headers?.get?.('authentication-results');
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * Evidence for a parsed MIME message under the provider's trust rules: Google and Microsoft
 * use their fixed authserv-ids; IMAP trusts only what the mailbox configured (empty = nothing).
 */
export function buildSenderAuthEvidenceFromParsedMime(input: {
  provider: UnifiedInboundEmailProvider;
  parsed: any;
  fromEmail: string | null | undefined;
  imapTrustedAuthservIds?: ReadonlyArray<string>;
}): SenderAuthEvidence {
  const base = { provider: input.provider, fromEmail: input.fromEmail,
    authenticationResults: extractAuthenticationResultsInWireOrder(input.parsed) };
  if (input.provider === 'microsoft') {
    return buildSenderAuthEvidence({ ...base, trustedAuthservIds: MICROSOFT_TRUSTED_AUTHSERV_IDS,
      trustOmittedAuthservId: MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID });
  }
  if (input.provider === 'google') {
    return buildSenderAuthEvidence({ ...base, trustedAuthservIds: GOOGLE_TRUSTED_AUTHSERV_IDS });
  }
  return buildSenderAuthEvidence({ ...base, trustedAuthservIds: input.imapTrustedAuthservIds ?? [] });
}

export interface BuildSenderAuthEvidenceInput {
  provider: UnifiedInboundEmailProvider;
  /** Every Authentication-Results value in wire order: index 0 is the topmost block. */
  authenticationResults: ReadonlyArray<string> | null | undefined;
  fromEmail: string | null | undefined;
  /** authserv-ids this ingestion path vouches for (compared exactly, case-insensitively). */
  trustedAuthservIds: ReadonlyArray<string>;
  /** Exchange Online stamps its header without an authserv-id; only Microsoft sets this. */
  trustOmittedAuthservId?: boolean;
}

/**
 * Builds the provider-stamped evidence from the TOPMOST block only. Lower blocks are
 * whatever the sender (or earlier hops) wrote and are never consulted. An untrusted
 * block yields `trusted: false` and no results.
 */
export function buildSenderAuthEvidence(input: BuildSenderAuthEvidenceInput): SenderAuthEvidence {
  const fromDomain = extractEmailDomain(input.fromEmail ?? '')?.toLowerCase() ?? null;
  const topmost = (input.authenticationResults ?? []).find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
  const authservId = topmost ? extractAuthservId(topmost) : null;
  const trustedIds = input.trustedAuthservIds.map((id) => id.trim().toLowerCase()).filter(Boolean);
  const idTrusted = authservId === null
    ? Boolean(input.trustOmittedAuthservId)
    : trustedIds.includes(authservId);
  const results = topmost && idTrusted && fromDomain ? verifySenderAuthentication([topmost], input.fromEmail) : null;
  // The block's own `arc=` verdict is only meaningful when this path vouches for the block
  // that wrote it (trusted-gateway `mta-arc-pass` mode); never stamped from an untrusted block.
  const arc = topmost && idTrusted && fromDomain
    ? parseAuthenticationResults([topmost], input.fromEmail)[0]?.arc ?? null
    : null;
  return {
    provider: input.provider,
    authservId,
    trusted: Boolean(topmost && idTrusted && results),
    fromDomain,
    results: topmost && idTrusted ? results : null,
    arc,
  };
}

/**
 * The only door from ingestion evidence to the authorization layer. Missing, untrusted or
 * stale evidence (evaluated against a different From domain) is "no results": fail closed.
 */
export function senderAuthResultsFromEvidence(
  evidence: SenderAuthEvidence | null | undefined,
  senderEmail: string | null | undefined
): SenderAuthResults | null {
  if (!evidence || evidence.trusted !== true || !evidence.results) return null;
  const senderDomain = extractEmailDomain(senderEmail ?? '')?.toLowerCase() ?? null;
  if (!senderDomain || evidence.fromDomain !== senderDomain) return null;
  return evidence.results;
}

/**
 * The topmost-block view the contact gate (`evaluateContactAttribution`) needs, derived
 * from ingestion evidence only. Returns [] for missing, untrusted or stale evidence so a
 * forged or unvouched header can never be the receiving MTA's block.
 */
export function trustedAuthBlocksFromEvidence(
  evidence: SenderAuthEvidence | null | undefined,
  senderEmail: string | null | undefined
): AuthServBlock[] {
  const senderDomain = extractEmailDomain(senderEmail ?? '')?.toLowerCase() ?? null;
  if (!evidence || !senderDomain || evidence.fromDomain !== senderDomain) return [];
  const results = senderAuthResultsFromEvidence(evidence, senderEmail);
  const arc = evidence.arc ?? null;
  if (!results && !arc) return [];
  return [{ authservId: evidence.authservId, raw: '', results, arc }];
}

/**
 * CONTACT-ONLY accessor for the independent DKIM evidence. Only the contact gate in
 * processInboundEmailInApp may call this; it is deliberately not reachable from
 * `senderAuthResultsFromEvidence`, `allowsInternalSenderAttribution` or the cm2
 * internal-attribution flag. Same staleness rule as above: evidence evaluated against a
 * different From domain is ignored.
 */
export function contactDkimAlignedFromEvidence(
  evidence: SenderAuthEvidence | null | undefined,
  senderEmail: string | null | undefined
): boolean {
  const dkim = evidence?.contactDkim;
  if (!evidence || !dkim || dkim.verified !== true || dkim.aligned !== true) return false;
  const senderDomain = extractEmailDomain(senderEmail ?? '')?.toLowerCase() ?? null;
  return Boolean(senderDomain && evidence.fromDomain === senderDomain);
}

export function allowsInternalSenderAttribution(results: SenderAuthResults | null): boolean {
  return Boolean(results?.aligned.dmarc || (results?.aligned.spf && results?.aligned.dkim));
}

/**
 * Exchange Online stamps `X-MS-Exchange-Organization-AuthAs: Internal` on mail that
 * was authenticated inside the receiving Microsoft 365 organization, and strips every
 * `X-MS-Exchange-Organization-*` header from mail arriving from outside it. Such mail
 * carries no Authentication-Results header (SPF/DKIM are never evaluated for
 * intra-tenant delivery), so it would otherwise fail both the contact gate and the
 * internal-user gate closed — the latter silently quarantining an MSP technician who
 * mails their own helpdesk mailbox about an existing ticket.
 * Only trust this for Microsoft providers: other MTAs do not strip the header.
 */
export function isMicrosoftIntraOrgSender(
  provider: string | null | undefined,
  headers: Record<string, string> | null | undefined
): boolean {
  if (provider !== 'microsoft' || !headers) return false;
  const authAs = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === 'x-ms-exchange-organization-authas'
  )?.[1];
  return typeof authAs === 'string' && authAs.trim().toLowerCase() === 'internal';
}
