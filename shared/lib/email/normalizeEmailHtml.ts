import { sanitizeEmailHtml } from './sanitizeEmailHtml';

/**
 * Width of the stock email card's content area: the 600px card minus its 32px
 * side padding. Nothing rendered inside a notification may need more.
 */
export const EMAIL_CONTENT_WIDTH_PX = 536;

const WRAPPER_ATTRIBUTE = 'data-alga-email-safe';
const WRAP = 'overflow-wrap:anywhere;word-break:break-word;';

type StyleMap = Map<string, string>;

function parseStyle(style: string | null): StyleMap {
  const map: StyleMap = new Map();
  for (const declaration of (style ?? '').split(';')) {
    const index = declaration.indexOf(':');
    if (index < 1) continue;
    map.set(declaration.slice(0, index).trim().toLowerCase(), declaration.slice(index + 1).trim());
  }
  return map;
}

/** Merge declarations over an element's inline style; ours win. `null` removes a property. */
function applyStyle(element: Element, declarations: Record<string, string | null>): void {
  const map = parseStyle(element.getAttribute('style'));
  for (const [property, value] of Object.entries(declarations)) {
    if (value === null) map.delete(property);
    else map.set(property, value);
  }
  const style = [...map].map(([property, value]) => `${property}:${value}`).join(';');
  if (style) element.setAttribute('style', `${style};`);
  else element.removeAttribute('style');
}

function pixelValue(value: string | null | undefined): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(value ?? '');
  return match ? Number(match[1]) : null;
}

function declaredWidth(element: Element): number | null {
  const attribute = pixelValue(element.getAttribute('width'));
  if (attribute !== null) return attribute;
  const style = parseStyle(element.getAttribute('style')).get('width');
  return style && /px\s*$/i.test(style) ? pixelValue(style) : null;
}

function normalizeImage(img: Element): void {
  const width = declaredWidth(img);
  if (width !== null && width > EMAIL_CONTENT_WIDTH_PX) {
    // A fixed pixel width the card cannot hold; drop the height too or Outlook distorts the picture.
    img.removeAttribute('width');
    img.removeAttribute('height');
    applyStyle(img, { width: null, 'min-width': null });
  }
  applyStyle(img, { 'max-width': '100%', height: 'auto' });
}

function normalizeTable(table: Element): void {
  table.removeAttribute('width');
  applyStyle(table, {
    width: '100%',
    'max-width': '100%',
    'min-width': null,
    'table-layout': 'fixed',
  });
  for (const cell of Array.from(table.querySelectorAll('td, th')).filter((c) => c.closest('table') === table)) {
    cell.removeAttribute('width');
    applyStyle(cell, { width: null, 'min-width': null, 'word-break': 'break-word', 'overflow-wrap': 'anywhere' });
  }
}

function normalizePre(pre: Element): void {
  applyStyle(pre, {
    'white-space': 'pre-wrap',
    'word-break': 'break-word',
    'overflow-wrap': 'anywhere',
    'max-width': '100%',
    'box-sizing': 'border-box',
  });
}

/** Strip comments (conditional comments included) from a tree. */
function removeComments(root: Node, document: Document): void {
  const walker = document.createTreeWalker(root, 128 /* NodeFilter.SHOW_COMMENT */);
  const comments: Node[] = [];
  while (walker.nextNode()) comments.push(walker.currentNode);
  comments.forEach((comment) => comment.parentNode?.removeChild(comment));
}

/**
 * Make a rich-text value safe to drop into the stock 600px email card.
 *
 * The security boundary is `sanitizeEmailHtml`, which runs first; this adds no
 * second sanitiser. The layout rules afterwards only remove markup
 * (`<style>`, `<head>`, `<script>`, comments) and write fixed inline styles.
 *
 *  - `<style>`, `<head>`, `<script>`, conditional comments: removed.
 *  - tables: `width:100%`, `table-layout:fixed`, wrapping cells.
 *  - `<pre>`: `white-space:pre-wrap` and wrapping.
 *  - long tokens: `overflow-wrap:anywhere` on a wrapper and on block text.
 *  - `<img>`: `max-width:100%; height:auto`; fixed widths over the card are dropped.
 *
 * Idempotent. Resolves to the sanitised-and-normalised HTML.
 */
export async function normalizeEmailHtml(html: string): Promise<string> {
  const sanitized = (await sanitizeEmailHtml(html)) ?? '';
  if (!sanitized) return '';

  const { JSDOM } = await import('jsdom');
  const { document } = new JSDOM(`<!DOCTYPE html><body><div id="alga-root">${sanitized}</div>`).window;
  const root = document.getElementById('alga-root')!;

  removeComments(root, document);
  root.querySelectorAll('style, head, script, link, meta, title, base, noscript').forEach((node) => node.remove());

  // Fixed pixel widths on any other box (div, p, td...) become a ceiling the card can hold.
  root.querySelectorAll('*').forEach((element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === 'img' || tag === 'table') return;
    const width = declaredWidth(element);
    if (width !== null && width > EMAIL_CONTENT_WIDTH_PX) {
      element.removeAttribute('width');
      applyStyle(element, { width: null, 'min-width': null, 'max-width': '100%' });
    }
  });

  root.querySelectorAll('table').forEach(normalizeTable);
  root.querySelectorAll('pre').forEach(normalizePre);
  root.querySelectorAll('img').forEach(normalizeImage);
  root.querySelectorAll('p, li, a, h1, h2, h3, h4, h5, h6, blockquote, figcaption').forEach((element) =>
    applyStyle(element, { 'overflow-wrap': 'anywhere', 'word-break': 'break-word' })
  );

  // Already normalised: its single wrapper is ours, so do not nest another.
  const only = root.children.length === 1 && root.childNodes.length === 1 ? root.children[0] : null;
  if (only?.hasAttribute(WRAPPER_ATTRIBUTE)) return root.innerHTML;
  return `<div ${WRAPPER_ATTRIBUTE}="1" style="max-width:100%;${WRAP}">${root.innerHTML}</div>`;
}
