/**
 * Hudu article HTML ⇄ BlockNote conversion (Phase 3, pure).
 *
 * Hudu articles are HTML; AlgaPSA in-app documents are BlockNote block arrays.
 * This module owns both directions and the sanitization that makes the round
 * trip safe.
 *
 * Pull (HTML → blocks) reuses the KB import's parser
 * (@alga-psa/jobs/handler-utils/kbImportBlocks `htmlToBlocks`), so a Hudu
 * article yields the same blocks an uploaded .html file would.
 *
 * It deliberately does NOT use the shared `convertHtmlToBlockNote`: that one
 * loads `@blocknote/server-util`, whose Tiptap/React subgraph evaluates React's
 * `createContext`. Server actions, the tenant sync and the daily auto-sync all
 * run inside Next's server (react-server) build, where that symbol does not
 * exist, so every KB pull threw "createContext is not a function" — a dynamic
 * import only postponed the crash to the first conversion, and plain-Node unit
 * tests could never see it. `htmlToBlocks` is htmlparser2-based and touches no
 * React at all (same reason markdownToBlocks exists next to it).
 *
 * Push (blocks → HTML) is a deliberate, conservative serializer rather than
 * BlockNote's own full-HTML export: the output has to survive Hudu's
 * server-side sanitizer and stay editable in Hudu's own editor, which means no
 * data-* round-trip attributes, no inline style payloads, and no custom
 * elements.
 *
 * `block_data` HAS TWO SHAPES and the push must read both. A document this sync
 * pulled is stored as a BlockNote array, but `CollaborativeEditor` rewrites the
 * column to a ProseMirror/TipTap document (`{ type: 'doc', content: [...] }`)
 * the first time the document is OPENED — persisting the conversion itself, no
 * user edit required (see CollaborativeEditor.tsx's `blockNoteJsonToProsemirrorJson`
 * branch). Reading only the array shape therefore turned "an admin looked at a
 * synced article" into an empty `<p></p>` body overwriting the customer's real
 * Hudu article on the next push, reported as a successful update. Anything this
 * module cannot read is now refused OUT LOUD (`readDocumentBlocks`) instead of
 * being serialized as an empty body.
 *
 * Detection mirrors `@alga-psa/documents` `detectBlockContentFormat`, and the
 * ProseMirror vocabulary mirrors its `blockNoteJsonToProsemirrorJson` inverse;
 * both are re-implemented here rather than imported for the same react-server
 * reason the pull parser is.
 *
 * Documented limits (see the plan's DECISIONS.md §5):
 * - Inline Hudu-hosted images keep their REMOTE URL on pull; nothing is
 *   downloaded into AlgaPSA storage.
 * - Block types with no HTML equivalent are FLATTENED to a paragraph carrying
 *   their plain text on push. Nothing is dropped; structure is.
 * - script/style/iframe/on* content is stripped in both directions.
 * - Underline (<u>) has no BlockNote style in this parser and arrives as plain
 *   text on pull; it still round-trips when the block was authored in-app.
 */

import { htmlToBlocks } from '@alga-psa/jobs/handler-utils/kbImportBlocks';

/**
 * Wall-clock cap on one article's conversion, mirroring the REST KB path's
 * API_MARKDOWN_PARSE_BUDGET_MS: an article body is third-party input, and
 * without a cap one pathological document pins the event loop for minutes —
 * here that would also stall the rest of the tenant's sync.
 */
const HUDU_ARTICLE_PARSE_BUDGET_MS = 5_000;

export interface HuduBlock {
  id?: string;
  type?: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: HuduBlock[];
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/**
 * Strip executable and embedding markup. Applied to Hudu HTML before parsing
 * AND to the HTML we generate, so neither direction can carry script content
 * between the two systems.
 */
export function sanitizeArticleHtml(html: string): string {
  return (html ?? '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<\/?(?:script|style|iframe|object|embed|form)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
    .replace(/javascript:/gi, '');
}

/** Only http(s) and protocol-relative URLs survive; anything else is dropped. */
function safeUrl(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw) || raw.startsWith('//') || raw.startsWith('/')) return raw;
  return null;
}

