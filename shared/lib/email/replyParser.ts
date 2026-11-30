import { classifyForwardedHeaderField, parseForwardedHeaderBlock } from './forwardedMessage';

export type ReplyParseConfidence = 'high' | 'medium' | 'low';
export type ReplyParsingStrategy =
  | 'custom-boundary'
  | 'provider-header'
  | 'quoted-block'
  | 'signature-trim'
  | 'fallback';

export interface ReplyTokenMetadata {
  conversationToken?: string;
  ticketId?: string;
  commentId?: string;
  threadId?: string;
  projectId?: string;
}

export interface ReplyParserInput {
  text: string;
  html?: string;
}

export interface ReplyParserConfig {
  /** Text markers that should be treated as the explicit reply delimiter. */
  replyDelimiters: string[];
  /** Attribute name injected into outbound HTML to mark the reply boundary. */
  htmlBoundaryAttribute: string;
  /** Prefix used for outbound hidden token attributes. */
  htmlTokenAttributePrefix: string;
  /** Pattern used to extract hidden reply tokens from plain text emails. */
  textTokenPattern: RegExp;
  /** Additional plain text markers for reply boundaries (localized variants). */
  localizedReplyPhrases: RegExp[];
  /** Providers emit headers like `On … wrote:` signalling quoted content. */
  providerReplyHeaders: RegExp[];
  /** Forwarded message markers that indicate legacy content. */
  forwardedReplyHeaders: RegExp[];
  /** Signature markers that typically separate the reply from signatures. */
  signatureMarkers: RegExp[];
  /** Maximum number of lines (from the bottom) to scan for signatures. */
  maxSignatureScanLines: number;
}

export interface ReplyParseResult {
  sanitizedText: string;
  sanitizedHtml?: string;
  confidence: ReplyParseConfidence;
  strategy: ReplyParsingStrategy;
  appliedHeuristics: string[];
  tokens: ReplyTokenMetadata | null;
  warnings: string[];
}

const DEFAULT_CONFIG: ReplyParserConfig = {
  replyDelimiters: [
    '--- Please reply above this line ---',
    'Please reply above this line',
    'Reply above this line',
    'Répondez au-dessus de cette ligne',
  ],
  htmlBoundaryAttribute: 'data-alga-reply-boundary',
  htmlTokenAttributePrefix: 'data-alga-',
  textTokenPattern: /\[ALGA-REPLY-TOKEN (?<token>[A-Z0-9:+\-_/]+)(?: ticketId=(?<ticket>[A-Za-z0-9\-]+))?(?: projectId=(?<project>[A-Za-z0-9\-]+))?(?: commentId=(?<comment>[A-Za-z0-9\-]+))?(?: threadId=(?<thread>[A-Za-z0-9\-]+))?\]/i,
  localizedReplyPhrases: [
    /répondez au-dessus de cette ligne/i,
    /responda acima desta linha/i,
    /antworten sie oberhalb dieser zeile/i,
  ],
  providerReplyHeaders: [
    /^on .+wrote:$/i,
    /^on .+ schrieb:.*/i,
    /^el .+ escribió:.*/i,
    /^le .+ a écrit :/i,
    /^am .+ schrieb .+/i,
    /^from:\s?.+/i,
    /^de:\s?.+/i,
    /^sent:\s?.+/i,
    /^envoyé :\s?.+/i,
    /^to:\s?.+/i,
    /^cc:\s?.+/i,
    /^subject:\s?.+/i,
    /^répondre à :\s?.+/i,
  ],
  forwardedReplyHeaders: [
    /^begin forwarded message/i,
    /^forwarded message/i,
    /^-----original message-----$/i,
  ],
  signatureMarkers: [
    /^--\s*$/, // Standard signature delimiter
    /^__+$/, // Outlook variant
    /^thanks[,]?$/i,
    /^thank you[,]?$/i,
    /^best[,]?$/i,
    /^best regards[,]?$/i,
    /^regards[,]?$/i,
    /^sent from my iphone/i,
    /^sent from my ipad/i,
    /^sent from my android/i,
    /^sent from outlook/i,
    /^sent from windows mail/i,
  ],
  maxSignatureScanLines: 12,
};

interface TrimResult {
  text: string;
  matched?: string;
  heuristic?: string;
}

interface ProviderTrimResult extends TrimResult {
  /**
   * Quote lines kept only because unattributed text follows them — the weakest retention
   * signal there is. The safety net discounts them: see `runTextTrims`.
   */
  weakQuoteLines?: string[];
}

interface SignatureTrimResult extends TrimResult {
  /** The line the signature started on, so the HTML side can locate the same sign-off. */
  signatureLine?: string;
}

interface HtmlTrimResult extends TrimResult {
  /** Keep the HTML whole: the marker it carries may have the author's own words below it. */
  preserveUntrimmedHtml?: boolean;
  /** Keep the text whole too: its own suffix shows the author writing below the quote. */
  preserveUntrimmedText?: boolean;
}

/** Quoted lines a wrapped attribution must introduce: a whole quoted message, not one sentence. */
const MIN_WRAPPED_HEADER_QUOTED_LINES = 2;
/** Months a provider attribution spells out, in the languages the `On …` form covers. */
const ATTRIBUTION_MONTHS = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
/** A provider attribution names the moment it quotes: a clock time or a calendar date. */
const attributionDateTimeRegex = new RegExp(
  `\\b\\d{1,2}:\\d{2}\\b|\\b\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}\\b`
  + `|\\b${ATTRIBUTION_MONTHS},?\\s+\\d{1,2}\\b|\\b\\d{1,2}\\s+${ATTRIBUTION_MONTHS}`,
  'i',
);
/** A provider attribution's sender address sits directly before `wrote:`. */
const providerAttributionTailRegex = /[^\s<>@]+@[^\s<>@]+\.[A-Za-z]{2,}>?\s*wrote:$/i;
/** Localized providers place the sender before the verb, or after German `schrieb`. */
const localizedProviderAttributionRegex = /(?:[^\s<>@]+@[^\s<>@]+\.[A-Za-z]{2,}>?\s*(?:a écrit|escribió|schrieb)\s*:|schrieb\s+[^:<>]*<?[^\s<>@]+@[^\s<>@]+\.[A-Za-z]{2,}>?\s*:)$/i;

/**
 * Footers a client or a gateway appends below the quote it just created: a generic "sent from
 * my …" sign-off (only a handful of devices are spelled out in `signatureMarkers`), the Outlook
 * promo, or a confidentiality disclaimer. Such a line is furniture, not the author still
 * writing, so it must not turn trailing history into an inline quotation (alga-2026-0003353).
 *
 * Every locale the parser already reads attributions in (de/fr/es/pt/it) is covered: the stock
 * iOS/Android/Outlook sign-offs are what most replies carry, and recognizing them in English
 * alone left non-English clients leaking the quoted notification into the comment. Each pattern
 * needs both the opener and the device, product or confidentiality word, so an authored sentence
 * that merely starts with "Von" or "Enviado" is not mistaken for furniture.
 */
