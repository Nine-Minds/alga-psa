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
}

export function compactTicketReference(value: string): string {
  return canonicalizeSearchIdentifierToken(value);
}

export function parseTicketSearchQuery(rawQuery: string): TicketSearchQuery {
  const text = rawQuery.trim();
  const normalized = text.replace(/\s*-\s*/g, '-');
  const hasLeadingHash = normalized.startsWith('#');
  const ticketHash = /^ticket\s*#\s*/i;
  const namedTicketLabel = /^ticket(?:\s*:|\s+number\b\s*|\s+no\.?\s*)/i;
  const bareNumericLabel = /^ticket\s+([\d\s-]+)$/i;
  const isEmailLabel = ticketHash.test(normalized) || namedTicketLabel.test(normalized);
  const bareNumericMatch = normalized.match(bareNumericLabel);
  const isLiteralTicketYearSerial = Boolean(bareNumericMatch && /^\d{11,}$/.test(compactTicketReference(bareNumericMatch[1])));
  const isBareNumericLabel = Boolean(bareNumericMatch && !isLiteralTicketYearSerial);

  // A bare Ticket word is a label only for numeric fragments. Before alphabetic
  // identifiers, TICKET can be part of the actual stored number.
  let identifierText = normalized;
  if (isEmailLabel) identifierText = normalized.replace(ticketHash, '').replace(namedTicketLabel, '');
  else if (hasLeadingHash) identifierText = cleanSearchIdentifierQuery(normalized);
  else if (isBareNumericLabel) identifierText = normalized.replace(/^ticket\s+/i, '');

  const reference = compactTicketReference(identifierText);
  const literalReference = !hasLeadingHash && !isEmailLabel && !isBareNumericLabel
    ? reference
    : isBareNumericLabel
      ? compactTicketReference(normalized)
      : reference;
  const isHashMarkedNumeric = (hasLeadingHash || ticketHash.test(normalized)) && /^\d[\d\s-]*$/.test(cleanSearchIdentifierQuery(normalized.replace(ticketHash, '')));
  const isCompleteReference = /^(?:alga\d{11,}|(?!alga)[a-z]+\d{7,})$/i.test(reference);
  return {
    text,
    reference,
    literalReference,
    isExplicitLabel: hasLeadingHash || isEmailLabel || isBareNumericLabel,
    isCompleteReference,
    isHashMarkedNumeric,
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

  // Preserve literal TICKET-... handling, including forms with spaces around its hyphen.
  if (query.literalReference !== reference && numbers.includes(query.literalReference)) {
    return new Set([query.literalReference]);
  }
  if (query.isCompleteReference || query.isHashMarkedNumeric) {
    return numbers.includes(reference) ? new Set([reference]) : new Set();
  }
  // Incomplete ALGA and numeric fragments stay incremental, including labeled forms.
  return new Set(numbers.filter((number) => number.includes(reference)));
}