// ============ Pull: Hudu HTML → BlockNote blocks ============

/**
 * Parse a Hudu article body into BlockNote blocks. Hudu-hosted images keep
 * their remote URL (see the module header); an empty body yields one empty
 * paragraph so the document is editable rather than structurally empty.
 *
 * Async by contract, not by need: the parser is synchronous, but every caller
 * awaits this and the signature is what keeps a future conversion free to do
 * I/O (downloading images, say) without touching the sync cores.
 */
export async function huduHtmlToBlocks(html: string | null | undefined): Promise<HuduBlock[]> {
  const sanitized = sanitizeArticleHtml(html ?? '').trim();
  if (!sanitized) return [emptyParagraph()];
  const blocks = htmlToBlocks(sanitized, {
    maxDurationMs: HUDU_ARTICLE_PARSE_BUDGET_MS,
  }) as HuduBlock[];
  return blocks.length > 0 ? blocks : [emptyParagraph()];
}

function emptyParagraph(): HuduBlock {
  return {
    type: 'paragraph',
    props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
    content: [],
  };
}

// ============ Push: BlockNote blocks → Hudu HTML ============

function renderInline(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return escapeHtml(content);
  if (Array.isArray(content)) return content.map(renderInline).join('');

  const item = content as Record<string, unknown>;
  if (item.type === 'link') {
    const href = safeUrl(item.href);
    const inner = renderInline(item.content);
    return href ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner;
  }
  if (typeof item.text === 'string') {
    let text = escapeHtml(item.text);
    const styles = (item.styles ?? {}) as Record<string, unknown>;
    if (styles.code === true) text = `<code>${text}</code>`;
    if (styles.bold === true) text = `<strong>${text}</strong>`;
    if (styles.italic === true) text = `<em>${text}</em>`;
    if (styles.underline === true) text = `<u>${text}</u>`;
    if (styles.strike === true) text = `<s>${text}</s>`;
    // Both link shapes have to serialize to an anchor. A block authored in the
    // app editor carries a `{ type: 'link' }` inline node (handled above);
    // kbImportBlocks — the parser the pull uses, and the KB file import before
    // it — records a link as an inline STYLE instead. Missing this case turned
    // every pulled link into bare text on the way back to Hudu.
    const linkHref = safeUrl((styles.link as { href?: unknown } | undefined)?.href);
    if (linkHref) text = `<a href="${escapeHtml(linkHref)}">${text}</a>`;
    return text;
  }
  if (item.content !== undefined) return renderInline(item.content);
  return '';
}

/** Plain text of a block's inline content — the flattening fallback's payload. */
export function blockPlainText(block: HuduBlock): string {
  const walk = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(walk).join('');
    const item = value as Record<string, unknown>;
    if (typeof item.text === 'string') return item.text;
    if (item.content !== undefined) return walk(item.content);
    if (item.rows !== undefined) return walk(item.rows);
    if (item.cells !== undefined) return walk(item.cells);
    return '';
  };
  return walk(block.content).trim();
}

const LIST_TYPES = new Set(['bulletListItem', 'numberedListItem', 'checkListItem']);

function renderTable(block: HuduBlock): string {
  const rows = (block.content as { rows?: Array<{ cells?: unknown[] }> } | undefined)?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const body = rows
    .map((row) => {
      const cells = Array.isArray(row?.cells) ? row.cells : [];
      return `<tr>${cells.map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`;
    })
    .join('');
  return `<table><tbody>${body}</tbody></table>`;
}