const FOOTER_LINE_PATTERNS: RegExp[] = [
  /^sent (?:from|via|using) (?:my |an? |the )?[\p{L}\p{N} .'’+-]{1,40}$/iu,
  // "Envoyé de mon iPhone", "Enviado desde mi iPhone", "Enviado do meu iPhone", "Inviato dal mio iPhone"
  /^(?:envoy[ée]e?|enviad[oa]|inviat[oa])\s+(?:de|depuis|desde|do|da|dal|dalla|à partir de)\b[\p{L}\p{N} .'’+-]{0,40}$/iu,
  // "Von meinem iPhone gesendet", "Gesendet von meinem Samsung Galaxy-Smartphone", "Gesendet von Mail für Windows"
  /^(?:von|gesendet)\b[\p{L}\p{N} .'’+-]{0,40}\b(?:iphone|ipad|android|samsung|galaxy|smartphone|handy|blackberry|outlook|mail f[üu]r windows)\b/iu,
  // The Outlook promo, in each locale it ships in ("Get/Obtenir/Obtener/Obtenha/Holen Sie sich …").
  /^(?:get|obtenir|obtener|obtenha|obter|baixe|baixar|descargar?|descargue|t[ée]l[ée]charge[rz]|scarica|holen)\b[^\n]{0,40}\boutlook\b/iu,
  /^outlook f[üu]r (?:android|ios)\b/iu,
  /^(?:confidentiality|privacy) (?:notice|statement|disclaimer)\b/i,
  /^disclaimer\b/i,
  /^(?:this|the) (?:e-?mail|message|communication|transmission)\b.*\b(?:confidential|privileged|intended (?:solely |only )?(?:for|recipient))/i,
  // Localized confidentiality disclaimers a gateway appends below the quote.
  /^(?:ce|cet|cette)\s+(?:e-?mail|message|courriel|communication|transmission)\b.*\bconfidentiel/iu,
  /^(?:diese|dieser|dieses)\s+(?:e-?mail|nachricht|mitteilung|[üu]bertragung)\b.*\bvertraulich/iu,
  /^(?:este|esta)\s+(?:e-?mail|correo|mensaje|mensagem|comunica)\b[\p{L}\p{N} ,.'’+-]{0,80}\bconfidencia/iu,
];

/** Is this line signature or footer furniture rather than something the author wrote? */
function isSignatureOrFooterLine(line: string, config: ReplyParserConfig): boolean {
  return config.signatureMarkers.some((regex) => regex.test(line))
    || FOOTER_LINE_PATTERNS.some((regex) => regex.test(line));
}

/**
 * Does a quoted run start here and carry on to the end of the message, or to a signature?
 * Authored text below a quote means the author quoted inline, so it is not trailing history
 * and nothing above it may be cut.
 */
function isTrailingQuotedHistory(lines: string[], startIndex: number, config: ReplyParserConfig): boolean {
  let quoted = 0;

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    if (line.startsWith('>')) {
      quoted += 1;
      continue;
    }
    if (isSignatureOrFooterLine(line, config)) {
      break;
    }
    return false;
  }

  return quoted >= MIN_WRAPPED_HEADER_QUOTED_LINES;
}

/**
 * Does the attribution starting here introduce a quote the author wrote *around*, rather than
 * the history trailing the message? Only a positive sighting counts: a `>`-quoted run followed
 * by more authored text. Cutting at such an attribution deletes the customer's own answer —
 * the reply-to-own-reply shape this parser exists to handle puts the answer right there
 * (alga-2026-0003353). Mail whose quoted history is not `>`-prefixed (an Outlook envelope, an
 * html-to-text rendition) shows no run, so it keeps being cut as before. A sign-off or a
 * gateway disclaimer below the run is the client's own furniture, not the author writing on,
 * so trailing history followed by "Sent from my Galaxy" stays trailing history.
 */
function introducesInlineQuote(lines: string[], startIndex: number, config: ReplyParserConfig): boolean {
  let sawQuotedLine = false;

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    if (line.startsWith('>')) {
      sawQuotedLine = true;
      continue;
    }
    if (isSignatureOrFooterLine(line, config)) {
      return false;
    }
    return sawQuotedLine;
  }

  return false;
}

/**
 * Gmail wraps a long `On <date> <Name> <addr> wrote:` attribution over two or three lines, so the
 * single-line `providerReplyHeaders` patterns miss it. Authored prose can wear the same clothes
 * ("On Tuesday I emailed jane@example.com about the invoice. / She wrote: / > …"), and cutting
 * there destroys everything the customer wrote below, so only accept the shape providers emit:
 * a date or time in the `On …` part, the address immediately before `wrote:` within the next
 * two lines, and the previous message — not a single line — quoted from there to the end of the
 * message or to a signature.
 */
function isWrappedProviderReplyHeader(lines: string[], startIndex: number, config: ReplyParserConfig): boolean {
  const opening = lines[startIndex].trim();
  if (!/^on\b/i.test(opening) || !attributionDateTimeRegex.test(opening)) {
    return false;
  }

  for (let offset = 1; offset <= 2; offset += 1) {
    const continuation = (lines[startIndex + offset] ?? '').trim();
    if (providerAttributionTailRegex.test(continuation)) {
      return isTrailingQuotedHistory(lines, startIndex + offset + 1, config);
    }
    // A third line is allowed only after a folded display name, not an empty line,
    // another attribution, or quoted content.
    if (!/^[\p{L}\p{N} .,'’"_-]+<?$/u.test(continuation)) {
      return false;
    }
  }

  return false;
}

const htmlCommentTokenRegex = /<!--\s*alga:reply-token:(?<payload>[^-]+)-->?/i;
const htmlTokenAttributeRegex = /data-alga-reply-token="(?<token>[^"]+)"/i;
const htmlTicketAttributeRegex = /data-alga-ticket-id="(?<ticket>[^"]+)"/i;
const htmlCommentAttributeRegex = /data-alga-comment-id="(?<comment>[^"]+)"/i;
const htmlProjectAttributeRegex = /data-alga-project-id="(?<project>[^"]+)"/i;
const htmlThreadAttributeRegex = /data-alga-thread-id="(?<thread>[^"]+)"/i;
const textTokenInlineRegex = /ALGA-REPLY-TOKEN:(?<token>[A-Z0-9:+\-_/]+)/i;
const textTicketInlineRegex = /ALGA-TICKET-ID:(?<ticket>[A-Za-z0-9\-]+)/i;
const textCommentInlineRegex = /ALGA-COMMENT-ID:(?<comment>[A-Za-z0-9\-]+)/i;
const textThreadInlineRegex = /ALGA-THREAD-ID:(?<thread>[A-Za-z0-9\-]+)/i;
const textProjectInlineRegex = /ALGA-PROJECT-ID:(?<project>[A-Za-z0-9\-]+)/i;

