/**
 * The softphone link: `/msp/call?number=+15551234567`.
 *
 * Any softphone that can open a URL on pickup can hand the technician the
 * quick call screen with the caller already resolved — no provider
 * integration, no edition gate. The link only ever *reads*: opening it
 * resolves and prefills, and nothing is created until the technician saves.
 */

import { STORED_CALL_MAX_AGE_MS } from './incomingCallCard';

export const QUICK_CALL_PATH = '/msp/call';

/** A phone number longer than this is not a phone number; it is an attack or a mistake. */
export const MAX_CALL_NUMBER_LENGTH = 40;

/** A ring time this far ahead of now is clock skew; further is nonsense. */
export const MAX_RING_AT_SKEW_MS = 5 * 60_000;

export type QuickCallDirection = 'inbound' | 'outbound';

export interface ParsedQuickCallNumber {
  /** Cleaned number to resolve and show, or null for anonymous/missing/malformed. */
  number: string | null;
  reason: 'ok' | 'missing' | 'anonymous' | 'malformed' | 'too_long';
}

const ANONYMOUS = new Set(['anonymous', 'unknown', 'private', 'restricted', 'withheld', 'blocked']);

/**
 * Reads the `number` parameter as tolerantly as a softphone demands.
 *
 * A raw `+` in a query string arrives as a space, so `" 15551234567"` is
 * really `+15551234567` — restored when everything after it is digits.
 * Separators a dialler might emit (spaces, dashes, brackets, dots) are kept
 * for the matcher, which normalizes them itself; anything with no digits at
 * all is malformed rather than silently treated as an unknown caller.
 */
export function parseQuickCallNumber(raw: string | null | undefined): ParsedQuickCallNumber {
  if (raw === null || raw === undefined) return { number: null, reason: 'missing' };
  const value = String(raw);
  if (value.length > MAX_CALL_NUMBER_LENGTH) return { number: null, reason: 'too_long' };

  const trimmed = value.trim();
  if (trimmed === '') return { number: null, reason: 'missing' };
  if (ANONYMOUS.has(trimmed.toLowerCase())) return { number: null, reason: 'anonymous' };

  // A '+' that survived encoding, and one that did not.
  const leadingPlus = value.startsWith('+') || (value.startsWith(' ') && /^\d+$/.test(trimmed));
  const digits = trimmed.replace(/\D+/g, '');
  if (digits.length === 0) return { number: null, reason: 'malformed' };
  // Shorter than an extension: nothing can be resolved from it.
  if (digits.length < 3) return { number: null, reason: 'malformed' };

  const cleaned = trimmed
    .replace(/[^\d+\s().-]/g, '')
    .replace(/\s+/g, ' ')
    // Trailing punctuation is never part of a number, and a leading '+' is the
    // only non-digit a number may start with.
    .replace(/[\s().+-]+$/, '')
    .replace(/^[\s.-]+/, '')
    .trim();
  if (!/\d/.test(cleaned)) return { number: null, reason: 'malformed' };
  return {
    number: leadingPlus && !cleaned.startsWith('+') ? `+${cleaned}` : cleaned,
    reason: 'ok',
  };
}

export function parseQuickCallDirection(raw: string | null | undefined): QuickCallDirection {
  return raw === 'outbound' ? 'outbound' : 'inbound';
}

/**
 * When the call this screen is about started ringing.
 *
 * This is the one piece of the call the claim cannot do without. Most phone
 * systems journal a finished call under an id no ring-time event could know
 * (3CX hashes it; a softphone link has no provider at all), so the claim is
 * matched to the call by number *and* ring time — and a ring time of "whenever
 * the technician got round to opening this screen" would turn that window into
 * a deadline. The card therefore passes the call's own ring time, and this
 * reads it back.
 *
 * Bounded on both sides: no further in the past than a stored card can live,
 * and no further ahead than clock skew explains. Anything else is ignored, and
 * the claim falls back to "now" as it always did.
 */
export function parseQuickCallRingAt(
  raw: string | null | undefined,
  now: number = Date.now(),
): string | null {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim();
  if (value === '') return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  if (parsed > now + MAX_RING_AT_SKEW_MS) return null;
  if (parsed < now - STORED_CALL_MAX_AGE_MS) return null;
  return new Date(parsed).toISOString();
}

export interface BuildQuickCallHrefInput {
  number?: string | null;
  callId?: string | null;
  provider?: string | null;
  direction?: QuickCallDirection | null;
  contactId?: string | null;
  clientId?: string | null;
  /** The call's ring time, so the claim it opens is matched to *this* call. */
  ringAt?: string | null;
  /**
   * Set when the technician asked for this screen (the card's "New ticket"),
   * which claims the call at once. A link a phone system opens never carries
   * it: opening a link must create nothing.
   */
  claim?: boolean;
}

export function buildQuickCallHref(input: BuildQuickCallHrefInput = {}): string {
  const params = new URLSearchParams();
  if (input.number) params.set('number', input.number);
  if (input.callId) params.set('callId', input.callId);
  if (input.provider) params.set('provider', input.provider);
  if (input.direction) params.set('direction', input.direction);
  if (input.ringAt) params.set('ringAt', input.ringAt);
  if (input.contactId) params.set('contactId', input.contactId);
  if (input.clientId) params.set('clientId', input.clientId);
  if (input.claim) params.set('claim', '1');
  const query = params.toString();
  return query ? `${QUICK_CALL_PATH}?${query}` : QUICK_CALL_PATH;
}

/**
 * Whether opening the screen claims the call straight away.
 *
 * Only the card's own "New ticket" does: that click is the technician saying
 * they are writing this one. Everything else — including a crafted URL — waits
 * for them to touch the form, so a GET writes nothing.
 */
export function quickCallClaimsOnOpen(raw: string | null | undefined): boolean {
  return raw === '1';
}

/** The template shown in telephony settings, for pasting into a softphone. */
export function quickCallLinkTemplate(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `${base}${QUICK_CALL_PATH}?number={number}`;
}