function renderBlock(block: HuduBlock): string {
  const children = Array.isArray(block.children) ? blocksToHtmlFragments(block.children) : '';
  const inline = renderInline(block.content);

  switch (block.type) {
    case 'paragraph':
      return `<p>${inline || '&nbsp;'}</p>${children}`;
    case 'heading': {
      const level = Number((block.props as { level?: unknown } | undefined)?.level ?? 1);
      const tag = level >= 1 && level <= 6 ? `h${Math.floor(level)}` : 'h1';
      return `<${tag}>${inline}</${tag}>${children}`;
    }
    case 'codeBlock':
      return `<pre><code>${escapeHtml(blockPlainText(block))}</code></pre>${children}`;
    case 'quote':
      return `<blockquote><p>${inline}</p></blockquote>${children}`;
    case 'image': {
      const url = safeUrl((block.props as { url?: unknown } | undefined)?.url);
      const caption = String((block.props as { caption?: unknown } | undefined)?.caption ?? '');
      if (!url) return '';
      return `<p><img src="${escapeHtml(url)}" alt="${escapeHtml(caption)}" /></p>${children}`;
    }
    case 'table':
      return `${renderTable(block)}${children}`;
    case 'divider':
    case 'horizontalRule':
      return `<hr />${children}`;
    default: {
      // FLATTENING FALLBACK: unknown/unexportable block ⇒ paragraph of its text.
      const text = blockPlainText(block);
      if (!text && !children) return '';
      return `${text ? `<p>${escapeHtml(text)}</p>` : ''}${children}`;
    }
  }
}

/** Render a run of sibling blocks, grouping consecutive list items into one list. */
function blocksToHtmlFragments(blocks: HuduBlock[]): string {
  const out: string[] = [];
  let index = 0;

  while (index < blocks.length) {
    const block = blocks[index];
    const type = block?.type ?? '';

    if (LIST_TYPES.has(type)) {
      const items: string[] = [];
      const tag = type === 'numberedListItem' ? 'ol' : 'ul';
      while (index < blocks.length && blocks[index]?.type === type) {
        const item = blocks[index];
        const marker =
          type === 'checkListItem'
            ? (item.props as { checked?: unknown } | undefined)?.checked === true
              ? '[x] '
              : '[ ] '
            : '';
        const nested = Array.isArray(item.children) ? blocksToHtmlFragments(item.children) : '';
        items.push(`<li>${marker}${renderInline(item.content)}${nested}</li>`);
        index += 1;
      }
      out.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    out.push(renderBlock(block));
    index += 1;
  }

  return out.join('');
}

/**
 * Serialize BlockNote blocks into the HTML Hudu stores for an article. Always
 * returns a non-empty body: Hudu rejects a blank `content` on create.
 */
export function blocksToHuduHtml(blocks: unknown): string {
  const list = Array.isArray(blocks) ? (blocks as HuduBlock[]) : [];
  const html = sanitizeArticleHtml(blocksToHtmlFragments(list)).trim();
  return html || '<p></p>';
}

// ============ ProseMirror (editor shape) → BlockNote blocks ============

/** Legacy snake_case node types, same map `normalizeProsemirrorJson` applies. */
const LEGACY_PM_TYPES: Record<string, string> = {
  bullet_list: 'bulletList',
  ordered_list: 'orderedList',
  list_item: 'listItem',
  code_block: 'codeBlock',
  hard_break: 'hardBreak',
  horizontal_rule: 'horizontalRule',
  block_quote: 'blockquote',
  table_row: 'tableRow',
  table_cell: 'tableCell',
  table_header: 'tableHeader',
};

const PM_MARK_STYLES: Record<string, string> = {
  bold: 'bold',
  strong: 'bold',
  italic: 'italic',
  em: 'italic',
  underline: 'underline',
  strike: 'strike',
  strikethrough: 'strike',
  s: 'strike',
  code: 'code',
};

interface PmNode {
  type?: unknown;
  attrs?: Record<string, unknown>;
  content?: unknown;
  text?: unknown;
  marks?: unknown;
}

function pmType(node: unknown): string {
  const raw = String((node as PmNode | null)?.type ?? '');
  return LEGACY_PM_TYPES[raw] ?? raw;
}

function pmChildren(node: unknown): PmNode[] {
  const content = (node as PmNode | null)?.content;
  return Array.isArray(content) ? (content as PmNode[]) : [];
}

/** ProseMirror marks → the BlockNote `styles` bag the serializer reads. */
function marksToStyles(marks: unknown): Record<string, unknown> {
  const styles: Record<string, unknown> = {};
  if (!Array.isArray(marks)) return styles;
  for (const mark of marks) {
    const type = String((mark as PmNode | null)?.type ?? '');
    const attrs = ((mark as PmNode | null)?.attrs ?? {}) as Record<string, unknown>;
    if (type === 'link') {
      const href = safeUrl(attrs.href);
      if (href) styles.link = { href };
      continue;
    }
    const style = PM_MARK_STYLES[type];
    if (style) styles[style] = true;
  }
  return styles;
}

/** ProseMirror inline content → BlockNote inline content. */
function pmInlineContent(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [];
  const out: unknown[] = [];
  for (const node of content) {
    const type = pmType(node);
    if (type === 'hardBreak') {
      out.push({ type: 'text', text: '\n', styles: {} });
      continue;
    }
    if (type === 'mention') {
      const attrs = ((node as PmNode).attrs ?? {}) as Record<string, unknown>;
      const label = attrs.label ?? attrs.displayName ?? attrs.username ?? attrs.id ?? 'mention';
      out.push({ type: 'text', text: `@${String(label)}`, styles: {} });
      continue;
    }
    const text = (node as PmNode)?.text;
    if (typeof text === 'string') {
      out.push({ type: 'text', text, styles: marksToStyles((node as PmNode).marks) });
      continue;
    }
    // Any other wrapper (an inline node with children) contributes its own
    // inline content rather than disappearing.
    out.push(...pmInlineContent((node as PmNode)?.content));
  }
  return out;
}

/** All inline content beneath a node — used for table cells and blockquotes. */
function pmInlineDeep(node: unknown): unknown[] {
  const own = pmInlineContent((node as PmNode)?.content);
  if (own.length > 0) return own;
  return pmChildren(node).flatMap((child) => pmInlineDeep(child));
}

function pmPlainText(node: unknown): string {
  const walk = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(walk).join('');
    const item = value as PmNode;
    if (typeof item.text === 'string') return item.text;
    return walk(item.content);
  };
  return walk(node).trim();
}