function stripTokenArtifacts(text: string, config: ReplyParserConfig): TrimResult {
  const lines = normalizeText(text).split('\n');
  const filtered = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return true;
    }
    if (config.textTokenPattern.test(trimmed)) {
      return false;
    }
    if (/ALGA-REPLY-TOKEN[:\s]/i.test(trimmed)) {
      return false;
    }
    if (/ALGA-(TICKET|COMMENT|THREAD|PROJECT)-ID[:=]/i.test(trimmed)) {
      return false;
    }
    return true;
  });

  if (filtered.length !== lines.length) {
    return {
      text: filtered.join('\n').trim(),
      matched: 'token-artifact',
      heuristic: 'token-strip',
    };
  }

  return { text: text.trim() };
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Normalize line endings and collapse stray carriage returns. */
function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function decodeHtml(value: string): string {
  return value
    .replace(/&(#?)([xX]?)([0-9a-fA-F]+);/g, (match, isNumeric: string, hexMarker: string, body: string) => {
      if (!isNumeric) {
        const replacement = NAMED_HTML_ENTITIES[body.toLowerCase()];
        return replacement !== undefined ? replacement : match;
      }

      const parsed = hexMarker ? parseInt(body, 16) : parseInt(body, 10);
      if (Number.isFinite(parsed)) {
        return String.fromCodePoint(parsed);
      }
      return match;
    });
}

function trimAtExplicitDelimiter(text: string, config: ReplyParserConfig): TrimResult {
  const normalized = normalizeText(text);
  let bestIndex = -1;
  let matched: string | undefined;

  for (const delimiter of config.replyDelimiters) {
    const idx = normalized.toLowerCase().indexOf(delimiter.toLowerCase());
    if (idx >= 0 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx;
      matched = delimiter;
    }
  }

  if (bestIndex >= 0) {
    return {
      text: normalized.slice(0, bestIndex).trim(),
      matched,
      heuristic: 'explicit-boundary',
    };
  }

  for (const localized of config.localizedReplyPhrases) {
    const match = localized.exec(normalized);
    if (match && (bestIndex === -1 || match.index < bestIndex)) {
      bestIndex = match.index;
      matched = match[0];
    }
  }

  if (bestIndex >= 0) {
    return {
      text: normalized.slice(0, bestIndex).trim(),
      matched,
      heuristic: 'localized-boundary',
    };
  }

  return { text: normalized };
}

/** Classes/ids that mail clients attach to quoted-history blockquotes. */
const KNOWN_QUOTE_MARKER_TOKENS = ['gmail_quote', 'yahoo_quoted', 'protonmail_quote', 'moz-cite-prefix'];

/** How much visible text before a blockquote to inspect for a provider reply header. */
const REPLY_HEADER_LOOKBEHIND_CHARS = 300;

/** Attribute marking the hidden inbox-preview excerpt Alga puts at the top of notification HTML. */
export const HTML_PREHEADER_ATTRIBUTE = 'data-alga-preheader';

/**
 * Remove every element carrying the preheader marker, content included. The excerpt
 * repeats text from the notification body, so it must never reach a parsed reply or
 * the visible-text view of one. Handles nested divs inside the marked element.
 */
