import { canonicalizeSearchIdentifierToken, cleanSearchIdentifierQuery } from './searchIdentifier';

export interface TicketSearchQuery {
  /** Original query trimmed for title/status/priority substring matching. */
  text: string;
  /** Canonical ticket reference (lowercase, separators stripped) derived from the parsed query. */
  reference: string;
  /**
   * Secondary canonical reference with a bare alphabetic `Ticket ` prefix stripped.
   * Used by `resolveTicketNumberMatches` when `reference` has no exact match (and on substring
   * fallback if `reference` has no matches).
   */
  fallbackReference: string | null;
  /**
   * Whether the query carried an explicit `#` marker (`#...`, `Ticket #...`, `Ticket No. #...`).
   * Hash-marked queries use exact-first-with-fallback matching even for numeric-only fragments.
   */
  isHashMarked: boolean;
  /**
   * Whether `reference` contains both letters and digits.
   * Complete references use exact-first-with-fallback matching; unmarked or bare-numeric digit
   * fragments use normalized substring matching so shorter numbers do not hide containing ones.
   */
  isCompleteReference: boolean;
}

const TICKET_HASH_RE = /^ticket\s*#\s*/i;
const NAMED_PUNCTUATED_LABEL_RE = /^ticket(?:\s+no\.?|\s+number\.?)?\s*(#|:)\s*/i;
const BARE_TICKET_RE = /^ticket\s+(.+)$/i;
const BARE_NUMERIC_RE = /^\d[\d\s-]*$/;
const YEAR_AND_SERIAL_RE = /^(?:19|20)\d{2}\d{7,}$/;
const UNPUNCTUATED_NO_OR_NUMBER_RE = /^(?:no\.?|number\.?)(?:\s|$)/i;

export function compactTicketReference(value: string): string {
  return canonicalizeSearchIdentifierToken(value);
}

export function parseTicketSearchQuery(rawQuery: string): TicketSearchQuery {
  const text = rawQuery.trim();
  // Collapse whitespace around hyphens before branch classification so hyphenated forms like
  // `TICKET-ALGA-...`, `TICKET -ALGA-...`, and `TICKET- ALGA-...` never enter bare `Ticket <ref>`.
  const normalized = text.replace(/\s*-\s*/g, '-');

  let payload = normalized;
  let fallbackReference: string | null = null;
  let isHashMarked = false;

  // Exclusive leading-label branches: consume at most one label.
  if (TICKET_HASH_RE.test(normalized)) {
    payload = normalized.replace(TICKET_HASH_RE, '');
    isHashMarked = true;
  } else if (normalized.startsWith('#')) {
    payload = normalized.slice(1);
    isHashMarked = true;
  } else if (NAMED_PUNCTUATED_LABEL_RE.test(normalized)) {
    const delimiter = normalized.match(NAMED_PUNCTUATED_LABEL_RE)?.[1];
    payload = normalized.replace(NAMED_PUNCTUATED_LABEL_RE, '');
    isHashMarked = delimiter === '#';
  } else if (BARE_TICKET_RE.test(normalized)) {
    const barePayload = normalized.replace(/^ticket\s+/i, '');
    // A full year and serial after `TICKET` can spell a literal TICKET identifier.
    const isYearAndSerial = YEAR_AND_SERIAL_RE.test(compactTicketReference(barePayload));
    if (BARE_NUMERIC_RE.test(barePayload) && !isYearAndSerial) {
      payload = barePayload;
    } else if (
      /^[a-z]/i.test(barePayload) &&
      /\d/.test(barePayload) &&
      !UNPUNCTUATED_NO_OR_NUMBER_RE.test(barePayload)
    ) {
      fallbackReference = compactTicketReference(cleanSearchIdentifierQuery(barePayload)) || null;
    }
  }

  const reference = compactTicketReference(cleanSearchIdentifierQuery(payload));
  const isCompleteReference = /[a-z]/i.test(reference) && /\d/.test(reference);

  return {
    text,
    reference,
    fallbackReference,
    isHashMarked,
    isCompleteReference,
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
  const { reference, fallbackReference, isHashMarked, isCompleteReference } = query;
  if (!reference) return new Set();

  const numbers = ticketNumbers
    .map((number) => compactTicketReference(number ?? ''))
    .filter(Boolean);

  const preferExact = isHashMarked || isCompleteReference;
  if (!preferExact) {
    return new Set(numbers.filter((number) => number.includes(reference)));
  }

  if (numbers.includes(reference)) return new Set([reference]);
  if (fallbackReference && numbers.includes(fallbackReference)) {
    return new Set([fallbackReference]);
  }

  const primaryMatches = numbers.filter((number) => number.includes(reference));
  if (primaryMatches.length > 0 || !fallbackReference) {
    return new Set(primaryMatches);
  }
  return new Set(numbers.filter((number) => number.includes(fallbackReference)));
}
