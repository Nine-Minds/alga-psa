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
  const hasLeadingHash = normalized.startsWith('#');
  const ticketHash = /^ticket\s*#\s*/i;
  // Keep this label boundary narrow: "Ticket North-..." can be a literal ID.
  const namedTicketLabel = /^ticket(?:\s*:|\s+number\b\.?\s*|\s+no\b\.?\s*)/i;
  const bareNumericLabel = /^ticket\s+([\d\s-]+)$/i;
  const isLiteralTicketNo = /^ticket\s+no(?:\s+|-)(?!\s*#)/i.test(normalized);
  const namedLabelMatch = isLiteralTicketNo ? null : normalized.match(namedTicketLabel);
  const isTicketHash = ticketHash.test(normalized);
  const isHashAfterNamedLabel = Boolean(namedLabelMatch && /^\s*#/.test(normalized.slice(namedLabelMatch[0].length)));
  const isEmailLabel = isTicketHash || Boolean(namedLabelMatch);
  const bareNumericMatch = normalized.match(bareNumericLabel);
  const isLiteralTicketYearSerial = Boolean(bareNumericMatch && /^\d{11,}$/.test(compactTicketReference(bareNumericMatch[1])));
  const isBareNumericLabel = Boolean(bareNumericMatch && !isLiteralTicketYearSerial);

  // A bare Ticket word is a label only for numeric fragments. Before alphabetic
  // identifiers, TICKET can be part of the actual stored number.
  let identifierText = normalized;
  if (isEmailLabel) identifierText = cleanSearchIdentifierQuery(normalized.replace(ticketHash, '').replace(namedTicketLabel, ''));
  else if (hasLeadingHash) identifierText = cleanSearchIdentifierQuery(normalized);
  else if (isBareNumericLabel) identifierText = normalized.replace(/^ticket\s+/i, '');

  const reference = compactTicketReference(identifierText);
  // Preserve the whole unmarked input while also allowing the whitespace form
  // "Ticket ALGA…" to resolve as an email-style label when no literal exists.
  const literalReference = !hasLeadingHash
    ? compactTicketReference(normalized)
    : reference;
  const bareTicketAlpha = !hasLeadingHash && !isEmailLabel && /^ticket\s+(alga[\s-]*\d)/i.exec(normalized);
  const candidateReference = bareTicketAlpha
    ? compactTicketReference(normalized.replace(/^ticket\s+/i, ''))
    : reference;
  const isHashMarked = hasLeadingHash || isTicketHash || isHashAfterNamedLabel;
  const hashPayload = hasLeadingHash
    ? normalized.slice(1)
    : isTicketHash
      ? normalized.replace(ticketHash, '')
      : isHashAfterNamedLabel && namedLabelMatch
        ? normalized.slice(namedLabelMatch[0].length).replace(/^\s*#\s*/, '')
        : '';
  const isHashMarkedNumeric = isHashMarked && /^\d[\d\s-]*$/.test(cleanSearchIdentifierQuery(hashPayload));
  const isCompleteReference = /^(?:alga\d{11,}|(?!alga\d)[a-z]+\d+)$/i.test(candidateReference);
  return {
    text,
    reference: candidateReference,
    literalReference,
    isExplicitLabel: hasLeadingHash || isEmailLabel || isBareNumericLabel,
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
  if (!query.isExplicitLabel && query.literalReference !== reference && numbers.includes(query.literalReference)) {
    return new Set([query.literalReference]);
  }

  const isIncompleteAlgaReference = /^alga\d{1,10}$/i.test(reference);
  if (query.isCompleteReference || (query.isHashMarkedNumeric && !isIncompleteAlgaReference) || (query.isHashMarked && !isIncompleteAlgaReference)) {
    return numbers.includes(reference) ? new Set([reference]) : new Set();
  }
  // Incomplete ALGA and numeric fragments stay incremental, including labeled forms.
  return new Set(numbers.filter((number) => number.includes(reference)));
}