export function stripPreheaderElements(html: string): string {
  const marker = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*\\b${HTML_PREHEADER_ATTRIBUTE}\\b[^>]*>`, 'i');
  let result = html;
  for (let match = marker.exec(result); match; match = marker.exec(result)) {
    const tag = match[1];
    const start = match.index;
    const tagRegex = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tagRegex.lastIndex = start;
    let depth = 0;
    let end = result.length;
    for (let t = tagRegex.exec(result); t; t = tagRegex.exec(result)) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        end = t.index + t[0].length;
        break;
      }
    }
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

/** Convert an HTML fragment to visible text, preserving block-level line breaks. */
export function htmlToVisibleText(html: string): string {
  const withBreaks = stripPreheaderElements(html)
    .replace(/<(?:style|script)\b[\s\S]*?<\/(?:style|script)>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/blockquote|\/table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtml(withBreaks.replace(/&nbsp;/gi, ' '))
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .join('\n');
}

/** Media can carry a reply even when its HTML has no visible text. */
export function hasHtmlMediaContent(html: string): boolean {
  const content = stripPreheaderElements(html)
    .replace(/<(?:style|script)\b[\s\S]*?<\/(?:style|script)>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  return /<(?:img|video|audio)\b/i.test(content);
}

/**
 * Does the blockquote's opening tag carry a marker mail clients use for quoted history?
 * Outlook's `elementToProof` class is explicitly NOT such a marker: it appears on
 * blockquotes an author writes inline in a fresh message.
 */
function blockquoteTagIndicatesQuotedHistory(openTag: string): boolean {
  if (/\btype\s*=\s*["']?\s*cite\b/i.test(openTag)) {
    return true;
  }

  const attributeValues: string[] = [];
  for (const attribute of ['class', 'id']) {
    const match = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(openTag);
    if (match) {
      attributeValues.push(match[1] ?? match[2] ?? match[3] ?? '');
    }
  }
  if (attributeValues.length === 0) {
    return false;
  }

  const combined = attributeValues.join(' ').toLowerCase();
  if (KNOWN_QUOTE_MARKER_TOKENS.some((token) => combined.includes(token))) {
    return true;
  }

  // Generic quote/cite markers, excluding Outlook's elementToProof (not a quote marker).
  const withoutElementToProof = combined.replace(/elementtoproof/gi, '');
  return /quote|cite/i.test(withoutElementToProof);
}

/** Does the visible text immediately preceding the blockquote end with a provider reply header? */
function endsWithProviderReplyHeader(prefixHtml: string, config: ReplyParserConfig): boolean {
  const visibleTail = htmlToVisibleText(prefixHtml).slice(-REPLY_HEADER_LOOKBEHIND_CHARS);
  const lines = visibleTail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return false;
  }

  const lastLine = lines[lines.length - 1];
  return (
    config.providerReplyHeaders.some((regex) => regex.test(lastLine)) ||
    config.forwardedReplyHeaders.some((regex) => regex.test(lastLine))
  );
}

/**
 * Find the end index (just past the closing tag) of the `tag` element whose opening tag ends at
 * `afterOpenIndex`, depth-counting to handle nesting. Returns -1 when unclosed.
 */
function findMatchingCloseEnd(html: string, tag: string, afterOpenIndex: number): number {
  const tokenRegex = new RegExp(`</?${tag}\\b[^>]*>`, 'gi');
  tokenRegex.lastIndex = afterOpenIndex;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(html)) !== null) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return match.index + match[0].length;
      }
    } else {
      depth += 1;
    }
  }
  return -1;
}

/**
 * Substantive = non-whitespace visible text, ignoring a trailing signature block
 * (a suffix whose first visible line matches one of the configured signature markers).
 */
function hasSubstantiveVisibleText(suffixHtml: string, config: ReplyParserConfig): boolean {
  const lines = htmlToVisibleText(suffixHtml)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return false;
  }
  return !config.signatureMarkers.some((regex) => regex.test(lines[0]));
}

interface QuotedHistoryTrimResult {
  html: string;
  removedQuote: boolean;
}

/**
 * Remove quoted reply history from an HTML body without destroying authored content.
 *
 * A blockquote is treated as quoted history only when at least one of these holds:
 * 1. its tag carries a known quote marker (`type="cite"`, gmail_quote, yahoo_quoted,
 *    protonmail_quote, moz-cite-prefix, or a generic quote/cite id/class — excluding
 *    Outlook's `elementToProof`);
 * 2. the visible text immediately before it ends with a provider reply header
 *    ("On … wrote:", "From:", "-----Original Message-----", …);
 * 3. it is trailing: after its matching close tag there is no substantive visible
 *    text (a trailing signature block does not count as substantive).
 *
 * Trailing history is cut off; a recognized quote span embedded mid-message is removed
 * without discarding the authored text that follows it. A blockquote that matches none
 * of the criteria (e.g. an author quoting something inline and continuing to write) is
 * kept untouched. Preserving too much is the safe failure mode.
 */
function trimQuotedHistoryBlockquotes(html: string, config: ReplyParserConfig): QuotedHistoryTrimResult {
  let result = html;
  let removedQuote = false;
  let searchFrom = 0;

  for (;;) {
    const openRegex = /<blockquote\b[^>]*>/gi;
    openRegex.lastIndex = searchFrom;
    const openMatch = openRegex.exec(result);
    if (!openMatch) {
      break;
    }

    const openIndex = openMatch.index;
    const openTag = openMatch[0];
    const closeEnd = findMatchingCloseEnd(result, 'blockquote', openIndex + openTag.length);
    const recognizedQuote =
      blockquoteTagIndicatesQuotedHistory(openTag) ||
      endsWithProviderReplyHeader(result.slice(0, openIndex), config);
    const trailing = closeEnd === -1 || !hasSubstantiveVisibleText(result.slice(closeEnd), config);

    if (trailing) {
      result = result.slice(0, openIndex).trimEnd();
      removedQuote = true;
      break;
    }

    if (recognizedQuote) {
      // Embedded recognized quote span: drop the span, keep the authored suffix.
      result = result.slice(0, openIndex) + result.slice(closeEnd);
      removedQuote = true;
      searchFrom = openIndex;
      continue;
    }

    // Inline authored quote: keep it (and its contents) and keep scanning past it.
    searchFrom = closeEnd;
  }

  return { html: result, removedQuote };
}

/**
 * Where to cut for a marker found at `index`: the start of the tag that carries it, so an
 * HTML-only reply retains no incomplete `<div` or `<p` and the element wrapping a marker goes
 * with it. A closing tag is never severed from the element it closes — cutting at the `</p>`
 * before a banner would leave the paragraph above it open.
 */
function cutOffsetForHtmlMarker(html: string, index: number): number {
  const tagStart = html.lastIndexOf('<', index);
  if (tagStart < 0) {
    return index;
  }
  const insideTag = html.lastIndexOf('>', index) < tagStart;
  if (insideTag) {
    return tagStart;
  }
  return html.startsWith('</', tagStart) ? index : tagStart;
}

function trimHtmlAtBoundary(
  html: string,
  config: ReplyParserConfig,
  originalText: string,
  textAboveMarkerIsEmpty: boolean,
): HtmlTrimResult {
  const attributeIndex = html.toLowerCase().indexOf(config.htmlBoundaryAttribute.toLowerCase());

  if (attributeIndex >= 0) {
    return {
      text: html.slice(0, cutOffsetForHtmlMarker(html, attributeIndex)).trim(),
      matched: config.htmlBoundaryAttribute,
      heuristic: 'html-boundary',
    };
  }

  // Fallback: remove blockquotes that actually look like quoted reply history.
  const blockquoteTrim = trimQuotedHistoryBlockquotes(html, config);
  if (blockquoteTrim.removedQuote) {
    return {
      text: blockquoteTrim.html.trim(),
      matched: '<blockquote',
      heuristic: 'html-blockquote-trim',
    };
  }

  // Last resort: our own markers as visible HTML. Notifications sent before the boundary
  // attribute existed carry the hidden token and the reply banner as ordinary nodes, and a
  // client that quotes in plain divs (Outlook, and Gmail for some mail) gives the HTML side
  // neither an attribute nor a blockquote to cut at. The text side cuts at the same marker,
  // so without this the HTML kept the whole quoted notification and, being preferred over
  // the text, was what the comment stored (alga-2026-0003353).
  const markerIndex = earliestMarkerIndex(html, config);
  if (markerIndex >= 0) {
    const markerCut: HtmlTrimResult = {
      text: html.slice(0, cutOffsetForHtmlMarker(html, markerIndex)).trim(),
      matched: 'alga-reply-marker',
      heuristic: 'html-marker-boundary',
    };
    switch (classifyMarkerSuffix(html, markerIndex, originalText, config)) {
      case 'trailing-history':
        return markerCut;
      case 'authored-tail':
        // The author wrote below the marker, in both renditions: cut neither.
        return { text: html.trim(), preserveUntrimmedHtml: true, preserveUntrimmedText: true };
      default:
        // Unresolved. The text side still cuts at the marker — that is what tells an empty
        // reply from a reply, and what the co-managed writer stores. The HTML keeps everything
        // when something was authored above the marker, because a bottom answer would otherwise
        // be lost with the quote; with nothing above it there is nothing to protect, so the cut
        // applies and no notification is left to store (alga-2026-0003353).
        return textAboveMarkerIsEmpty
          ? markerCut
          : { text: html.trim(), preserveUntrimmedHtml: true };
    }
  }

  return { text: html.trim() };
}

type MarkerSuffixClass = 'trailing-history' | 'authored-tail' | 'unresolved';

/**
 * What follows a legacy marker: the quoted notification alone, the author's own words, or
 * something no rendition shows.
 * - `trailing-history`: the text part is `>`-quoted from the marker to the end of the message.
 * - `authored-tail`: a `>`-quoted run with the author writing below it, or — for a client that
 *   wraps quoted history in a container — visible text after that container closes. Mail with
 *   no text part counts here: there is no second rendition to judge by, so preserve too much.
 * - `unresolved`: a flat rendition (an Outlook envelope, an html-to-text or Graph `bodyPreview`
 *   rendition) marks neither the end of the quote nor an answer below it.
 */
function classifyMarkerSuffix(
  html: string,
  markerIndex: number,
  originalText: string,
  config: ReplyParserConfig,
): MarkerSuffixClass {
  if (!originalText.trim()) {
    return 'authored-tail';
  }

  const textLines = normalizeText(originalText).split('\n');
  const markerLine = textLines.findIndex((line) => earliestMarkerIndex(line, config) >= 0);
  if (markerLine >= 0) {
    if (isTrailingQuotedHistory(textLines, markerLine, config)) {
      return 'trailing-history';
    }
    if (introducesInlineQuote(textLines, markerLine, config)) {
      return 'authored-tail';
    }
  }

  return htmlHasTextAfterQuoteContainer(html, markerIndex, config) ? 'authored-tail' : 'unresolved';
}

/** Elements mail clients wrap quoted history in, besides `blockquote`. */
const QUOTE_CONTAINER_TAGS = ['blockquote', 'div', 'table'];

/**
 * Is there substantive visible text after the quote container the marker sits inside? A client
 * that wraps the quoted message (gmail_quote, a cited blockquote) says where its history ends,
 * so anything after it is the author's bottom reply.
 */
function htmlHasTextAfterQuoteContainer(html: string, markerIndex: number, config: ReplyParserConfig): boolean {
  const openRegex = new RegExp(`<(${QUOTE_CONTAINER_TAGS.join('|')})\\b[^>]*>`, 'gi');
  for (let match = openRegex.exec(html); match && match.index < markerIndex; match = openRegex.exec(html)) {
    const tag = match[1].toLowerCase();
    if (tag !== 'blockquote' && !blockquoteTagIndicatesQuotedHistory(match[0])) {
      continue;
    }
    const closeEnd = findMatchingCloseEnd(html, tag, match.index + match[0].length);
    if (closeEnd <= markerIndex) {
      continue;
    }
    if (hasSubstantiveVisibleText(html.slice(closeEnd), config)) {
      return true;
    }
  }
  return false;
}

/**
 * Index of the first Alga reply marker (hidden token or reply banner) in an HTML body,
 * or -1. A marker identifies a notification, but does not establish where its quote ends.
 */
function earliestMarkerIndex(html: string, config: ReplyParserConfig): number {
  const haystack = html.toLowerCase();
  const markers = ['[alga-reply-token', ...config.replyDelimiters.map((marker) => marker.toLowerCase())];
  return markers.reduce((earliest, marker) => {
    const index = haystack.indexOf(marker);
    if (index < 0) return earliest;
    return earliest < 0 ? index : Math.min(earliest, index);
  }, -1);
}

function stripProviderHeaders(
  text: string,
  config: ReplyParserConfig,
  preserveUnattributedQuotes = false,
): ProviderTrimResult {
  const lines = normalizeText(text).split('\n');
  const kept: string[] = [];
  const weakQuoteLines: string[] = [];
  let matched: string | undefined;
  let heuristic: string | undefined;
  let removedQuoted = false;
  /** Set when an attribution was kept as introducing an inline quote: its own run stays too. */
  let keepQuotedRunUnderAttribution = false;
  const isProviderHeader = (line: string): boolean => {
    if (!config.providerReplyHeaders.some((regex) => regex.test(line))) return false;
    // Above our boundary, a script can have "written" authored evidence in any
    // supported language. Require a sender address in the provider's attribution
    // position; dates and times alone do not establish quoted history.
    if (preserveUnattributedQuotes && !classifyForwardedHeaderField(line)) {
      return /^on .+wrote:$/i.test(line)
        ? attributionDateTimeRegex.test(line) && providerAttributionTailRegex.test(line)
        : localizedProviderAttributionRegex.test(line);
    }
    return true;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.trim();

    if (!line && kept.length === 0) {
      continue;
    }

    if (config.forwardedReplyHeaders.some((regex) => regex.test(line))) {
      if (preserveUnattributedQuotes) {
        // A forwarded report above our explicit boundary may be pasted evidence
        // with instructions below it. Keep the remainder, including its envelope:
        // continuing header stripping would cut at the report's From/Sent block.
        kept.push(...lines.slice(i));
        break;
      }
      matched = line;
      heuristic = 'forwarded-header';
      break;
    }

    if (isProviderHeader(line)) {
      const headerField = classifyForwardedHeaderField(line);
      if (headerField) {
        // An Outlook envelope ends the reply only as a whole From/Sent/To/Subject block.
        if (!parseForwardedHeaderBlock(lines, i)) {
          kept.push(rawLine);
          continue;
        }
        if (preserveUnattributedQuotes) {
          // Above our boundary, an unquoted envelope can be pasted evidence even
          // without a forwarding separator. It does not establish where the report
          // ends or the customer's instructions resume, so preserve the remainder.
          kept.push(...lines.slice(i));
          break;
        }
      } else if (introducesInlineQuote(lines, i + 1, config)) {
        // An `On … wrote:` line with the author still writing below its quote introduces an
        // inline quote. Keep the line and its own quoted run — the author's answer below the
        // run is an answer to that question — and keep reading: the words under it are the
        // customer's. Dropping the first run only (the attribution supplies it) left the
        // first answer without its question (alga-2026-0003353).
        kept.push(rawLine);
        keepQuotedRunUnderAttribution = true;
        continue;
      }

      matched = line;
      heuristic = 'provider-header';
      break;
    }

    if (isWrappedProviderReplyHeader(lines, i, config)) {
      matched = line;
      heuristic = 'provider-header';
      break;
    }

    if (line.startsWith('>')) {
      let end = i + 1;
      while (end < lines.length && (!lines[end].trim() || lines[end].trim().startsWith('>'))) {
        end += 1;
      }
      const precedingLine = kept.filter((value) => value.trim()).at(-1)?.trim() ?? '';
      const attributionLines = [precedingLine, ...lines.slice(i, end).map((value) => value.trim().replace(/^>\s*/, ''))];
      const hasAttribution = [0, 1].some((index) => {
        const value = attributionLines[index];
        // Header-like fields need the same coherent envelope evidence here as above.
        // An isolated Subject: (before or inside the quote) may label authored evidence.
        if (classifyForwardedHeaderField(value)) {
          return Boolean(parseForwardedHeaderBlock(attributionLines, index));
        }
        // Above an explicit boundary, "Here is what the deployment script wrote:"
        // is not evidence of provider history. Keep legacy stripping elsewhere.
        return (!preserveUnattributedQuotes && /\bwrote:$/i.test(value))
          || isProviderHeader(value);
      });
      const keepRunUnderAttribution = keepQuotedRunUnderAttribution;
      keepQuotedRunUnderAttribution = false;
      // The run is an inline quotation only because text that is neither attribution nor
      // furniture follows it. That is the weakest reason to keep quoted lines, and the one a
      // sign-off in a language `FOOTER_LINE_PATTERNS` misses can fake.
      const keptAsInlineQuotation = !hasAttribution && !preserveUnattributedQuotes
        && Boolean(precedingLine) && introducesInlineQuote(lines, i, config);
      // Above an explicit boundary, even a trailing quotation may be authored evidence.
      // Without an attribution, preserve it rather than silently deleting the customer's
      // error message. Elsewhere, keep the existing inline-quotation safeguard.
      if (keepRunUnderAttribution || (!hasAttribution && (preserveUnattributedQuotes
        || keptAsInlineQuotation))) {
        kept.push(...lines.slice(i, end));
        if (keptAsInlineQuotation && !keepRunUnderAttribution) {
          weakQuoteLines.push(...lines.slice(i, end));
        }
      } else {
        kept.push(...lines.slice(i, end).filter((value) => !value.trim()));
        removedQuoted = true;
      }
      i = end - 1;
      continue;
    }

    kept.push(rawLine);
    if (line) {
      keepQuotedRunUnderAttribution = false;
    }
  }

  const cleaned = kept.join('\n').trim();
  const weak = weakQuoteLines.length ? { weakQuoteLines } : {};
  if (heuristic) {
    return { text: cleaned, matched, heuristic, ...weak };
  }
  if (removedQuoted) {
    return { text: cleaned, matched: 'quoted-line', heuristic: 'quote-prefix', ...weak };
  }
  return { text: cleaned, ...weak };
}

function stripSignature(text: string, config: ReplyParserConfig): SignatureTrimResult {
  const lines = normalizeText(text).split('\n');
  let cutoff: number | undefined;

  for (let i = lines.length - 1, scanned = 0; i >= 0 && scanned < config.maxSignatureScanLines; i -= 1, scanned += 1) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    if (config.signatureMarkers.some((regex) => regex.test(line))) {
      cutoff = i;
    }
  }

  if (cutoff !== undefined) {
    return {
      text: lines.slice(0, cutoff).join('\n').trim(),
      matched: 'signature',
      heuristic: 'signature-trim',
      signatureLine: lines[cutoff].trim(),
    };
  }

  return { text: text.trim() };
}

interface TextTrimPipeline {
  text: string;
  boundary?: string;
  boundaryHeuristic?: string;
  tokenStrip: TrimResult;
  providerTrim: ProviderTrimResult;
  signatureTrim: SignatureTrimResult;
}

/**
 * The text-side trims in order: the explicit Alga boundary, hidden token artifacts, provider
 * attributions and quoted runs, then the signature. Pure and side-effect free, so the HTML side
 * can ask what survived above a legacy marker before deciding what it may cut.
 *
 * The explicit Alga boundary can sit several quote levels down (a reply to one's own reply quotes
 * a notification that is itself quoted), so the text above it still holds provider attributions
 * and quoted lines; those are stripped too. A strip that leaves nothing above a matched boundary
 * means the reply held only quote furniture ("On … wrote:" and a stray `>`), and that empty
 * result is the right one — keeping the unstripped text filed a comment reading "On … wrote:"
 * (alga-2026-0003353).
 */
function runTextTrims(originalText: string, config: ReplyParserConfig): TextTrimPipeline {
  const boundaryTrim = trimAtExplicitDelimiter(originalText, config);
  const tokenStrip = stripTokenArtifacts(boundaryTrim.text, config);
  let text = tokenStrip.text;

  const providerTrim = stripProviderHeaders(text, config, Boolean(boundaryTrim.matched));
  if (providerTrim.heuristic) {
    text = providerTrim.text;
  }

  const signatureTrim = stripSignature(text, config);
  if (signatureTrim.heuristic) {
    text = signatureTrim.text;
  }

  return {
    text: compactWhitespace(text),
    boundary: boundaryTrim.matched,
    boundaryHeuristic: boundaryTrim.heuristic,
    tokenStrip,
    providerTrim,
    signatureTrim,
  };
}

/**
 * Does the HTML show media *before* the sign-off the text side cut at? An image below "Thanks,"
 * is that signature's logo; one above it is the reply itself — a screenshot an Outlook or iOS
 * client leaves out of the text alternative entirely. Suppressing both dropped genuine
 * screenshot-only replies, so only the ones inside the sign-off are furniture
 * (alga-2026-0003353). With no sign-off to locate, every image counts as the reply: preserving
 * content is the safe failure mode.
 */
function htmlMediaPrecedesSignature(
  html: string,
  signatureLine: string | undefined,
  config: ReplyParserConfig,
): boolean {
  if (!html) {
    return false;
  }
  // Only the rendition above our own marker is the reply. Below it sits the notification being
  // quoted, which has sign-offs and images of its own.
  const markerIndex = earliestMarkerIndex(html, config);
  const region = markerIndex >= 0 ? html.slice(0, markerIndex) : html;
  const needle = signatureLine?.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) {
    return hasHtmlMediaContent(region);
  }
  const index = region.toLowerCase().indexOf(needle);
  return hasHtmlMediaContent(index < 0 ? region : region.slice(0, index));
}

function compactWhitespace(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTokensFromHtml(html: string): ReplyTokenMetadata | null {
  const payload: ReplyTokenMetadata = {};
  const tokenMatch = htmlTokenAttributeRegex.exec(html) || htmlCommentTokenRegex.exec(html);
  if (tokenMatch?.groups?.token) {
    payload.conversationToken = tokenMatch.groups.token;
  } else if (tokenMatch?.groups?.payload) {
    payload.conversationToken = tokenMatch.groups.payload.trim();
  }

  const ticketMatch = htmlTicketAttributeRegex.exec(html);
  if (ticketMatch?.groups?.ticket) {
    payload.ticketId = ticketMatch.groups.ticket;
  }

  const commentMatch = htmlCommentAttributeRegex.exec(html);
  if (commentMatch?.groups?.comment) {
    payload.commentId = commentMatch.groups.comment;
  }

  const threadMatch = htmlThreadAttributeRegex.exec(html);
  if (threadMatch?.groups?.thread) {
    payload.threadId = threadMatch.groups.thread;
  }

  const projectMatch = htmlProjectAttributeRegex.exec(html);
  if (projectMatch?.groups?.project) {
    payload.projectId = projectMatch.groups.project;
  }

  return Object.keys(payload).length > 0 ? payload : null;
}

function extractTokensFromText(text: string, config: ReplyParserConfig): ReplyTokenMetadata | null {
  const payload: ReplyTokenMetadata = {};
  const normalized = normalizeText(text);

  let structuredMatch = config.textTokenPattern.exec(normalized);

  // Fallback: Attempt to recover multi-line tokens broken by email clients (e.g. Gmail wrapping + quoting)
  if (!structuredMatch) {
    const tokenStart = normalized.indexOf('[ALGA-REPLY-TOKEN');
    if (tokenStart >= 0) {
      // Grab a generous chunk to cover the full wrapped token
      const chunk = normalized.slice(tokenStart, tokenStart + 1000);
      // Remove newlines, '>' markers, and collapse extra spaces to reconstruct a single line
      const cleanChunk = chunk.replace(/[\r\n]+[\s>]*|>/g, ' ').replace(/\s+/g, ' ');
      structuredMatch = config.textTokenPattern.exec(cleanChunk);
    }
  }

  if (structuredMatch?.groups?.token) {
    payload.conversationToken = structuredMatch.groups.token;
    if (structuredMatch.groups.ticket) {
      payload.ticketId = structuredMatch.groups.ticket;
    }
    if (structuredMatch.groups.comment) {
      payload.commentId = structuredMatch.groups.comment;
    }
    if (structuredMatch.groups.thread) {
      payload.threadId = structuredMatch.groups.thread;
    }
    if (structuredMatch.groups.project) {
      payload.projectId = structuredMatch.groups.project;
    }
  }

  const inlineToken = textTokenInlineRegex.exec(normalized);
  if (inlineToken?.groups?.token) {
    payload.conversationToken = inlineToken.groups.token;
  }

  const inlineTicket = textTicketInlineRegex.exec(normalized);
  if (inlineTicket?.groups?.ticket) {
    payload.ticketId = inlineTicket.groups.ticket;
  }

  const inlineComment = textCommentInlineRegex.exec(normalized);
  if (inlineComment?.groups?.comment) {
    payload.commentId = inlineComment.groups.comment;
  }

  const inlineThread = textThreadInlineRegex.exec(normalized);
  if (inlineThread?.groups?.thread) {
    payload.threadId = inlineThread.groups.thread;
  }

  const inlineProject = textProjectInlineRegex.exec(normalized);
  if (inlineProject?.groups?.project) {
    payload.projectId = inlineProject.groups.project;
  }

  return Object.keys(payload).length > 0 ? payload : null;
}

function mergeTokenMetadata(primary: ReplyTokenMetadata | null, secondary: ReplyTokenMetadata | null): ReplyTokenMetadata | null {
  if (!primary && !secondary) {
    return null;
  }

  return {
    conversationToken: primary?.conversationToken || secondary?.conversationToken,
    ticketId: primary?.ticketId || secondary?.ticketId,
    commentId: primary?.commentId || secondary?.commentId,
    threadId: primary?.threadId || secondary?.threadId,
    projectId: primary?.projectId || secondary?.projectId,
  };
}

/**
 * Attempt to parse the inbound reply body using layered heuristics.
 */
export function parseEmailReply(input: ReplyParserInput, config: Partial<ReplyParserConfig> = {}): ReplyParseResult {
  const mergedConfig: ReplyParserConfig = { ...DEFAULT_CONFIG, ...config };
  const warnings: string[] = [];
  const appliedHeuristics: string[] = [];

  const originalText = input.text || '';
  const originalHtml = input.html ? stripPreheaderElements(input.html) : input.html;

  const htmlTokens = originalHtml ? extractTokensFromHtml(originalHtml) : null;
  const textTokens = extractTokensFromText(originalText, mergedConfig);
  const tokens = mergeTokenMetadata(htmlTokens, textTokens);

  // Step 1: the text trims run first and unconditionally. They are pure, and the HTML side needs
  // their outcome: with nothing authored above a legacy marker there is nothing for an untrimmed
  // HTML rendition to protect.
  const textTrims = runTextTrims(originalText, mergedConfig);
  const trimmedHtmlResult = originalHtml
    ? trimHtmlAtBoundary(originalHtml, mergedConfig, originalText, !textTrims.text)
    : undefined;
  // An ambiguous legacy marker invalidates the text cut too when the text part is what shows
  // the author writing below it: the answer sits below the same marker in both renditions.
  const preserveUntrimmedText = Boolean(trimmedHtmlResult?.preserveUntrimmedText);

  const tokenStrip = preserveUntrimmedText
    ? stripTokenArtifacts(originalText, mergedConfig)
    : textTrims.tokenStrip;
  const textBoundary = preserveUntrimmedText ? undefined : textTrims.boundary;
  let trimmedText = preserveUntrimmedText ? tokenStrip.text : textTrims.text;

  if (trimmedHtmlResult?.preserveUntrimmedHtml) {
    appliedHeuristics.push('legacy-boundary-ambiguous');
    warnings.push('Legacy reply marker has no confirmed trailing quote; preserving the body.');
  }
  if (tokenStrip.heuristic) {
    appliedHeuristics.push(tokenStrip.heuristic);
  }
  if (!preserveUntrimmedText && textTrims.boundaryHeuristic) {
    appliedHeuristics.push(textTrims.boundaryHeuristic);
  }
  if (trimmedHtmlResult?.heuristic) {
    appliedHeuristics.push(trimmedHtmlResult.heuristic);
  }

  let strategy: ReplyParsingStrategy = textBoundary || trimmedHtmlResult?.matched ? 'custom-boundary' : 'fallback';
  let confidence: ReplyParseConfidence = strategy === 'custom-boundary' ? 'high' : 'low';

  // A preserved body keeps every trim below the token strip unapplied, so only their heuristics
  // (and the signature one, read by the empty-reply judgement) are of interest here.
  const providerTrim = preserveUntrimmedText ? undefined : textTrims.providerTrim;
  if (providerTrim?.heuristic) {
    appliedHeuristics.push(providerTrim.heuristic);
    if (!textBoundary) {
      strategy = providerTrim.heuristic === 'provider-header' ? 'provider-header' : 'quoted-block';
      confidence = confidence === 'high' ? 'high' : 'medium';
    }
  }

  const signatureTrim = preserveUntrimmedText ? undefined : textTrims.signatureTrim;
  if (signatureTrim?.heuristic) {
    appliedHeuristics.push(signatureTrim.heuristic);
    strategy = strategy === 'fallback' ? 'signature-trim' : strategy;
    confidence = confidence === 'low' ? 'medium' : confidence;
  }

  trimmedText = compactWhitespace(trimmedText);
  const emptyAlgaReply = Boolean(
    tokens?.conversationToken && (textBoundary || tokenStrip.matched),
  );
  // A matched boundary attribute says the same thing for mail with no text part to witness it.
  // Media above the cut can still be the whole reply, so this signal only guards the raw-HTML
  // restore below, never the text result (alga-2026-0003353).
  const emptyHtmlBoundaryReply = trimmedHtmlResult?.heuristic === 'html-boundary';
  if (emptyAlgaReply && !trimmedText) {
    appliedHeuristics.push('empty-alga-reply');
    if (
      signatureTrim?.heuristic
      && !htmlMediaPrecedesSignature(
        trimmedHtmlResult?.text ?? originalHtml ?? '',
        signatureTrim.signatureLine,
        mergedConfig,
      )
    ) {
      // Nothing but a sign-off sat above our own boundary, and every image in that rendition
      // sits inside the sign-off: a logo or a tracking pixel, not a screenshot that is itself
      // the reply. Consumers read this to tell those two apart (alga-2026-0003353).
      appliedHeuristics.push('empty-alga-reply-signature-only');
    }
  }
  if (!trimmedText && !emptyAlgaReply) {
    // Preserve the fallback for ambiguous email, but never resurrect an Alga
    // notification after its reply boundary/token removal left no reply text.
    // The inbound processor uses this empty string to suppress comment creation.
    trimmedText = originalText.trim();
    if (!trimmedText) {
      warnings.push('Inbound email body was empty after parsing.');
    } else {
      warnings.push('Reply heuristics yielded empty body; using original text.');
    }
    strategy = 'fallback';
    confidence = tokens ? 'medium' : 'low';
  }

  let sanitizedHtml: string | undefined;
  if (originalHtml) {
    const baselineHtml = trimmedHtmlResult ? trimmedHtmlResult.text : originalHtml;
    // Attempt to keep html aligned with text heuristics by removing quoted history if none already removed
    if (!trimmedHtmlResult?.heuristic?.includes('blockquote')) {
      const blockquoteTrim = trimQuotedHistoryBlockquotes(baselineHtml, mergedConfig);
      if (blockquoteTrim.removedQuote) {
        sanitizedHtml = blockquoteTrim.html.trim();
        appliedHeuristics.push('html-blockquote-trim');
        if (strategy === 'fallback') {
          strategy = 'quoted-block';
          confidence = confidence === 'low' ? 'medium' : confidence;
        }
      } else {
        sanitizedHtml = baselineHtml.trim();
      }
    } else {
      sanitizedHtml = baselineHtml.trim();
    }

    // Remove common signature wrappers from HTML by trimming final paragraphs that match markers
    if (sanitizedHtml) {
      const signatureRegexes = mergedConfig.signatureMarkers
        .map((regex) => regex.source.replace(/^\^/, '').replace(/\$$/, ''))
        .join('|');
      const htmlSignatureRegex = new RegExp(
        `(<p[^>]*>\s*(?:${signatureRegexes})\s*<\/p>|<div[^>]*>\s*(?:${signatureRegexes})\s*<\/div>)`,
        'i',
      );
      sanitizedHtml = sanitizedHtml.replace(htmlSignatureRegex, '').trim();
    }

    // Safety net: if the blockquote cut removed a much larger share of the message than
    // the text heuristics did, the cut was likely a false positive — prefer the text
    // result so future misfires leak quoted history instead of destroying content.
    //
    // Provider headers and quote prefixes were already stripped together above. Do not
    // strip again: removing the quote prefixes erased the evidence that an attribution
    // introduced an inline question followed by the author's answer.
    //
    // Quote lines the text side kept only because unattributed text follows them do not count
    // towards its length: a sign-off this parser does not recognize can fake that signal, and
    // measuring the quote it then retained rejected a correct HTML trim (alga-2026-0003353).
    // Lines kept for a stronger reason — authored evidence above our own boundary, or an
    // attribution's own run answered inline — still count, because there the text rendition is
    // the one holding the customer's content and rejecting the HTML cut is what preserves it.
    if (
      sanitizedHtml
      && (appliedHeuristics.includes('html-blockquote-trim') || appliedHeuristics.includes('html-marker-boundary'))
    ) {
      const htmlVisibleLength = htmlToVisibleText(sanitizedHtml).replace(/\s+/g, ' ').trim().length;
      const discounted = new Set(
        (providerTrim?.weakQuoteLines ?? []).map((line) => line.trim()).filter(Boolean),
      );
      const textLength = trimmedText
        .split('\n')
        .filter((line) => !discounted.has(line.trim()))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .length;
      if (textLength > 0 && htmlVisibleLength < textLength * 0.5) {
        warnings.push(
          'HTML blockquote trim removed significantly more content than text heuristics; using text result.',
        );
        appliedHeuristics.push('html-trim-rejected');
        sanitizedHtml = undefined;
      }
    }

    if (!sanitizedHtml) {
      sanitizedHtml = undefined;
    }

    // Never hand back a parse with nothing in it for mail that carried content. The consumer
    // builds the comment from this result alone (shared/services/email/inboundReplyBody.ts), and
    // the text fallback above can only restore a text part — HTML-only mail has none, so a trim
    // that swallowed the whole body (a reply delivered inside a quote, an answer below an
    // old-layout notification) would otherwise store a blank comment. An empty reply above our
    // own boundary still stays empty — whether the text part or the HTML boundary attribute is
    // what says so — and preserving too much remains the safe failure mode.
    const htmlHasContent = htmlToVisibleText(sanitizedHtml ?? '').trim().length > 0
      || hasHtmlMediaContent(sanitizedHtml ?? '');
    if (!htmlHasContent && !trimmedText && !emptyAlgaReply && !emptyHtmlBoundaryReply) {
      sanitizedHtml = originalHtml.trim() || undefined;
      if (sanitizedHtml) {
        appliedHeuristics.push('html-restore-original');
        warnings.push('Reply heuristics yielded empty body; using original HTML.');
      }
    }
  }

  if (tokens && confidence === 'low') {
    confidence = 'medium';
  }

  return {
    sanitizedText: decodeHtml(trimmedText),
    sanitizedHtml: sanitizedHtml ? decodeHtml(sanitizedHtml) : undefined,
    confidence,
    strategy,
    appliedHeuristics,
    tokens,
    warnings,
  };
}

export function getDefaultReplyParserConfig(): ReplyParserConfig {
  return { ...DEFAULT_CONFIG };
}