function pmListItems(node: PmNode, itemType: string): HuduBlock[] {
  const items: HuduBlock[] = [];
  for (const entry of pmChildren(node)) {
    if (pmType(entry) !== 'listItem') {
      items.push(...pmNodeToBlocks(entry));
      continue;
    }
    // A listItem is paragraph(s) plus any nested list. The first paragraph is
    // the item's own text; everything after it becomes a child block.
    let inline: unknown[] = [];
    let tookText = false;
    const children: HuduBlock[] = [];
    for (const child of pmChildren(entry)) {
      if (!tookText && pmType(child) === 'paragraph') {
        inline = pmInlineContent(child.content);
        tookText = true;
        continue;
      }
      children.push(...pmNodeToBlocks(child));
    }
    items.push({
      type: itemType,
      content: inline,
      ...(children.length > 0 ? { children } : {}),
    });
  }
  return items;
}

function pmNodeToBlocks(node: PmNode): HuduBlock[] {
  switch (pmType(node)) {
    case 'paragraph':
      return [{ type: 'paragraph', content: pmInlineContent(node.content) }];
    case 'heading': {
      const raw = Number((node.attrs ?? {}).level ?? 1);
      const level = Number.isFinite(raw) && raw >= 1 && raw <= 6 ? Math.floor(raw) : 1;
      return [{ type: 'heading', props: { level }, content: pmInlineContent(node.content) }];
    }
    case 'bulletList':
      return pmListItems(node, 'bulletListItem');
    case 'orderedList':
      return pmListItems(node, 'numberedListItem');
    case 'codeBlock':
      return [{ type: 'codeBlock', content: [{ type: 'text', text: pmPlainText(node), styles: {} }] }];
    case 'blockquote': {
      // The serializer renders one <blockquote><p> per quote block, so each
      // paragraph inside the quote becomes its own quote block.
      const paragraphs = pmChildren(node).filter((child) => pmType(child) === 'paragraph');
      if (paragraphs.length === 0) return [{ type: 'quote', content: pmInlineDeep(node) }];
      return paragraphs.map((child) => ({ type: 'quote', content: pmInlineContent(child.content) }));
    }
    case 'horizontalRule':
      return [{ type: 'horizontalRule' }];
    case 'image': {
      const attrs = (node.attrs ?? {}) as Record<string, unknown>;
      const url = attrs.src ?? attrs.url;
      const caption = attrs.alt ?? attrs.title ?? '';
      return [{ type: 'image', props: { url, caption: String(caption ?? '') } }];
    }
    case 'table': {
      const rows = pmChildren(node)
        .filter((row) => pmType(row) === 'tableRow')
        .map((row) => ({ cells: pmChildren(row).map((cell) => pmInlineDeep(cell)) }));
      return rows.length > 0 ? [{ type: 'table', content: { rows } }] : [];
    }
    case 'hardBreak':
      return [];
    default: {
      // Never drop an unrecognized node: degrade it to a paragraph of its text,
      // the same contract the blocks→HTML fallback keeps.
      const text = pmPlainText(node);
      const nested = pmChildren(node).flatMap((child) => pmNodeToBlocks(child));
      if (!text && nested.length === 0) return [];
      if (nested.length > 0) return nested;
      return [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }];
    }
  }
}

