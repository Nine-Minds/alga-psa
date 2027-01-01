/**
 * Shared Description-box override for the ticket email templates.
 *
 * `formatBlockNoteContent` renders a description twice: `ticket.description` is
 * Markdown-flavoured (links as `[text](url)`, bold as `**bold**`, images as
 * `![](...)`) and belongs in the text/plain part, while `ticket.descriptionHtml`
 * is the sanitised HTML rendition an HTML body must use. A template whose HTML
 * body prints `ticket.description` shows Markdown source to the reader
 * (alga-2026-0003457).
 *
 * A template's COPY stays text-based on purpose — ticketBoardCreated and
 * ticketBoardStatusEntered read it for their text parts — so the HTML body is
 * built from copy passed through here.
 */

const DESCRIPTION_HTML_VAR = '{{{ticket.descriptionHtml}}}';
const DESCRIPTION_TEXT_VAR = '{{{ticket.description}}}';

/** One language's copy with the Description box switched to the HTML rendition. */
function htmlBodyCopy(copy) {
  return { ...copy, descriptionVar: DESCRIPTION_HTML_VAR };
}

module.exports = { DESCRIPTION_HTML_VAR, DESCRIPTION_TEXT_VAR, htmlBodyCopy };
