/**
 * Which body an inbound email is stored from.
 *
 * Shared by the in-app inbound processor and the workflow email actions so both
 * seams make the same decision: a successful parse owns the stored body. When the
 * reply parser's safety net rejects its own HTML trim it returns `sanitizedHtml:
 * undefined` and the text result, and reviving the raw body there stores every
 * level of quoted history the parser had just removed (alga-2026-0003353).
 *
 * Pure string handling only — no database or BlockNote dependency — so action
 * registries can import it without pulling the inbound processor along.
 */
import { hasHtmlMediaContent, htmlToVisibleText } from '../../lib/email/replyParser';

/** The text/html pair of an inbound message body. */
export interface InboundEmailBodyParts {
  text?: string;
  html?: string;
}

/** Markers our own notifications add, which carry no reply content of their own. */
export function stripAutomatedReplyMarkers(text: string): string {
  return text
    .replace(/\\?\[ALGA-REPLY-TOKEN[^\]\n\r]*(?:\])?/gi, ' ')
    .replace(/ALGA-REPLY-TOKEN:[^\n\r]*/gi, ' ')
    .replace(/ALGA-(?:TICKET|PROJECT|COMMENT|THREAD)-ID:[^\n\r]*/gi, ' ')
    .replace(/---\s*Please reply above this line\s*---/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Body a comment is built from. A successful parse owns the result: an undefined
 * `sanitizedHtml` means the parser's safety net rejected its own HTML trim, so the
 * comment must come from `sanitizedText`. The raw body stays the fallback only when
 * parsing threw and there is no parse result at all.
 */
export function replyBodyForComment(
  parsedEmail: any,
  body: InboundEmailBodyParts | undefined,
): InboundEmailBodyParts {
  if (parsedEmail) {
    return { html: parsedEmail.sanitizedHtml, text: parsedEmail.sanitizedText };
  }
  return { html: body?.html, text: body?.text };
}

/**
 * The parse's own judgements, wherever the caller's shape carries them. The in-app processor
 * passes the parse result itself; the v2 workflow's `email.parseBody` node hands on a projection
 * that also copies them into `metadata.parser.heuristics`, and a workflow suspended before this
 * fix shipped resumes with only that copy. Reading one place left the workflow gate blind
 * (alga-2026-0003353).
 */
function appliedHeuristicsOf(parsedEmail: any): string[] {
  const direct = parsedEmail?.appliedHeuristics;
  if (Array.isArray(direct)) return direct;
  const viaMetadata = parsedEmail?.metadata?.parser?.heuristics;
  return Array.isArray(viaMetadata) ? viaMetadata : [];
}

/**
 * Did the parse find nothing but a sign-off above the Alga boundary, with every image inside
 * that sign-off? Those images belong to the signature — a logo, a tracking pixel, an image
 * Outlook re-attached from the quoted thread — so they are not a reply of their own. A
 * screenshot above the sign-off does not set this flag (alga-2026-0003353).
 */
function isSignatureOnlyAlgaReply(parsedEmail: any): boolean {
  return appliedHeuristicsOf(parsedEmail).includes('empty-alga-reply-signature-only');
}

export function hasSubstantiveReplyContent(
  parsedEmail: any,
  body: InboundEmailBodyParts | undefined,
): boolean {
  // A multipart reply can have authored media only in its HTML part, while the
  // text part contains nothing but stripped history. Only inspect the selected
  // body: rejected/absent parsed HTML must never revive media from raw history.
  const html = replyBodyForComment(parsedEmail, body).html ?? '';
  if (hasHtmlMediaContent(html) && !isSignatureOnlyAlgaReply(parsedEmail)) return true;

  const candidateText =
    parsedEmail?.sanitizedText ??
    parsedEmail?.text ??
    body?.text ??
    '';

  if (String(candidateText).trim()) return stripAutomatedReplyMarkers(String(candidateText)).length > 0;
  // HTML-only mail has no sanitizedText in the reply parser. Use its existing
  // HTML text projection, without reviving quoted HTML when a text part exists.
  if (body?.text?.trim()) return false;
  return stripAutomatedReplyMarkers(htmlToVisibleText(html)).length > 0;
}

/**
 * Body to store, with nothing-was-written collapsed to an empty body.
 *
 * The in-app processor skips a token-only email outright before it reaches a
 * comment; the workflow definition has no such step, so its actions apply the same
 * judgement here. An empty `sanitizedText` from a successful parse is the parser's
 * signal that the reply held no text above the Alga boundary. Preserved HTML
 * media still counts as a reply; retained HTML text alone must not override it.
 */
export function substantiveReplyBody(
  parsedEmail: any,
  body: InboundEmailBodyParts | undefined,
): InboundEmailBodyParts {
  return hasSubstantiveReplyContent(parsedEmail, body) ? replyBodyForComment(parsedEmail, body) : {};
}
