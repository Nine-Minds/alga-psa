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

/** Parse the `block_data` column, which stores either JSON text or jsonb. */
export function parseBlockData(blockData: unknown): HuduBlock[] {
  if (Array.isArray(blockData)) return blockData as HuduBlock[];
  if (typeof blockData === 'string') {
    try {
      const parsed = JSON.parse(blockData);
      return Array.isArray(parsed) ? (parsed as HuduBlock[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}
