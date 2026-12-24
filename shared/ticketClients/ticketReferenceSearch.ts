import { canonicalizeSearchIdentifierToken, cleanSearchIdentifierQuery } from './searchIdentifier';

// "Ticket" begins a label even when the reference is a segmented numeric suffix.
const LEADING_TICKET_LABEL = /^ticket(?=$|#|\s+)/i;

export interface TicketSearchQuery {
  /** The query trimmed of surrounding whitespace; use for title/status/priority matching. */
  text: string;
  /**
   * The query as an email-labeled ticket reference: leading "Ticket"/"#" removed, separators
   * removed, and lowercased. Empty when nothing is left to compare.
   */
  reference: string;
  /** The literal number form; Ticket is retained unless followed by the email marker #. */
  literalReference: string;
  /** True when the trimmed input starts with the email label marker, including a leading #. */
  isExplicitLabel: boolean;
  /** A syntactically complete identifier must resolve by equality, even when absent from rows. */
  isCompleteReference: boolean;
}

export function compactTicketReference(value: string): string {
  return canonicalizeSearchIdentifierToken(value);
}

export function parseTicketSearchQuery(rawQuery: string): TicketSearchQuery {
  const text = rawQuery.trim();
  const cleaned = cleanSearchIdentifierQuery(text);
  const compactCleaned = compactTicketReference(cleaned);
  const isLiteralTicketIdentifier = /^ticket\d{4}\d{7,}$/i.test(compactCleaned);
  const emailReferenceText = text.replace(/^ticket\s*#\s*/i, '');
  const hashIntroducedText = text.replace(/^#\s*/, '');
  const labelText = /^ticket\s*#/i.test(text)
    ? emailReferenceText
    : text.startsWith('#')
      ? hashIntroducedText
      : isLiteralTicketIdentifier ? cleaned : cleaned.replace(LEADING_TICKET_LABEL, '');
  const reference = compactTicketReference(cleanSearchIdentifierQuery(labelText));
  const literalText = /^ticket\s*#/i.test(text) ? emailReferenceText : cleaned;
  const literalReference = compactTicketReference(cleanSearchIdentifierQuery(literalText));
  const isExplicitLabel = /^(?:ticket\s*)?#/i.test(text);
  // Ticket number templates use an alphabetic prefix, an optional four-digit year
  // segment, and a serial. Classify after removing spaces and hyphens so pasted
  // separator placement cannot change whether the reference is complete.
  // Explicit year/month/serial templates, and slash-separated year/serial
  // templates, have complete segment shapes even when their serial is six digits.
  const completeShape = canonicalizeSearchIdentifierToken(cleanSearchIdentifierQuery(labelText));
  // ALGA's four year digits plus a six digit partial serial must stay eligible
  // for the explicit-label incremental fallback after separators are removed.
  const hasLongSerial = /^[a-z]+(?:\d{4}\d{7,}|\d{7,})$/i.test(completeShape) &&
    !/^alga\d{4,10}$/i.test(completeShape);
  const hasCompleteYearSegments = /^[a-z]+\d{4}(?:\d{2}\d{6,}|\d{6,})$/i.test(completeShape) &&
    !/^alga\d{10}$/i.test(completeShape);
  const isCompleteReference = hasLongSerial || hasCompleteYearSegments;
  return { text, reference, literalReference, isExplicitLabel, isCompleteReference };
}

/** Number match using the same loaded-row resolution and ambiguity rules as the portal predicate. */
export function ticketNumberMatchesQuery(
  ticketNumber: string | null | undefined,
  query: TicketSearchQuery
): boolean {
  if (!ticketNumber) return false;
  return resolveTicketNumberMatches([ticketNumber], query).has(compactTicketReference(ticketNumber));
}

/**
 * Resolve number matches against the loaded rows. Exact literal identifiers win when a leading
 * TICKET could also be read as an email label. All comparisons use the compact number.
 */
export function resolveTicketNumberMatches(
  ticketNumbers: readonly (string | null | undefined)[],
  query: TicketSearchQuery
): ReadonlySet<string> {
  const references = [query.literalReference, query.reference].filter(Boolean);
  if (!references.length) return new Set();

  const numbers = ticketNumbers.map((number) => compactTicketReference(number ?? ''));
  // When "Ticket" is unmarked, it may be either an email label or part of the
  // identifier. Keep the literal identifier preference for that ambiguity.
  if (!query.isExplicitLabel && query.literalReference !== query.reference && numbers.includes(query.literalReference)) {
    return new Set([query.literalReference]);
  }
  if (query.isCompleteReference) {
    const identity = !query.isExplicitLabel && query.literalReference !== query.reference &&
      numbers.includes(query.literalReference) ? query.literalReference : query.reference;
    return numbers.includes(identity) ? new Set([identity]) : new Set();
  }
  const numeric = /^\d+$/.test(query.reference);
  if ((query.isExplicitLabel || !numeric) && numbers.includes(query.reference)) {
    return new Set([query.reference]);
  }

  if (query.isExplicitLabel) {
    // Portal ALGA references have a four-digit year and seven-digit serial.
    // Keep the documented incremental search through the sixth serial digit.
    const partialAlgaReference = /^alga\d{4,10}$/.test(query.reference);
    if (partialAlgaReference) {
      return new Set(numbers.filter((number) => number.includes(query.reference)));
    }
    if (/^\d+$/.test(query.reference)) {
      return new Set(numbers.filter((number) => number.endsWith(query.reference)));
    }
    return new Set();
  }

  // Unmarked digit queries are ordinary substring searches, including when one
  // loaded number is an exact match and others contain the same digits.
  return new Set(numbers.filter((number) => references.some((reference) => number.includes(reference))));
}
