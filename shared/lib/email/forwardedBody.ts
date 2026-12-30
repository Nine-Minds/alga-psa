import { FORWARD_MARKER, classifyForwardedHeaderField, parseForwardedHeaderBlock } from './forwardedMessage';
import { findForwardBoundary, findHtmlForwardContainerOffset, htmlToVisibleText } from './replyParser';

/**
 * Body a NEW ticket is created from when the email is a forward.
 *
 * Pure: no I/O. The caller decides `archiveConfirmed` (the raw MIME will be stored as the
 * `original_email` artifact); without it nothing is trimmed, because the chain would be lost.
 *
 *  A: an authored note sits above the forward -> the note only.
 *  B: bare forward -> attribution line + the first forwarded message only.
 *  C: anything uncertain -> unchanged (caller keeps today's body); `forward-extract-fallback`.
 *     Includes a bare From/Sent/To/Subject envelope below authored text with no marker, rule or
 *     recognised HTML container: it may be pasted evidence with the sender's words below it.
 *     A mail with no forward evidence at all is also C, with no warning: nothing to extract.
 */
export type ForwardBodyMode = 'A' | 'B' | 'C';

export interface ForwardedBodyInput {
  text?: string;
  html?: string;
  archiveConfirmed: boolean;
}

export interface ForwardedBodyResult {
  text?: string;
  html?: string;
  mode: ForwardBodyMode;
  warnings: string[];
}

export const FORWARD_EXTRACT_FALLBACK = 'forward-extract-fallback';

const SEPARATOR_LINE = /^(?:_{3,}|-{3,}|={3,}|\*{3,})$/;
const SIGNATURE_DELIMITER = /^(?:--\s*|_{2,}|sent from my .*|get outlook for .*)$/i;
const SIGN_OFF = /^(?:thanks|thank you|best|best regards|kind regards|regards|cheers)[,!.]?$/i;
const QUOTE_ATTRIBUTION = /^on .{5,200}wrote:?$/i;
/** A sign-off only starts a signature when a short name/contact block follows it. */
const SIGN_OFF_MAX_TRAILING_LINES = 3;
const SIGN_OFF_MAX_LINE_LENGTH = 40;

function looksLikeSignatureBlock(trailing: string[]): boolean {
  const nonEmpty = trailing.map((l) => l.trim()).filter(Boolean);
  return (
    nonEmpty.length <= SIGN_OFF_MAX_TRAILING_LINES &&
    nonEmpty.every((l) => l.length < SIGN_OFF_MAX_LINE_LENGTH && !/[.!?:;]$/.test(l))
  );
}

/** htmlToVisibleText leaves named entities such as &lt; undecoded; the text we store must not. */
function decodeBasicEntities(value: string): string {
  return value.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&amp;/gi, '&');
}

function fallback(input: ForwardedBodyInput, warnings: string[]): ForwardedBodyResult {
  return { text: input.text, html: input.html, mode: 'C', warnings: [...warnings, FORWARD_EXTRACT_FALLBACK] };
}

function unchanged(input: ForwardedBodyInput): ForwardedBodyResult {
  return { text: input.text, html: input.html, mode: 'C', warnings: [] };
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && (!lines[end - 1].trim() || SEPARATOR_LINE.test(lines[end - 1].trim()))) end -= 1;
  return lines.slice(start, end);
}

/** Cut at the first signature delimiter, quote, or deeper forward in a message's lines. */
function firstMessageOnly(lines: string[]): string[] {
  const deeper = findForwardBoundary(lines);
  let cut = deeper ? deeper.index : lines.length;
  for (let i = 0; i < cut; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('>') || QUOTE_ATTRIBUTION.test(line) || SIGNATURE_DELIMITER.test(line)) {
      cut = i;
      break;
    }
    if (SIGN_OFF.test(line) && looksLikeSignatureBlock(lines.slice(i + 1, cut))) {
      cut = i;
      break;
    }
  }
  return lines.slice(0, cut);
}