/**
 * Convert the editor's ProseMirror document into the BlockNote blocks the
 * serializer renders.
 *
 * Checklist fidelity is a known, content-preserving limit: the BlockNote→
 * ProseMirror direction encodes a `checkListItem` as a bullet whose text starts
 * with "[x] "/"[ ] ", so coming back it stays a bullet carrying that literal
 * marker rather than becoming a checkbox again.
 */
export function proseMirrorToBlocks(doc: unknown): HuduBlock[] {
  return pmChildren(doc).flatMap((node) => pmNodeToBlocks(node));
}

// ============ Reading the block_data column ============

export type DocumentBodyRead =
  | { ok: true; blocks: HuduBlock[] }
  | { ok: false; reason: 'unreadable' };

/**
 * Read the `block_data` column (JSON text or jsonb) in either stored shape.
 *
 * Returns `ok: false` when the column holds something neither shape explains.
 * The push MUST NOT turn that into an empty body: a blank `content` would
 * replace the customer's real Hudu article with `<p></p>`, which cannot be
 * undone from AlgaPSA. A genuinely empty document (null column, empty array,
 * empty doc) is readable and yields no blocks.
 */
export function readDocumentBlocks(blockData: unknown): DocumentBodyRead {
  if (blockData === null || blockData === undefined) return { ok: true, blocks: [] };

  if (typeof blockData === 'string') {
    const trimmed = blockData.trim();
    if (!trimmed) return { ok: true, blocks: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    return readDocumentBlocks(parsed);
  }

  if (Array.isArray(blockData)) return { ok: true, blocks: blockData as HuduBlock[] };

  if (typeof blockData === 'object') {
    const doc = blockData as PmNode;
    if (String(doc.type ?? '') === 'doc') {
      return { ok: true, blocks: proseMirrorToBlocks(doc) };
    }
  }

  return { ok: false, reason: 'unreadable' };
}

/**
 * Blocks for a `block_data` column, with an unreadable column flattened to no
 * blocks. Callers that must not write an empty body use `readDocumentBlocks`.
 */
export function parseBlockData(blockData: unknown): HuduBlock[] {
  const read = readDocumentBlocks(blockData);
  return read.ok ? read.blocks : [];
}

/**
 * Does an article body carry anything a reader would see? Used to refuse a
 * push that would blank a real Hudu article.
 */
export function huduArticleHasBody(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  const stripped = sanitizeArticleHtml(content)
    .replace(/<(img|br|hr|table|td|th)\b[^>]*>/gi, ' x ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, '');
  return stripped.length > 0;
}
