import { extractEmailDomain } from './addressUtils';

import type {
  SenderAuthEvidence,
  SenderAuthResults,
  UnifiedInboundEmailProvider,
} from '../../interfaces/inbound-email.interfaces';

export type { SenderAuthEvidence, SenderAuthResults };

const RESULT = /\b(spf|dkim|dmarc)\s*=\s*(pass|fail|neutral|none|temperror|permerror)\b([^;]*)/gi;

/**
 * Unfolds RFC 5322 continuation lines (a CRLF followed by whitespace continues
 * the previous header line) so a folded Authentication-Results header is parsed
 * as a single authserv block.
 */
function unfoldHeader(value: string): string {
  return value.replace(/\r?\n[ \t]+/g, ' ');
}

/**
 * Strips RFC 8601 parenthesized comments from a header block. Comment text must
 * not feed mechanism/property matching (e.g. the `spf=pass dmarc=pass` tokens
 * Google nests inside `arc=pass (...)` or its free-text SPF comment).
 * Repeatedly removes innermost `(…)` spans until none remain, which handles
 * balanced nesting without a full recursive parser.
 */
function stripComments(value: string): string {
  let current = value;
  let previous: string;
  do {
    previous = current;
    current = current.replace(/\([^()]*\)/g, ' ');
  } while (current !== previous);
  return current;
}

/**
 * Reduces a domain-bearing property value to its bare domain: a value may be a
 * plain domain (`example.com`), an address (`munjal@example.com`), or Google's
 * DKIM signer `header.i` shape (`@example.com` / `user@example.com`). In every
 * case only the text after the last `@` matters for alignment.
 */
function extractDomain(value: string | undefined): string {
  if (!value) return '';
  const atIndex = value.lastIndexOf('@');
  const withoutLocalPart = atIndex >= 0 ? value.slice(atIndex + 1) : value;
  return withoutLocalPart.trim().replace(/[>;,)]+$/, '').toLowerCase();
}

function domainAligned(candidate: string | undefined, fromDomain: string | null): boolean {
  if (!candidate || !fromDomain) return false;
  const domain = extractDomain(candidate);
  return domain === fromDomain || domain.endsWith(`.${fromDomain}`);
}

/**
 * INGESTION-SIDE ONLY. Parses one Authentication-Results block. The authorization layer
 * never calls this: it consumes the provider-stamped `SenderAuthEvidence` instead
 * (see `buildSenderAuthEvidence` / `senderAuthResultsFromEvidence`).
 * Parses the Authentication-Results header added by the receiving MTA. Missing or
 * malformed headers deliberately return null: sender attribution must fail closed.
 * A single header is one authserv block; when callers supply multiple values, the
 * first value is the topmost (our-MTA) result per RFC 8601 handling policy.
 */
export function verifySenderAuthentication(
  authenticationResults: string | string[] | null | undefined,
  fromEmail: string | null | undefined
): SenderAuthResults | null {
  // Multiple values are multiple authserv blocks; a single string may still fold
  // across physical lines, so unfold continuation lines first, then split on
  // remaining newlines and keep only the topmost block (RFC 8601 handling).
  const rawBlocks = Array.isArray(authenticationResults)
    ? authenticationResults
    : typeof authenticationResults === 'string' && authenticationResults.trim()
      ? unfoldHeader(authenticationResults).split(/\r?\n/)
      : [];
  const blocks = rawBlocks
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(unfoldHeader);
  const block = blocks[0];
  const fromDomain = extractEmailDomain(fromEmail ?? '')?.toLowerCase() ?? null;
  if (!block || !fromDomain) return null;

  // Drop parenthesized comments before mechanism matching so comment text
  // (e.g. the `spf=pass dmarc=pass` tokens inside Google's `arc=pass (...)` or
  // its free-text SPF comment) cannot fabricate results.
  const commentFree = stripComments(block);

  const results: SenderAuthResults = {
    spf: null, dkim: null, dmarc: null,
    aligned: { spf: false, dkim: false, dmarc: false },
  };
  let match: RegExpExecArray | null;
  let found = false;
  while ((match = RESULT.exec(commentFree))) {
    found = true;
    const mechanism = match[1].toLowerCase() as 'spf' | 'dkim' | 'dmarc';
    const verdict = match[2].toLowerCase() as NonNullable<SenderAuthResults[typeof mechanism]>;
    const properties = match[3] ?? '';
    results[mechanism] = verdict;
    const domain = mechanism === 'spf'
      ? properties.match(/\bsmtp\.mailfrom\s*=\s*([^\s;]+)/i)?.[1]
      : mechanism === 'dkim'
        ? properties.match(/\bheader\.d\s*=\s*([^\s;]+)/i)?.[1]
          ?? properties.match(/\bheader\.i\s*=\s*([^\s;]+)/i)?.[1]
        : properties.match(/\bheader\.from\s*=\s*([^\s;]+)/i)?.[1];
    results.aligned[mechanism] = verdict === 'pass' && domainAligned(domain, fromDomain);
  }
  return found ? results : null;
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
  return {
    provider: input.provider,
    authservId,
    trusted: Boolean(topmost && idTrusted && results),
    fromDomain,
    results: topmost && idTrusted ? results : null,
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

export function allowsContactSenderAttribution(results: SenderAuthResults | null): boolean {
  return Boolean(results?.aligned.spf || results?.aligned.dkim);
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
