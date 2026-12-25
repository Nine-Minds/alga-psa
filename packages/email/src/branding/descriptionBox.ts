/**
 * The Description box of the ticket emails prints the sanitised HTML rendition
 * of the description, `ticket.descriptionHtml`. The rows shipped before
 * alga-2026-0003457 printed `ticket.description`, the Markdown-flavoured text
 * rendition that belongs in the text/plain part, so a reader saw Markdown source
 * (`![](...)`, `**bold**`, `[text](url)`) in the HTML body.
 *
 * A tenant row the branding tool wrote before that correction still names the
 * text rendition, so it no longer equals the branded system template and would
 * read as a hand edit — which would freeze the Markdown body in place, because
 * an apply leaves a customized row alone unless the tenant ticks it.
 * `normalizeDescriptionVariable` is the classifier's normalization, like
 * `normalizeChangesBox`: the stock box reads the same whichever rendition it
 * names, so the tool's own rows stay `branded` and the next apply rewrites them
 * with the corrected template.
 *
 * Only the variable inside the stock box is normalized — not the box, its label
 * or a description printed anywhere else — so a box a tenant reworded or
 * restructured still differs and is still reported as their edit.
 */

const COLOR = String.raw`(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\([^)]*\))`;

/** The stock box's value row, naming either rendition. */
const DESCRIPTION_BOX_VALUE = new RegExp(
  String.raw`(<div style="color:${COLOR};line-height:1\.5;">)\{\{\{ticket\.description(?:Html)?\}\}\}(</div>)`,
  'g',
);

/** Collapses the rendition the stock Description box names to one marker. */
export function normalizeDescriptionVariable(html: string): string {
  if (!html || !html.includes('{{{ticket.description')) return html;
  return html.replace(DESCRIPTION_BOX_VALUE, '$1<!--description-box-->$2');
}
