import { canonicalizeSearchIdentifierToken, cleanSearchIdentifierQuery } from './searchIdentifier';

export interface TicketSearchQuery {
  /** Original query trimmed for title/status/priority substring matching. */
  text: string;
  /** Identifier after an email label and leading hash are removed. */
  reference: string;
  /** Possible literal TICKET-prefixed identifier when the label is ambiguous. */
  literalReference: string;
  /** Whether the user explicitly marked a reference with # or an email label. */
  isExplicitLabel: boolean;
  /** Complete structured references require equality. */
  isCompleteReference: boolean;
  /** A hash-marked numeric fragment also requires equality. */
  isHashMarkedNumeric: boolean;
  /** A hash explicitly marks even a short alphabetic reference as exact. */
  isHashMarked: boolean;
}

export function compactTicketReference(value: string): string {
  return canonicalizeSearchIdentifierToken(value);
}

export function parseTicketSearchQuery(rawQuery: string): TicketSearchQuery {
  const text = rawQuery.trim();
  const normalized = text.replace(/\s*-\s*/g, '-');
  const ticketHash = /^ticket\s*#\s*/i;
  const namedLabel = /^ticket(?:\s*:|\s+number\b\.?\s*|\s+no\b\.?\s*)/i;
  const bareTicket = /^ticket\s+(.+)$/i;
  let payload = normalized;
  let label: 'hash' | 'ticket-hash' | 'named' | 'bare-numeric' | 'literal-ticket-number' | 'none' = 'none';

  // The branches are exclusive: consume no more than one leading label.
  if (ticketHash.test(normalized)) {
    label = 'ticket-hash';
    payload = normalized.replace(ticketHash, '');
  } else if (normalized.startsWith('#')) {
    label = 'hash';
    payload = normalized.slice(1);
  } else if (namedLabel.test(normalized)) {
    const namedPayload = normalized.replace(namedLabel, '');
    // A hyphen joining No/Number to the payload is part of a literal ticket
    // number (TICKET-NO-ABC123). Whitespace marks a human label instead.
    const namedHyphenPayload = /^ticket\s+(?:no|number)\s*-\s*/i.test(normalized);
    if (namedHyphenPayload && !/^\s*#/i.test(namedPayload)) {
      payload = normalized;
      label = 'literal-ticket-number';
    } else {
      label = 'named';
      payload = namedPayload;
    }
  } else if (bareTicket.test(normalized)) {
    const barePayload = normalized.replace(/^ticket\s+/i, '');
    // A full year and serial after TICKET can spell a literal TICKET identifier.
    const isYearAndSerial = /^(?:19|20)\d{2}\d{7,}$/.test(compactTicketReference(barePayload));
    if (/^\d[\d\s-]*$/.test(barePayload) && !isYearAndSerial) {
      label = 'bare-numeric';
      payload = barePayload;
    }
  }

  payload = cleanSearchIdentifierQuery(payload);
  const reference = compactTicketReference(payload);
  const isBareWhitespaceIdentifier = label === 'none' && /^ticket\s+.+$/i.test(normalized) && /[a-z]/i.test(normalized.replace(/^ticket\s+/i, ''));
  const isUnhashedNamedLabel = label === 'named' && /^ticket\s+(?:no|number)\s+\S/i.test(normalized) && !/^\s*#/.test(normalized.replace(namedLabel, ''));
  const literalReference = isBareWhitespaceIdentifier || isUnhashedNamedLabel ? compactTicketReference(normalized) : reference;
  const candidateReference = isBareWhitespaceIdentifier
    ? compactTicketReference(normalized.replace(/^ticket\s+/i, ''))
    : reference;
  const isHashMarked = label === 'hash' || label === 'ticket-hash' || (label === 'named' && /^\s*#/.test(normalized.replace(namedLabel, '')));
  const isHashMarkedNumeric = isHashMarked && /^\d+$/.test(reference);
  const isCompleteReference = /[a-z]/i.test(candidateReference) && /\d/.test(candidateReference);
  return {
    text,
    reference: candidateReference,
    literalReference,
    isExplicitLabel: label !== 'none',
    isCompleteReference,
    isHashMarkedNumeric,
    isHashMarked,
  };
}

export function ticketNumberMatchesQuery(
  ticketNumber: string | null | undefined,
  query: TicketSearchQuery
): boolean {
  if (!ticketNumber) return false;
  return resolveTicketNumberMatches([ticketNumber], query).has(compactTicketReference(ticketNumber));
}

export function resolveTicketNumberMatches(
  ticketNumbers: readonly (string | null | undefined)[],
  query: TicketSearchQuery
): ReadonlySet<string> {
  const reference = query.reference;
  if (!reference) return new Set();
  const numbers = ticketNumbers.map((number) => compactTicketReference(number ?? ''));

  // Ambiguous whitespace-delimited "Ticket ALGA…" prefers an exact literal
  // TICKET-prefixed row. If absent, use the valid ALGA label interpretation.
  if (query.literalReference !== reference && numbers.includes(query.literalReference)) {
    return new Set([query.literalReference]);
  }

  const isIncompleteAlgaReference = /^alga\d{1,10}$/i.test(reference);
  if (query.isCompleteReference && !isIncompleteAlgaReference || query.isHashMarkedNumeric || (query.isHashMarked && !isIncompleteAlgaReference)) {
    return numbers.includes(reference) ? new Set([reference]) : new Set();
  }
  // Incomplete ALGA and numeric fragments stay incremental, including labeled forms.
  return new Set(numbers.filter((number) => number.includes(reference)));
}