function attributionLine(fields: { from?: string; sent?: string; subject?: string }): string {
  return [
    fields.from && `From: ${fields.from}`,
    fields.sent && `Sent: ${fields.sent}`,
    fields.subject && `Subject: ${fields.subject}`,
  ].filter(Boolean).join(' · ');
}

function htmlLooksForwarded(html: string): boolean {
  return /forwarded message|begin forwarded message|original message|divRplyFwdMsg|<b>\s*from:\s*<\/b>/i.test(html);
}

export function extractNewTicketBody(input: ForwardedBodyInput): ForwardedBodyResult {
  const rawText = input.text ?? '';
  const rawHtml = input.html ?? '';
  const sourceText = rawText.trim() ? rawText : rawHtml.trim() ? decodeBasicEntities(htmlToVisibleText(rawHtml)) : '';

  if (!sourceText.trim()) return fallback(input, []);

  const lines = sourceText.replace(/\r\n?/g, '\n').split('\n');
  const boundary = findForwardBoundary(lines);

  if (!boundary) {
    // Forward evidence in the HTML that the text could not confirm is ambiguous, not absent.
    const htmlOnlyHint = rawHtml && (findHtmlForwardContainerOffset(rawHtml) !== null || htmlLooksForwarded(rawHtml));
    const hasForwardHint = lines.some((l) => FORWARD_MARKER.test(l.trim()));
    return htmlOnlyHint || hasForwardHint ? fallback(input, []) : unchanged(input);
  }

  if (!input.archiveConfirmed) return fallback(input, ['forward-archive-unconfirmed']);

  const above = trimBlankEdges(lines.slice(0, boundary.index));
  // Drop the forwarder's own signature below the note, but never the whole note.
  const trimmedNote = trimBlankEdges(firstMessageOnly(above));
  const noteLines = trimmedNote.length ? trimmedNote : above;
  const note = noteLines.join('\n').trim();

  if (note) {
    // A bare envelope under authored text, with no marker, rule or recognised HTML forward
    // container, may be evidence pasted into a new mail with more instructions below it.
    // Trimming there would drop the sender's own words, so keep today's body.
    const htmlContainer = rawHtml ? findHtmlForwardContainerOffset(rawHtml) : null;
    if (!boundary.separated && htmlContainer === null) {
      return fallback(input, ['forward-envelope-unseparated']);
    }

    // Mode A. Cut the HTML only at a container we recognise; otherwise derive it from the text.
    const warnings: string[] = [];
    let html: string | undefined;
    const offset = htmlContainer;
    if (offset !== null && offset > 0) {
      const cut = rawHtml.slice(0, offset);
      const visible = htmlToVisibleText(cut).split('\n').map((l) => l.trim()).filter(Boolean);
      const leaked = visible.some((l) => FORWARD_MARKER.test(l) || classifyForwardedHeaderField(l) === 'from');
      if (visible.length && !leaked) html = cut;
    }
    if (rawHtml && html === undefined) warnings.push('forward-html-derived-from-text');
    return { text: note, html, mode: 'A', warnings };
  }

  // Mode B: bare forward. Needs a coherent envelope to attribute the first message.
  if (boundary.headerIndex === null) return fallback(input, []);
  const block = parseForwardedHeaderBlock(lines, boundary.headerIndex);
  if (!block) return fallback(input, []);

  // The body starts where the envelope ends, not at the next blank line: Outlook often runs the
  // first paragraph straight on from Subject:, and skipping to a blank line would drop it.
  const bodyStart = block.endIndex;
  const body = trimBlankEdges(firstMessageOnly(lines.slice(bodyStart))).join('\n').trim();
  if (!body) return fallback(input, []);

  const attribution = attributionLine({ from: block.fields.from, sent: block.date, subject: block.subject });
  return { text: `${attribution}\n\n${body}`, html: undefined, mode: 'B', warnings: [] };
}
