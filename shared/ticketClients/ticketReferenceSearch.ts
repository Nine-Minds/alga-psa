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
  const isExplicitLabel = /^(?:ticket\s*#|#|ticket\s+)/i.test(text);
  // ALGA includes a four-digit year before its seven-digit serial.
  const isCompleteReference = /^alga\d/i.test(reference)
    ? /^alga\d{11,}$/i.test(reference)
    : /^[a-z]+\d{7,}$/i.test(reference);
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
  if (query.literalReference !== query.reference && numbers.includes(query.literalReference)) {
    return new Set([query.literalReference]);
  }
  if (query.isCompleteReference || query.isExplicitLabel) {
    return numbers.includes(query.reference) ? new Set([query.reference]) : new Set();
  }
  // Only unmarked incomplete queries use substring search, even when an exact row exists.
  return new Set(numbers.filter((number) => references.some((reference) => number.includes(reference))));
}
