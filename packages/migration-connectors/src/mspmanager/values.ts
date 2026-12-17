/**
 * Value normalization for MSP Manager feeds.
 *
 * Ticket and note dates are OData `DateTimeOffset`, so they carry their own
 * offset and convert to UTC unambiguously. Asset purchase/warranty dates are
 * calendar dates in the source UI; N-able documents some date fields as local
 * time, so a date-only AMP column keeps the date part as written rather than
 * shifting it by a zone this connector cannot know.
 */

/** The calendar-date part of a source date value, or undefined. */
export function odataDatePart(raw: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/.exec(raw.trim());
  return match ? match[1] : undefined;
}

const BLOCK_TAGS = /<\/?(?:p|div|br|li|tr|h[1-6]|blockquote|table|pre)\b[^>]*>/gi;
const REMOVED_ELEMENTS = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const ANY_TAG = /<[^>]+>/g;
/**
 * Named entities worth decoding: the five XML ones plus the typographic
 * characters a rich-text editor emits constantly. Anything else is left as
 * written rather than guessed at, and numeric references are decoded directly.
 */
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  bull: '•',
  deg: '°',
  trade: '™',
  copy: '©',
  reg: '®',
};

/** A value that looks like HTML markup rather than plain text. */
export function looksLikeHtml(value: string): boolean {
  return /<(?:[a-z][a-z0-9]*)\b[^>]*>/i.test(value) || /&(?:[a-z]+|#x?[0-9a-f]+);/i.test(value);
}

/**
 * MSP Manager note and response bodies are rich text. AMP comment bodies are
 * text, and the ticket comment renderer does not trust imported markup, so a
 * body that looks like HTML is reduced to its words with block tags becoming
 * line breaks. Script and style content is removed rather than flattened.
 */
export function htmlToPlainText(value: string): string {
  return value
    .replace(REMOVED_ELEMENTS, ' ')
    .replace(BLOCK_TAGS, '\n')
    .replace(ANY_TAG, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
      const key = entity.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(ENTITIES, key)) return ENTITIES[key];
      const numeric = /^#x([0-9a-f]+)$/i.exec(entity) ?? /^#(\d+)$/.exec(entity);
      if (!numeric) return match;
      const code = Number.parseInt(numeric[1], /^#x/i.test(entity) ? 16 : 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The local part of an email address, used as a last-resort author name. */
export function emailLocalPart(value: string): string {
  const trimmed = value.trim();
  const at = trimmed.indexOf('@');
  return at > 0 ? trimmed.slice(0, at) : trimmed;
}

/** The domain of an email address, lowercased; empty when there is none. */
export function emailDomain(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  return at > 0 ? trimmed.slice(at + 1) : '';
}
