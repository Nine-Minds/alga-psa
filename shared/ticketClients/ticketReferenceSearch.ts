import { cleanSearchIdentifierQuery } from './searchIdentifier';

// "Ticket #ALGA…" is an email label. Plain "Ticket" is also a label before
// words or a single numeric suffix; multiple numeric groups can be a literal TICKET number.
const LEADING_TICKET_LABEL = /^ticket(?=$|#|\s+(?:[^\s\d-]|\d+\s*$))/i;
const SEPARATORS = /[\s-]+/g;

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
}

export function compactTicketReference(value: string): string {
  return value.replace(SEPARATORS, '').toLowerCase();
}

export function parseTicketSearchQuery(rawQuery: string): TicketSearchQuery {
  const text = rawQuery.trim();
  const cleaned = cleanSearchIdentifierQuery(text);
  const emailReferenceText = text.replace(/^ticket\s*#\s*/i, '');
  const hashIntroducedText = text.replace(/^#\s*/, '');
  const labelText = /^ticket\s*#/i.test(text)
    ? emailReferenceText
    : text.startsWith('#')
      ? hashIntroducedText
      : cleaned.replace(LEADING_TICKET_LABEL, '');
  const reference = compactTicketReference(cleanSearchIdentifierQuery(labelText));
  const literalText = /^ticket\s*#/i.test(text) ? emailReferenceText : cleaned;
  const literalReference = compactTicketReference(cleanSearchIdentifierQuery(literalText));
  const isExplicitLabel = /^(?:ticket\s*)?#/i.test(text);
  return { text, reference, literalReference, isExplicitLabel };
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
  const numeric = /^\d+$/.test(query.reference);
  if ((query.isExplicitLabel || !numeric) && numbers.includes(query.reference)) {
    return new Set([query.reference]);
  }

  if (query.isExplicitLabel) {
    // Portal ALGA references have a four-digit year and seven-digit serial.
    // Keep the documented incremental search through the sixth serial digit.
    const partialAlgaReference = /^alga\d{4,10}$/.test(query.reference);
    return new Set(numbers.filter((number) => {
      if (partialAlgaReference) return number.includes(query.reference);
      if (numeric) return number.endsWith(query.reference);
      return number.startsWith(query.reference) && !/\d/.test(number.charAt(query.reference.length));
    }));
  }

  // Unmarked digit queries are ordinary substring searches, including when one
  // loaded number is an exact match and others contain the same digits.
  return new Set(numbers.filter((number) => references.some((reference) => number.includes(reference))));
}
