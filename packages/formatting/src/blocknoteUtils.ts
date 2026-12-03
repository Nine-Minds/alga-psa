import type { Block, PartialBlock } from '@blocknote/core';
import { splitEmbeddedNewlineBlocks } from './normalizeBlocks';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ALLOWED_URL_SCHEMES = new Set(['http', 'https', 'mailto']);
// Strip C0/C1 control characters (including tab, newline and NUL) before
// evaluating a URL so `java\tscript:` and `JaVaScRiPt:` are normalized.
const URL_CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g;
const URL_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function sanitizeUrl(raw: unknown, options: { allowData?: boolean } = {}): string | null {
  if (raw === null || raw === undefined) return null;
  const normalized = String(raw).replace(URL_CONTROL_CHARACTERS, '').trim();
  if (!normalized) return null;

  // Protocol-relative URLs resolve against the page's scheme and are rejected.
  if (normalized.startsWith('//')) return null;

  const schemeMatch = normalized.match(URL_SCHEME_PATTERN);
  // No scheme: a relative path, root-relative path or fragment. Preserve it.
  if (!schemeMatch) return normalized;

  const scheme = schemeMatch[1].toLowerCase();
  if (ALLOWED_URL_SCHEMES.has(scheme)) return normalized;
  if (options.allowData && scheme === 'data') return normalized;
  return null;
}

/**
 * Returns a safe href (http, https, mailto, or a scheme-less relative/fragment
 * reference) or `null` when the value uses an unsupported scheme.
 *
 * This helper (and the converter hardening around it) is shared: tickets,
 * documents and quote PDFs all render BlockNote through this module, so a
 * scheme rejected here is neutralized everywhere, not only in quotes.
 */
export function sanitizeHref(raw: unknown): string | null {
  return sanitizeUrl(raw);
}

/**
 * Returns a safe image src. Extends {@link sanitizeHref} to permit `data:` URIs.
 */
export function sanitizeImageSrc(raw: unknown): string | null {
  return sanitizeUrl(raw, { allowData: true });
}

const TEXT_ALIGNMENTS = new Set(['left', 'center', 'right', 'justify']);

function sanitizeTextAlignment(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return TEXT_ALIGNMENTS.has(normalized) ? normalized : null;
}

// Debug sentinel strings returned by the conversion helpers when they can't
// extract anything meaningful from the input. We never want these surfaced to
// end users (e.g. in email bodies) — treat their presence as "effectively
// empty" and let callers render their own fallback.
const DEBUG_SENTINELS = [
  '[No content]',
  '[Invalid content format]',
  '[Invalid content format - not an array]',
  '[Content could not be converted to markdown]',
];

function stripDebugSentinels(value: string): string {
  let result = value;
  for (const sentinel of DEBUG_SENTINELS) {
    result = result.split(sentinel).join('');
  }
  return result;
}

function isEffectivelyEmpty(html: string, text: string): boolean {
  const cleanedHtml = stripDebugSentinels(html).replace(/<[^>]*>/g, '').trim();
  const cleanedText = stripDebugSentinels(text).trim();
  return cleanedHtml.length === 0 && cleanedText.length === 0;
}

// One unrepresentable block must not abort a whole email or worksheet. It is
// always logged, and replaced by the caller's localized marker when one is
// supplied; without a marker it is dropped so no hardcoded English leaks out.

export interface RichTextRenderOptions {
  unsupportedContentPlaceholder?: string;
  missingImagePlaceholder?: string;
  onUnsupportedContent?: (blockType: string) => void;
}

function unsupportedPlaceholder(options?: RichTextRenderOptions): string {
  const placeholder = options?.unsupportedContentPlaceholder;
  if (placeholder !== undefined && !placeholder.trim()) {
    throw new Error('The unsupported rich-text content placeholder must not be empty');
  }
  return placeholder ?? '';
}

function missingImagePlaceholder(options?: RichTextRenderOptions): string {
  const placeholder = options?.missingImagePlaceholder;
  if (placeholder !== undefined && !placeholder.trim()) {
    throw new Error('The missing rich-text image placeholder must not be empty');
  }
  return placeholder ?? '';
}

function markerElement(tag: 'p' | 'div', attributes: string, marker: string): string {
  return marker ? `<${tag}${attributes}>${escapeHtml(marker)}</${tag}>` : '';
}

function validateRenderOptions(options?: RichTextRenderOptions): void {
  unsupportedPlaceholder(options);
  missingImagePlaceholder(options);
}

function unsupportedBlock(type: unknown, options?: RichTextRenderOptions): string {
  const blockType = String(type);
  if (options?.onUnsupportedContent) {
    options.onUnsupportedContent(blockType);
  } else {
    console.warn(`[BlockNoteUtils] Replacing unsupported rich-text block with a placeholder: ${blockType}`);
  }
  return unsupportedPlaceholder(options);
}

function tableCellInlineContent(cell: unknown, options?: RichTextRenderOptions): unknown[] {
  if (Array.isArray(cell)) return cell;
  if (typeof cell === 'string') return [{ type: 'text', text: cell, styles: {} }];
  if (cell && typeof cell === 'object') {
    const content = 'content' in cell ? cell.content : undefined;
    if (content === undefined && 'type' in cell && cell.type === 'tableCell') return [];
    if (Array.isArray(content)) return content;
    if (typeof content === 'string') return [{ type: 'text', text: content, styles: {} }];
  }
  return [{ type: 'text', text: unsupportedBlock('invalid table cell', options), styles: {} }];
}

const TABLE_STYLE = 'border-collapse:collapse;max-width:100%;';
const TABLE_CELL_STYLE = 'border:1px solid #9ca3af;padding:6px 10px;vertical-align:top;';
const STRUCK_STYLE = 'text-decoration:line-through;';
const LINK_ONLY_BLOCK_TYPES = new Set(['video', 'audio', 'file', 'embed']);

function tableCellAttributes(props?: Record<string, unknown> | null): string {
  const cellProps = props ?? {};
  let attributes = '';
  for (const name of ['colspan', 'rowspan'] as const) {
    const value = cellProps[name];
    if (typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= 1000) {
      attributes += ` ${name}="${value}"`;
    }
  }
  const alignment = sanitizeTextAlignment(cellProps.textAlignment);
  return `${attributes} style="${TABLE_CELL_STYLE}${alignment ? `text-align:${alignment};` : ''}"`;
}

function mediaLink(props: Record<string, unknown>, type: string, options?: RichTextRenderOptions): { url: string; label: string } | null {
  const url = sanitizeHref(props.url ?? props.src);
  if (!url) {
    unsupportedBlock(type, options);
    return null;
  }
  const label = [props.caption, props.name, props.alt].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  return { url, label: label ?? url };
}

// Email clients inherit wildly different `p { margin }` defaults, and an empty
// BlockNote paragraph (`<p><br></p>`) renders as a full blank line *plus* two
// paragraph margins — roughly four times the gap the author typed. Normalize
// both: a fixed inline margin on every paragraph, and blank lines rendered as a
// small spacer. Inline styles only — clients strip <style> blocks — and no
// `height` on <p>, which Outlook/Word ignores (font-size + line-height on an
// &nbsp; is the Outlook-safe spacer). Word treats `line-height` as a minimum
// unless `mso-line-height-rule:exactly` pins it, so the spacer carries that too.
const EMAIL_PARAGRAPH_MARGIN = 'margin:0 0 10px 0;';
const EMAIL_BLANK_PARAGRAPH = `<p style="${EMAIL_PARAGRAPH_MARGIN}font-size:10px;line-height:10px;mso-line-height-rule:exactly;">&nbsp;</p>`;

const BLANK_PARAGRAPH_SOURCE = '<p[^>]*>(?:\\s|&nbsp;|<br\\s*/?>)*</p>';
const LEADING_BLANK_PARAGRAPHS = new RegExp(`^(?:\\s*${BLANK_PARAGRAPH_SOURCE})+`);
const TRAILING_BLANK_PARAGRAPHS = new RegExp(`(?:${BLANK_PARAGRAPH_SOURCE}\\s*)+$`);
const CONSECUTIVE_BLANK_PARAGRAPHS = new RegExp(`(?:${BLANK_PARAGRAPH_SOURCE}\\s*){2,}`, 'g');
const BLANK_PARAGRAPH = new RegExp(BLANK_PARAGRAPH_SOURCE, 'g');
const PARAGRAPH_OPEN_TAG = /<p(\s[^>]*)?>/g;
const PARAGRAPH_STYLE_ATTRIBUTE = /(\sstyle\s*=\s*["'])/i;

/**
 * Rewrites converter HTML for email delivery: drops the empty paragraphs
 * BlockNote pads a document with, collapses runs of blank lines, and gives
 * every paragraph deterministic spacing. The margin is *prepended* to an
 * existing style attribute so block-specific declarations (indent
 * `margin-left`, alignment, background) still win.
 */
export function normalizeBlockHtmlForEmail(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) {
    return '';
  }

  return html
    .replace(LEADING_BLANK_PARAGRAPHS, '')
    .replace(TRAILING_BLANK_PARAGRAPHS, '')
    .trim()
    .replace(CONSECUTIVE_BLANK_PARAGRAPHS, '<p><br></p>')
    .replace(PARAGRAPH_OPEN_TAG, (_match, attributes?: string) => {
      const attrs = attributes ?? '';
      if (PARAGRAPH_STYLE_ATTRIBUTE.test(attrs)) {
        return `<p${attrs.replace(PARAGRAPH_STYLE_ATTRIBUTE, (stylePrefix) => `${stylePrefix}${EMAIL_PARAGRAPH_MARGIN}`)}>`;
      }
      return `<p${attrs} style="${EMAIL_PARAGRAPH_MARGIN}">`;
    })
    .replace(BLANK_PARAGRAPH, EMAIL_BLANK_PARAGRAPH);
}

export function formatBlockNoteContent(
  content: unknown,
  options?: RichTextRenderOptions,
): { html: string; text: string } {
  validateRenderOptions(options);
  if (content === null || content === undefined) {
    return { html: '', text: '' };
  }

  const convertSafely = (input: any): { html: string; text: string } => {
    try {
      // Stored comments (inbound email, pre-normalizer saves) can carry raw
      // "\n" inside text/link nodes; both renderers would collapse them and
      // swallow the following text into the link.
      const normalized = Array.isArray(input) ? splitEmbeddedNewlineBlocks(input) : input;
      const htmlResult = convertBlockContentToHTML(normalized, options);
      const textResult = convertBlockContentToMarkdown(normalized, options);

      if (!isEffectivelyEmpty(htmlResult || '', textResult || '')) {
        return { html: normalizeBlockHtmlForEmail(htmlResult), text: textResult };
      }
      return { html: '', text: '' };
    } catch (error) {
      console.warn('[BlockNoteUtils] Failed to convert BlockNote content, falling back to plain text', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }

    const fallback = typeof input === 'string' ? input : JSON.stringify(input);
    return {
      html: normalizeBlockHtmlForEmail(`<p>${escapeHtml(fallback)}</p>`),
      text: fallback,
    };
  };

  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.length === 0) {
      return { html: '', text: '' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return {
        html: normalizeBlockHtmlForEmail(`<p>${escapeHtml(content)}</p>`),
        text: content,
      };
    }
    return convertSafely(parsed);
  }

  return convertSafely(content);
}

/**
 * Converts BlockNote JSON content to Markdown format
 *
 * This function uses a custom implementation to convert blocks to markdown.
 * It handles various block types including paragraphs, headings, tables, lists, etc.
 *
 * @param blocks - BlockNote content as Block array, PartialBlock array, JSON string, or undefined
 * @returns A string containing the markdown representation, never undefined
 */
export function convertBlockNoteToMarkdown(blocks: any, options?: RichTextRenderOptions): string {
  validateRenderOptions(options);
  console.log("[BlockNoteUtils] Converting to markdown:", typeof blocks === 'string' ? 'JSON string' : (blocks ? 'blocks array' : 'undefined'));

  // Handle empty input
  if (!blocks) {
    return "[No content]";
  }

  // Parse JSON string if needed
  let blockData: Block[] | PartialBlock[];
  if (typeof blocks === 'string') {
    try {
      blockData = JSON.parse(blocks);
    } catch {
      // Not BlockNote JSON — the string IS the content (plain-text comments
      // land here). Surface it rather than a debug sentinel.
      return blocks;
    }
  } else {
    blockData = blocks;
  }

  // Documents saved by the collaborative editor are stored as a ProseMirror
  // root ({ type: 'doc', content: [...] }); its paragraphs use the same
  // inline shape as BlockNote blocks, so unwrap to the block list.
  const maybeDoc = blockData as any;
  if (maybeDoc && !Array.isArray(maybeDoc) && maybeDoc.type === 'doc' && Array.isArray(maybeDoc.content)) {
    blockData = maybeDoc.content;
  }

  // Try conversion methods in sequence and use the first one that works
  let markdown: string = "";

  // 1. Try custom converter first
  try {
    markdown = customBlocksToMarkdown(blockData, options);
    if (markdown && markdown.trim() !== '') {
      return markdown;
    }
  } catch (customError) {
    console.error("[BlockNoteUtils] Custom markdown conversion failed:", customError);
  }

  // 2. If custom converter failed, try simple text extraction
  try {
    markdown = simpleTextExtraction(blockData);
    if (markdown && markdown.trim() !== '') {
      return markdown;
    }
  } catch (error) {
    console.error("[BlockNoteUtils] Simple text extraction failed:", error);
  }

  // 3. Last resort - extract any text we can find
  try {
    const extractedText = extractRawText(blockData);
    if (extractedText && extractedText.trim() !== '') {
      return extractedText;
    }
  } catch (error) {
    console.error("[BlockNoteUtils] Direct text extraction failed:", error);
  }

  // Absolute last resort
  return "[Content could not be converted to markdown]";
}

/**
 * Extract raw text from blocks as a last resort
 *
 * This function recursively searches through the block structure
 * to find any text content that can be extracted.
 *
 * @param blocks - The blocks to extract text from
 * @returns The extracted text as a string
 */
function extractRawText(blocks: Block[] | PartialBlock[]): string {
  const textParts: string[] = [];

  try {
    // Recursively search for text in the block structure
    const extractTextFromObject = (obj: any): void => {
      if (!obj) return;

      if (typeof obj === 'string') {
        textParts.push(obj);
      } else if (Array.isArray(obj)) {
        obj.forEach(item => extractTextFromObject(item));
      } else if (typeof obj === 'object') {
        // Look for text property
        if (obj.text && typeof obj.text === 'string') {
          textParts.push(obj.text);
        }

        // Recursively check all properties (content included, exactly once).
        Object.values(obj).forEach(value => {
          if (typeof value === 'object' || Array.isArray(value)) {
            extractTextFromObject(value);
          }
        });
      }
    };

    extractTextFromObject(blocks);
    return textParts.join('\n').trim();
  } catch (error) {
    console.error("[BlockNoteUtils] Error in extractRawText:", error);
    return "";
  }
}

/**
 * Simple text extraction as a fallback method
 *
 * This function extracts text from blocks in a straightforward way,
 * handling different content types.
 *
 * @param blocks - The blocks to extract text from
 * @returns The extracted text as a string
 */
function simpleTextExtraction(blocks: Block[] | PartialBlock[]): string {
  return blocks
    .map(block => {
      if (!block.content) return '';

      if (typeof block.content === 'string') {
        return block.content;
      }

      if (Array.isArray(block.content)) {
        return block.content
          .filter((item: any) => item && item.type === 'text')
          .map((item: any) => item.text || '')
          .join('');
      }

      if (typeof block.content === 'object' && block.content !== null) {
        return JSON.stringify(block.content);
      }

      return '';
    })
    .filter(text => text.trim() !== '')
    .join('\n\n');
}

/**
 * Extract styled text content from block content array
 *
 * This function processes text with styles and converts them to markdown/HTML
 *
 * @param content - The content array to extract styled text from
 * @returns The extracted text with styling as a string
 */
function extractStyledTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';

  if (content.length === 0) {
    // Return a non-breaking space for empty content to preserve the paragraph
    return '';
  }

  return content
    .filter((item: any) => item && (item.type === 'text' || item.type === 'mention' || item.type === 'link'))
    .map((item: any) => {
      // Handle link inline content
      if (item.type === 'link') {
        const href = item.href || '';
        const linkText = Array.isArray(item.content)
          ? item.content
              .filter((c: any) => c.type === 'text')
              .map((c: any) => c.text || '')
              .join('')
          : '';
        const safeHref = sanitizeHref(href);
        return safeHref ? `[${linkText}](${safeHref})` : linkText;
      }

      // Handle mention inline content
      if (item.type === 'mention') {
        const { userId, username, displayName } = item.props || {};
        const displayText = username ? `@${username}` : `@[${displayName || 'Unknown'}]`;
        return displayText;
      }

      // Handle text inline content
      if (!item.text && item.text !== '') return '';

      // Ensure item.text is a string
      if (typeof item.text !== 'string') {
        console.warn('[BlockNoteUtils] item.text is not a string in extractStyledTextFromContent:', typeof item.text, item);
        return '';
      }

      let result = item.text;

      // Apply styling if present
      if (item.styles) {
        // Bold
        if (item.styles.bold) {
          result = `**${result}**`;
        }

        // Italic
        if (item.styles.italic) {
          result = `*${result}*`;
        }

        // Underline - using HTML since markdown doesn't have underline
        if (item.styles.underline) {
          result = `<u>${result}</u>`;
        }

        // Text color
        if (item.styles.textColor && item.styles.textColor !== 'default') {
          result = `<span style="color:${escapeHtml(String(item.styles.textColor))}">${result}</span>`;
        }

        // Background color
        if (item.styles.backgroundColor && item.styles.backgroundColor !== 'default') {
          result = `<span style="background-color:${escapeHtml(String(item.styles.backgroundColor))}">${result}</span>`;
        }
      }

      return result;
    })
    .join('');
}

/**
 * Custom function to convert blocks to markdown format
 *
 * This handles various block types including paragraphs, headings,
 * tables, lists, and code blocks.
 *
 * @param blocks - The blocks to convert to markdown
 * @returns The markdown representation as a string
 */
function customBlocksToMarkdown(blocks: Block[] | PartialBlock[], options?: RichTextRenderOptions): string {
  const convertBlock = (block: Block | PartialBlock): string => {
    if (LINK_ONLY_BLOCK_TYPES.has(String(block.type))) {
      const link = mediaLink(block.props ?? {}, String(block.type), options);
      return link ? `[${link.label}](${link.url})` : unsupportedPlaceholder(options);
    }
    // Check for block-level styling (like paragraph background color)
    let blockWrapper = (content: string): string => content;

    if (block.props) {
      const props = block.props as any;

      // Handle block background color
      if (props.backgroundColor && props.backgroundColor !== 'default') {
        blockWrapper = (content: string) =>
          `<div style="background-color:${escapeHtml(String(props.backgroundColor))}">${content}</div>`;
      }

      // Handle text alignment
      const alignment = sanitizeTextAlignment(props.textAlignment);
      if (alignment && alignment !== 'left') {
        const prevWrapper = blockWrapper;
        blockWrapper = (content: string) =>
          prevWrapper(`<div style="text-align:${alignment}">${content}</div>`);
      }
    }

    // Handle different block types
    let content = '';

    switch (block.type) {
      case 'paragraph':
        // Handle empty paragraphs explicitly
        if (!block.content || !Array.isArray(block.content) || block.content.length === 0) {
          // Use a single space instead of &nbsp; for better compatibility with markdown parsers
          return blockWrapper(' ');
        }
        content = extractStyledTextFromContent(block.content);
        return blockWrapper(content);

      case 'heading':
        if (block.content && Array.isArray(block.content)) {
          const level = (block.props as any)?.level || 1;
          const prefix = '#'.repeat(level) + ' ';
          content = prefix + extractStyledTextFromContent(block.content);
          return blockWrapper(content);
        }
        break;

      case 'table':
        return convertTableToMarkdown(block, options);

      case 'numberedListItem':
        if (block.content && Array.isArray(block.content)) {
          content = `1. ${extractStyledTextFromContent(block.content)}`;
          return blockWrapper(content);
        }
        break;

      case 'bulletListItem':
        if (block.content && Array.isArray(block.content)) {
          content = `* ${extractStyledTextFromContent(block.content)}`;
          return blockWrapper(content);
        }
        break;

      case 'checkListItem':
        if (block.content && Array.isArray(block.content)) {
          const checked = (block.props as any)?.checked ? 'x' : ' ';
          content = `- [${checked}] ${extractStyledTextFromContent(block.content)}`;
          return blockWrapper(content);
        }
        break;

      case 'quote':
        return extractStyledTextFromContent(block.content).split('\n').map(line => `> ${line}`).join('\n');

      case 'toggleListItem':
        return `- ${extractStyledTextFromContent(block.content)}`;

      case 'divider':
        return '---';

      case 'codeBlock':
        if (block.content && Array.isArray(block.content)) {
          const language = (block.props as any)?.language || '';
          content = '```' + language + '\n' + inlineContentToPlainText(block.content) + '\n```';
          return blockWrapper(content);
        }
        break;

      case 'image': {
        const props = (block.props as any) || {};
        const url = typeof props.url === 'string' ? props.url.trim() : '';
        const safeUrl = sanitizeImageSrc(url);
        if (!safeUrl) return missingImagePlaceholder(options);
        const alt = typeof props.caption === 'string' && props.caption.trim().length > 0
          ? props.caption.trim()
          : typeof props.name === 'string'
            ? props.name.trim()
            : 'clipboard-image';
        return `![${alt}](${safeUrl})`;
      }

      default: {
        const unknownBlock = block as unknown as { type: string; content?: unknown; children?: unknown[] };
        console.warn(`[BlockNoteUtils] Exporting text from unknown block type: ${unknownBlock.type}`);
        if (typeof unknownBlock.content === 'string') return unknownBlock.content;
        if (Array.isArray(unknownBlock.content)) return extractStyledTextFromContent(unknownBlock.content);
        if (unknownBlock.children?.length) return '';
        return unsupportedBlock(unknownBlock.type, options);
      }
    }

    return '';
  };
  return blocks.map((block) => {
    const ownContent = convertBlock(block);
    if (!block.children?.length) return ownContent;

    const children = customBlocksToMarkdown(block.children, options);
    if (block.type === 'quote') {
      return `${ownContent}\n${children.split('\n').map(line => line ? `> ${line}` : '>').join('\n')}`;
    }
    if (['bulletListItem', 'numberedListItem', 'checkListItem', 'toggleListItem'].includes(String(block.type))) {
      const indent = block.type === 'numberedListItem' ? '   ' : '  ';
      return `${ownContent}\n${children.split('\n').map(line => line ? `${indent}${line}` : '').join('\n')}`;
    }
    return `${ownContent}\n\n${children}`;
  }).join('\n\n');
}

/**
 * Converts a table block to markdown format with styling support
 *
 * @param block - The table block to convert
 * @returns The markdown representation of the table
 */
function convertTableToMarkdown(block: Block | PartialBlock, options?: RichTextRenderOptions): string {
  try {
    const content = block.content as any;

    // Validate table structure
    if (!content || typeof content !== 'object' || !content.rows) {
      return unsupportedBlock('invalid table', options);
    }

    const rows = content.rows || [];
    if (rows.length === 0) {
      return '';
    }

    // Determine the number of columns from the first row
    const numCols = rows[0].cells ? rows[0].cells.length : 0;
    if (numCols === 0) {
      return '';
    }

    // Build the markdown table
    let markdown = '';

    // Process each row
    rows.forEach((row: any, rowIndex: number) => {
      const cells = row.cells || [];

      // Add cells for this row
      let rowMarkdown = '|';
      for (let colIndex = 0; colIndex < numCols; colIndex++) {
        const cellInline = tableCellInlineContent(cells[colIndex] ?? [], options);
        let cellText = ' ';

        // Use our styled text extraction function
        if (cellInline.length > 0) {
          cellText = extractStyledTextFromContent(cellInline);

          // If cell is empty, use a space to maintain table structure
          if (!cellText || cellText.trim() === '') {
            cellText = ' ';
          }
        }

        rowMarkdown += ` ${cellText} |`;
      }
      markdown += rowMarkdown + '\n';

      // Add separator row after the header
      if (rowIndex === 0) {
        let separator = '|';
        for (let i = 0; i < numCols; i++) {
          separator += ' --- |';
        }
        markdown += separator + '\n';
      }
    });

    // Apply any block-level styling to the table
    if (block.props) {
      const props = block.props as any;

      // Handle block background color
      if (props.backgroundColor && props.backgroundColor !== 'default') {
        markdown = `<div style="background-color:${escapeHtml(String(props.backgroundColor))}">\n${markdown}\n</div>`;
      }
    }

    return markdown;
  } catch (error) {
    console.error("[BlockNoteUtils] Error converting table to markdown:", error);
    return '[Table conversion error]';
  }
}

/**
 * Extracts styled text content from block content array and converts to HTML
 *
 * @param content - The content array to extract styled text from
 * @returns The extracted text with styling as an HTML string
 */
function extractStyledTextToHTML(content: unknown): string {
  if (!Array.isArray(content)) return '';
  if (content.length === 0) return '<br>';

  return content
    .filter((item: any) => item && (item.type === 'text' || item.type === 'mention' || item.type === 'link'))
    .map((item: any) => {
      // Handle link inline content
      if (item.type === 'link') {
        const linkText = Array.isArray(item.content)
          ? item.content
              .filter((c: any) => c.type === 'text')
              .map((c: any) => {
                let text = escapeHtml(c.text || '');
                if (c.styles) {
                  if (c.styles.code) text = `<code>${text}</code>`;
                  if (c.styles.strike) text = `<s>${text}</s>`;
                  if (c.styles.underline) text = `<u>${text}</u>`;
                  if (c.styles.italic) text = `<em>${text}</em>`;
                  if (c.styles.bold) text = `<strong>${text}</strong>`;
                }
                return text;
              })
              .join('')
          : '';
        const safeHref = sanitizeHref(item.href);
        if (!safeHref) {
          return linkText;
        }
        return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${linkText}</a>`;
      }

      // Handle mention inline content
      if (item.type === 'mention') {
        const { userId, username, displayName } = item.props || {};
        const displayText = username ? `@${username}` : `@[${displayName || 'Unknown'}]`;
        const escapedText = escapeHtml(displayText);
        return `<span style="display:inline-flex;align-items:center;padding:1px 4px;border-radius:3px;background-color:#dbeafe;color:#1e40af;font-weight:500;">${escapedText}</span>`;
      }

      // Handle text inline content
      if (!item.text && item.text !== '') return '';

      // Ensure item.text is a string
      if (typeof item.text !== 'string') {
        console.warn('[BlockNoteUtils] item.text is not a string:', typeof item.text, item);
        return '';
      }

      let result = escapeHtml(item.text);

      if (item.styles) {
        if (item.styles.code) result = `<code>${result}</code>`;
        if (item.styles.strike) result = `<s>${result}</s>`;
        if (item.styles.underline) result = `<u>${result}</u>`;
        if (item.styles.italic) result = `<em>${result}</em>`;
        if (item.styles.bold) result = `<strong>${result}</strong>`;

        let stylesArray: string[] = [];
        if (item.styles.textColor && item.styles.textColor !== 'default') {
          stylesArray.push(`color:${escapeHtml(String(item.styles.textColor))}`);
        }
        if (item.styles.backgroundColor && item.styles.backgroundColor !== 'default') {
          stylesArray.push(`background-color:${escapeHtml(String(item.styles.backgroundColor))}`);
        }
        if (stylesArray.length > 0) {
          result = `<span style="${stylesArray.join(';')}">${result}</span>`;
        }
      }
      return result;
    })
    .join('');
}

/**
 * Converts BlockNote JSON blocks to an HTML string.
 *
 * @param blocks - BlockNote content as Block array, PartialBlock array, or JSON string.
 * @returns An HTML string representation of the BlockNote content.
 */
export function convertBlockNoteToHTML(blocks: any, options?: RichTextRenderOptions): string {
  validateRenderOptions(options);
  if (!blocks) return '<p>[No content]</p>';

  let blockData: Block[] | PartialBlock[];
  if (typeof blocks === 'string') {
    try {
      const parsed = JSON.parse(blocks);
      // Ensure parsed data is an array
      if (!Array.isArray(parsed)) {
        console.error("[BlockNoteUtils] Parsed BlockNote data is not an array:", typeof parsed);
        return '<p>[Invalid content format - not an array]</p>';
      }
      blockData = parsed;
    } catch (e) {
      console.error("[BlockNoteUtils] Failed to parse BlockNote JSON string for HTML conversion:", e);
      return '<p>[Invalid content format]</p>';
    }
  } else {
    blockData = blocks;
  }

  // Additional safety check for non-string input
  if (!Array.isArray(blockData)) {
    console.error("[BlockNoteUtils] BlockNote data is not an array:", typeof blockData);
    return '<p>[Invalid content format - not an array]</p>';
  }

  let output: string[] = [];


  function processBlocksRecursive(
    blocksToProcess: Block[] | PartialBlock[],
    currentLevel: number
  ) {
    let listBuffer: { type: 'ol' | 'ul'; items: string[] } | null = null;

    const flushListBuffer = () => {
      if (listBuffer) {
        output.push(`<${listBuffer.type}>${listBuffer.items.join('')}</${listBuffer.type}>`);
        listBuffer = null;
      }
    };

    blocksToProcess.forEach((block) => {
      let blockStylesArray: string[] = [];
      if (block.props) {
        const props = block.props as any;
        if (props.backgroundColor && props.backgroundColor !== 'default') {
          blockStylesArray.push(`background-color:${escapeHtml(String(props.backgroundColor))}`);
        }
        const alignment = sanitizeTextAlignment(props.textAlignment);
        if (alignment && alignment !== 'left') {
          blockStylesArray.push(`text-align:${alignment}`);
        }
      }

      if (block.type === 'paragraph' && currentLevel > 0) {
        blockStylesArray.push(`margin-left: ${currentLevel * 25}px`); // 25px per indent level
      }

      const styleAttribute = blockStylesArray.length > 0 ? ` style="${blockStylesArray.join(';')}"` : '';

      let content = '';
      let isListItem = false;

      if (LINK_ONLY_BLOCK_TYPES.has(String(block.type))) {
        flushListBuffer();
        const link = mediaLink(block.props ?? {}, String(block.type), options);
        output.push(link
          ? `<p${styleAttribute}><a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a></p>`
          : `<p${styleAttribute}>${escapeHtml(unsupportedPlaceholder(options))}</p>`);
        if (block.children?.length) processBlocksRecursive(block.children as Block[], currentLevel + 1);
        return;
      }

      switch (block.type) {
        case 'paragraph':
          flushListBuffer();
          content = extractStyledTextToHTML(block.content as any[]);
          output.push(`<p${styleAttribute}>${content || '<br>'}</p>`);
          if (block.children && (block.children as any[]).length > 0) {
            processBlocksRecursive(block.children as Block[], currentLevel + 1);
          }
          break;
        case 'heading':
          flushListBuffer();
          const rawLevel = Number((block.props as any)?.level) || 1;
          const level = Math.min(Math.max(rawLevel, 1), 6);
          content = extractStyledTextToHTML(block.content as any[]);
          output.push(`<h${level}${styleAttribute}>${content}</h${level}>`);
          if (block.children && (block.children as any[]).length > 0) {
            processBlocksRecursive(block.children as Block[], currentLevel + 1);
          }
          break;
        case 'numberedListItem':
          content = extractStyledTextToHTML(block.content as any[]);
          if (!listBuffer || listBuffer.type !== 'ol') {
            flushListBuffer();
            listBuffer = { type: 'ol', items: [] };
          }
          let listItemContent = `<li${styleAttribute}>${content}`;
          if (block.children && (block.children as any[]).length > 0) {
            const nestedOutput: string[] = [];
            const originalOutputRef = output;
            (output as any) = nestedOutput;
            processBlocksRecursive(block.children as Block[], 0);
            (output as any) = originalOutputRef;
            listItemContent += nestedOutput.join('\n');
          }
          listItemContent += `</li>`;
          listBuffer.items.push(listItemContent);
          isListItem = true;
          break;
        case 'bulletListItem':
          content = extractStyledTextToHTML(block.content as any[]);
          if (!listBuffer || listBuffer.type !== 'ul') {
            flushListBuffer();
            listBuffer = { type: 'ul', items: [] };
          }
          let bulletItemContent = `<li${styleAttribute}>${content}`;
           if (block.children && (block.children as any[]).length > 0) {
            const nestedOutput: string[] = [];
            const originalOutputRef = output;
            (output as any) = nestedOutput;
            processBlocksRecursive(block.children as Block[], 0);
            (output as any) = originalOutputRef;
            bulletItemContent += nestedOutput.join('\n');
          }
          bulletItemContent += `</li>`;
          listBuffer.items.push(bulletItemContent);
          isListItem = true;
          break;
        case 'checkListItem':
          flushListBuffer();
          const checked = (block.props as any)?.checked;
          content = extractStyledTextToHTML(block.content as any[]);
          output.push(`<div${styleAttribute}><span style="font-family:Arial,sans-serif;">${checked ? '&#9745;' : '&#9744;'}</span> ${checked ? `<s>${content}</s>` : content}</div>`);
          if (block.children && (block.children as any[]).length > 0) {
            // A completed item's nested blocks are struck too; <s> cannot wrap block content.
            if (checked) output.push(`<div style="${STRUCK_STYLE}">`);
            processBlocksRecursive(block.children as Block[], currentLevel + 1);
            if (checked) {
              flushListBuffer();
              output.push('</div>');
            }
          }
          break;
        case 'table':
          flushListBuffer();
          // BlockNote table content typing differs from our PartialBlock[][] shape.
          // Accept unknown, validate, then treat cells as arrays of inline content.
          const rawTable = block.content as unknown;
          const tableContent = (rawTable && typeof rawTable === 'object' && (rawTable as any).rows)
            ? (rawTable as { rows: Array<{ cells: any[] }> })
            : null;
          if (!tableContent || !Array.isArray(tableContent.rows)) {
            output.push(markerElement('p', styleAttribute, unsupportedBlock('invalid table', options)));
            break;
          }
          let tableHTML = `<table style="${TABLE_STYLE}"><tbody>`;
          const headerRows = 'headerRows' in tableContent ? Number(tableContent.headerRows) : 0;
          const headerCols = 'headerCols' in tableContent ? Number(tableContent.headerCols) : 0;
          tableContent.rows.forEach((row, rowIndex) => {
            tableHTML += '<tr>';
            const cells = Array.isArray(row?.cells) ? row.cells : [];
            cells.forEach((cell, columnIndex) => {
              const inlineArray = tableCellInlineContent(cell, options);
              const tag = rowIndex < headerRows || columnIndex < headerCols ? 'th' : 'td';
              const props = !Array.isArray(cell) && cell?.type === 'tableCell' ? cell.props : undefined;
              tableHTML += `<${tag}${tableCellAttributes(props)}>${extractStyledTextToHTML(inlineArray)}</${tag}>`;
            });
            tableHTML += '</tr>';
          });
          tableHTML += '</tbody></table>';
          output.push(blockStylesArray.length > 0 ? `<div${styleAttribute}>${tableHTML}</div>` : tableHTML);
          break;
        case 'quote':
        case 'toggleListItem': {
          flushListBuffer();
          const tag = block.type === 'quote' ? 'blockquote' : 'div';
          output.push(`<${tag}${styleAttribute}>${extractStyledTextToHTML(block.content)}`);
          if (block.children?.length) processBlocksRecursive(block.children as Block[], currentLevel + 1);
          output.push(`</${tag}>`);
          break;
        }
        case 'divider':
          flushListBuffer();
          output.push('<hr>');
          break;
        case 'codeBlock':
          flushListBuffer();
          const language = (block.props as any)?.language || '';
          const codeText = escapeHtml(inlineContentToPlainText(block.content));
          content = `<code class="language-${escapeHtml(String(language))}">${codeText}</code>`;
          output.push(`<pre${styleAttribute}>${content}</pre>`);
          break;
        case 'image': {
          flushListBuffer();
          const props = (block.props as any) || {};
          const imageUrl = typeof props.url === 'string' ? props.url.trim() : '';
          const safeImageUrl = sanitizeImageSrc(imageUrl);
          if (!safeImageUrl) {
            console.warn('[BlockNoteUtils] Replacing an image without a safe source with a placeholder');
            output.push(markerElement('p', styleAttribute, missingImagePlaceholder(options)));
            break;
          }

          const imageName = typeof props.name === 'string' ? props.name.trim() : '';
          const imageCaption = typeof props.caption === 'string' ? props.caption.trim() : '';
          const altText = imageCaption || imageName || 'ticket-comment-image';
          const captionHtml = imageCaption
            ? `<figcaption style="margin-top:8px;color:#667085;font-size:12px;">${escapeHtml(imageCaption)}</figcaption>`
            : '';

          output.push(
            `<figure${styleAttribute}><img src="${escapeHtml(safeImageUrl)}" alt="${escapeHtml(altText)}" style="max-width:100%;height:auto;" />${captionHtml}</figure>`
          );
          break;
        }
        default: {
          flushListBuffer();
          const unknownBlock = block as unknown as { type: string; content?: unknown; children?: unknown[] };
          console.warn(`[BlockNoteUtils] Exporting text from unknown block type: ${unknownBlock.type}`);
          if (Array.isArray(unknownBlock.content)) {
            output.push(`<div${styleAttribute}>${extractStyledTextToHTML(unknownBlock.content)}</div>`);
          } else if (typeof unknownBlock.content === 'string') {
            output.push(`<div${styleAttribute}>${escapeHtml(unknownBlock.content)}</div>`);
          } else if (!unknownBlock.children?.length) {
            output.push(markerElement('div', styleAttribute, unsupportedBlock(unknownBlock.type, options)));
          }
          if (unknownBlock.children?.length) processBlocksRecursive(unknownBlock.children as Block[], currentLevel + 1);
          break;
        }
      }
      if (!isListItem) {
        flushListBuffer();
      }
    });
    flushListBuffer();
  }

  processBlocksRecursive(blockData, 0);

  return output.join('\n');
}

// ── ProseMirror JSON → HTML conversion ─────────────────────────────

type PMNode = {
  type: string;
  attrs?: Record<string, unknown> | null;
  content?: PMNode[];
  text?: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
};

function renderPMMarks(text: string, marks: PMNode['marks']): string {
  if (!marks || marks.length === 0) return text;

  let result = text;
  for (const mark of marks) {
    switch (mark.type) {
      case 'bold':
        result = `<strong>${result}</strong>`;
        break;
      case 'italic':
        result = `<em>${result}</em>`;
        break;
      case 'underline':
        result = `<u>${result}</u>`;
        break;
      case 'strike':
        result = `<s>${result}</s>`;
        break;
      case 'code':
        result = `<code>${result}</code>`;
        break;
      case 'link': {
        const safeHref = sanitizeHref(mark.attrs?.href);
        if (safeHref) {
          result = `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${result}</a>`;
        }
        break;
      }
    }
  }
  return result;
}

function renderPMInlineContent(nodes: PMNode[] | undefined): string {
  if (!nodes || nodes.length === 0) return '';

  return nodes.map(node => {
    if (node.type === 'text' && node.text != null) {
      return renderPMMarks(escapeHtml(node.text), node.marks);
    }
    if (node.type === 'hard_break' || node.type === 'hardBreak') return '<br>';
    if (node.type === 'mention') {
      const { userId, username, displayName } = (node.attrs ?? {}) as {
        userId?: string; username?: string; displayName?: string;
      };
      const label = username ? `@${username}` : `@${displayName || 'Unknown'}`;
      const escapedLabel = escapeHtml(label);
      const dataAttr = userId ? ` data-user-id="${escapeHtml(userId)}"` : '';
      return `<span style="display:inline-flex;align-items:center;padding:1px 4px;border-radius:3px;background-color:#dbeafe;color:#1e40af;font-weight:500;"${dataAttr}>${escapedLabel}</span>`;
    }
    // Unknown inline node — render children if any
    if (node.content) return renderPMInlineContent(node.content);
    return '';
  }).join('');
}

function renderPMNode(node: PMNode, options?: RichTextRenderOptions, struck = false): string {
  switch (node.type) {
    case 'doc':
      return (node.content ?? []).map(child => renderPMNode(child, options)).join('\n');

    case 'paragraph': {
      const inner = renderPMInlineContent(node.content);
      return `<p>${inner ? (struck ? `<s>${inner}</s>` : inner) : '<br>'}</p>`;
    }

    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6);
      const inner = renderPMInlineContent(node.content);
      return `<h${level}>${struck && inner ? `<s>${inner}</s>` : inner}</h${level}>`;
    }

    case 'bullet_list':
    case 'bulletList': {
      const items = (node.content ?? []).map(child => renderPMNode(child, options, struck)).join('\n');
      return `<ul>${items}</ul>`;
    }

    case 'ordered_list':
    case 'orderedList': {
      const start = Number(node.attrs?.order ?? node.attrs?.start ?? 1);
      const startAttr = start !== 1 ? ` start="${start}"` : '';
      const items = (node.content ?? []).map(child => renderPMNode(child, options, struck)).join('\n');
      return `<ol${startAttr}>${items}</ol>`;
    }

    case 'list_item':
    case 'listItem': {
      const inner = (node.content ?? []).map(child => renderPMNode(child, options, struck)).join('\n');
      return `<li>${inner}</li>`;
    }

    case 'task_list':
    case 'taskList':
      return (node.content ?? []).map(child => renderPMNode(child, options, struck)).join('\n');

    case 'task_item':
    case 'taskItem': {
      const checked = node.attrs?.checked === true;
      // <s> is phrasing content, so a completed item strikes the text inside its
      // own blocks and passes the state down to nested lists, quotes and items.
      const inner = (node.content ?? []).map(child => renderPMNode(child, options, struck || checked)).join('\n');
      return `<div><span style="font-family:Arial,sans-serif;">${checked ? '&#9745;' : '&#9744;'}</span> ${inner}</div>`;
    }

    case 'table':
      return `<table style="${TABLE_STYLE}"><tbody>${(node.content ?? []).map(child => renderPMNode(child, options, struck)).join('')}</tbody></table>`;

    case 'table_row':
    case 'tableRow':
      return `<tr>${(node.content ?? []).map(child => renderPMNode(child, options, struck)).join('')}</tr>`;

    case 'table_cell':
    case 'tableCell':
    case 'table_header':
    case 'tableHeader': {
      const tag = node.type === 'table_header' || node.type === 'tableHeader' ? 'th' : 'td';
      return `<${tag}${tableCellAttributes(node.attrs)}>${(node.content ?? []).map(child => renderPMNode(child, options, struck)).join('\n')}</${tag}>`;
    }

    case 'image':
      return convertBlockNoteToHTML([{
        type: 'image',
        props: { url: node.attrs?.src ?? node.attrs?.url, name: node.attrs?.alt, caption: node.attrs?.caption },
      }], options);

    case 'video':
    case 'audio':
    case 'file':
    case 'embed': {
      const link = mediaLink(node.attrs ?? {}, node.type, options);
      return link
        ? `<p><a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a></p>`
        : markerElement('p', '', unsupportedBlock(node.type, options));
    }

    case 'blockquote': {
      const inner = (node.content ?? []).map(child => renderPMNode(child, options, struck)).join('\n');
      return `<blockquote>${inner}</blockquote>`;
    }

    case 'code_block':
    case 'codeBlock': {
      const lang = node.attrs?.language ? ` class="language-${escapeHtml(String(node.attrs.language))}"` : '';
      const code = (node.content ?? [])
        .map(n => escapeHtml(n.text ?? ''))
        .join('');
      return `<pre><code${lang}>${struck && code ? `<s>${code}</s>` : code}</code></pre>`;
    }

    case 'horizontal_rule':
    case 'horizontalRule':
      return '<hr>';

    case 'hard_break':
    case 'hardBreak':
      return '<br>';

    case 'text':
      return renderPMMarks(escapeHtml(node.text ?? ''), node.marks);

    case 'mention': {
      const { userId, username, displayName } = (node.attrs ?? {}) as {
        userId?: string; username?: string; displayName?: string;
      };
      const label = username ? `@${username}` : `@${displayName || 'Unknown'}`;
      const escapedLabel = escapeHtml(label);
      const dataAttr = userId ? ` data-user-id="${escapeHtml(userId)}"` : '';
      return `<span style="display:inline-flex;align-items:center;padding:1px 4px;border-radius:3px;background-color:#dbeafe;color:#1e40af;font-weight:500;"${dataAttr}>${escapedLabel}</span>`;
    }

    default: {
      // Unknown block — try to render children
      if (node.content) return (node.content).map(child => renderPMNode(child, options)).join('\n');
      if (node.text != null) return escapeHtml(node.text);
      return markerElement('p', '', unsupportedBlock(node.type, options));
    }
  }
}

/**
 * Converts ProseMirror JSON ({type: 'doc', content: [...]}) to an HTML string.
 * Handles paragraphs, headings, lists, code blocks, blockquotes, marks
 * (bold, italic, underline, strike, code, link), mention nodes, and emoji.
 */
export function convertProseMirrorToHTML(doc: unknown, options?: RichTextRenderOptions): string {
  validateRenderOptions(options);
  if (!doc) return '<p>[No content]</p>';

  let parsed: unknown = doc;
  if (typeof doc === 'string') {
    try {
      parsed = JSON.parse(doc);
    } catch {
      return '<p>[Invalid content format]</p>';
    }
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return '<p>[Invalid content format]</p>';
  }

  const pmDoc = parsed as PMNode;
  if (pmDoc.type !== 'doc') {
    return '<p>[Invalid ProseMirror document]</p>';
  }

  return renderPMNode(pmDoc, options);
}

// ── ProseMirror JSON → Markdown conversion ─────────────────────────

function renderPMMarksMarkdown(text: string, marks: PMNode['marks']): string {
  if (!text) return text;
  if (!marks || marks.length === 0) return text;

  // CommonMark forbids leading/trailing whitespace inside emphasis delimiters
  // (e.g. `*foo *` won't render). Peel whitespace off and restore it outside.
  const leadingMatch = text.match(/^\s+/);
  const trailingMatch = text.match(/\s+$/);
  const leading = leadingMatch ? leadingMatch[0] : '';
  const trailing = trailingMatch ? trailingMatch[0] : '';
  let core = text.slice(leading.length, text.length - trailing.length);

  if (core.length === 0) return text;

  for (const mark of marks) {
    switch (mark.type) {
      case 'bold':
        core = `**${core}**`;
        break;
      case 'italic':
        core = `*${core}*`;
        break;
      case 'underline':
        core = `<u>${core}</u>`;
        break;
      case 'strike':
        core = `~~${core}~~`;
        break;
      case 'code':
        core = `\`${core}\``;
        break;
      case 'link': {
        const safeHref = sanitizeHref(mark.attrs?.href);
        if (safeHref) {
          core = `[${core}](${safeHref})`;
        }
        break;
      }
    }
  }
  return `${leading}${core}${trailing}`;
}

function renderPMInlineMarkdown(nodes: PMNode[] | undefined): string {
  if (!nodes || nodes.length === 0) return '';

  return nodes.map(node => {
    if (node.type === 'text' && node.text != null) {
      return renderPMMarksMarkdown(node.text, node.marks);
    }
    if (node.type === 'hard_break' || node.type === 'hardBreak') {
      return '  \n';
    }
    if (node.type === 'mention') {
      const { username, displayName } = (node.attrs ?? {}) as {
        username?: string; displayName?: string;
      };
      return username ? `@${username}` : `@${displayName || 'Unknown'}`;
    }
    if (node.content) return renderPMInlineMarkdown(node.content);
    return '';
  }).join('');
}

function renderPMNodeMarkdown(
  node: PMNode,
  options?: RichTextRenderOptions,
  listContext?: { ordered: boolean; index: number },
): string {
  switch (node.type) {
    case 'doc':
      return (node.content ?? [])
        .map(child => renderPMNodeMarkdown(child, options))
        .join('\n\n');

    case 'paragraph': {
      const inner = renderPMInlineMarkdown(node.content);
      return inner;
    }

    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6);
      const inner = renderPMInlineMarkdown(node.content);
      return `${'#'.repeat(level)} ${inner}`;
    }

    case 'bullet_list':
    case 'bulletList': {
      return (node.content ?? [])
        .map(item => renderPMNodeMarkdown(item, options, { ordered: false, index: 0 }))
        .join('\n');
    }

    case 'ordered_list':
    case 'orderedList': {
      const start = Number(node.attrs?.order ?? node.attrs?.start ?? 1);
      return (node.content ?? [])
        .map((item, i) => renderPMNodeMarkdown(item, options, { ordered: true, index: start + i }))
        .join('\n');
    }

    case 'list_item':
    case 'listItem': {
      const marker = listContext?.ordered ? `${listContext.index}.` : '-';
      const childBlocks = (node.content ?? []).map(child => renderPMNodeMarkdown(child, options));
      const first = (childBlocks[0] ?? '').trim();
      const rest = childBlocks.slice(1)
        .map(block => block.split('\n').map(l => (l ? `  ${l}` : l)).join('\n'))
        .join('\n');
      return rest ? `${marker} ${first}\n${rest}` : `${marker} ${first}`;
    }

    case 'task_list':
    case 'taskList': {
      return (node.content ?? [])
        .map(item => renderPMNodeMarkdown(item, options))
        .join('\n');
    }

    case 'task_item':
    case 'taskItem': {
      const checked = Boolean(node.attrs?.checked);
      const inner = (node.content ?? []).map(child => renderPMNodeMarkdown(child, options)).join('\n').trim();
      return `- [${checked ? 'x' : ' '}] ${inner}`;
    }

    case 'blockquote': {
      const inner = (node.content ?? []).map(child => renderPMNodeMarkdown(child, options)).join('\n\n');
      return inner.split('\n').map(line => `> ${line}`).join('\n');
    }

    case 'code_block':
    case 'codeBlock': {
      const lang = node.attrs?.language ? String(node.attrs.language) : '';
      const code = (node.content ?? []).map(n => n.text ?? '').join('');
      return `\`\`\`${lang}\n${code}\n\`\`\``;
    }

    case 'horizontal_rule':
    case 'horizontalRule':
      return '---';

    case 'hard_break':
    case 'hardBreak':
      return '  \n';

    case 'image': {
      const src = sanitizeImageSrc(node.attrs?.src ?? node.attrs?.url);
      const alt = String(node.attrs?.alt ?? '');
      return src ? `![${alt}](${src})` : missingImagePlaceholder(options);
    }

    case 'video':
    case 'audio':
    case 'file':
    case 'embed': {
      const link = mediaLink(node.attrs ?? {}, node.type, options);
      return link ? `[${link.label}](${link.url})` : unsupportedPlaceholder(options);
    }

    case 'table': {
      const rows = (node.content ?? []).map(row =>
        `| ${(row.content ?? []).map(cell =>
          (cell.content ?? []).map(child => renderPMNodeMarkdown(child, options)).join(' ').replace(/\|/g, '\\|').replace(/\n/g, ' '),
        ).join(' | ')} |`,
      );
      if (!rows.length) return '';
      rows.splice(1, 0, `| ${(node.content?.[0]?.content ?? []).map(() => '---').join(' | ')} |`);
      return rows.join('\n');
    }

    case 'text':
      return renderPMMarksMarkdown(node.text ?? '', node.marks);

    case 'mention': {
      const { username, displayName } = (node.attrs ?? {}) as {
        username?: string; displayName?: string;
      };
      return username ? `@${username}` : `@${displayName || 'Unknown'}`;
    }

    default: {
      if (node.content) return (node.content).map(child => renderPMNodeMarkdown(child, options)).join('\n');
      if (node.text != null) return node.text;
      return unsupportedBlock(node.type, options);
    }
  }
}

/**
 * Converts ProseMirror JSON ({type: 'doc', content: [...]}) to a Markdown string.
 * Handles paragraphs, headings, lists, code blocks, blockquotes, marks
 * (bold, italic, underline, strike, code, link), mention nodes, and emoji.
 */
export function convertProseMirrorToMarkdown(doc: unknown, options?: RichTextRenderOptions): string {
  validateRenderOptions(options);
  if (!doc) return '';

  let parsed: unknown = doc;
  if (typeof doc === 'string') {
    try {
      parsed = JSON.parse(doc);
    } catch {
      return typeof doc === 'string' ? doc : '';
    }
  }

  if (typeof parsed !== 'object' || parsed === null) return '';

  const pmDoc = parsed as PMNode;
  if (pmDoc.type !== 'doc') return '';

  return renderPMNodeMarkdown(pmDoc, options);
}

/**
 * Auto-detects whether block_data is BlockNote or ProseMirror format
 * and converts it to Markdown using the appropriate converter.
 */
export function convertBlockContentToMarkdown(blockData: unknown, options?: RichTextRenderOptions): string {
  validateRenderOptions(options);
  if (!blockData) return '';

  let parsed: unknown = blockData;
  if (typeof blockData === 'string') {
    try {
      parsed = JSON.parse(blockData);
    } catch {
      return convertBlockNoteToMarkdown(blockData, options);
    }
  }

  // ProseMirror format: {type: 'doc', content: [...]}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const maybeDoc = parsed as { type?: string };
    if (maybeDoc.type === 'doc') {
      return convertProseMirrorToMarkdown(parsed, options);
    }
  }

  // BlockNote format: [{type: '...', props: {...}, content: [...]}]
  return convertBlockNoteToMarkdown(blockData, options);
}

/** Converts block content only when it contains readable content. */
export function getMeaningfulBlockContentMarkdown(blockData: unknown): string | null {
  if (blockData === null || blockData === undefined) return null;
  const markdown = convertBlockContentToMarkdown(blockData);
  const trimmed = markdown.trim();
  return trimmed && !DEBUG_SENTINELS.includes(trimmed) ? markdown : null;
}

/**
 * Auto-detects whether block_data is BlockNote or ProseMirror format
 * and converts it to HTML using the appropriate converter.
 */
export function convertBlockContentToHTML(blockData: unknown, options?: RichTextRenderOptions): string {
  validateRenderOptions(options);
  if (!blockData) return '<p>[No content]</p>';

  let parsed: unknown = blockData;
  if (typeof blockData === 'string') {
    try {
      parsed = JSON.parse(blockData);
    } catch {
      return convertBlockNoteToHTML(blockData, options);
    }
  }

  // ProseMirror format: {type: 'doc', content: [...]}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const maybeDoc = parsed as { type?: string };
    if (maybeDoc.type === 'doc') {
      return convertProseMirrorToHTML(parsed, options);
    }
  }

  // BlockNote format: [{type: '...', props: {...}, content: [...]}]
  return convertBlockNoteToHTML(blockData, options);
}

// ── Structured content → plain text projection ─────────────────────

function inlineContentToPlainText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((item: any) => {
      if (!item || typeof item !== 'object') return '';
      if (item.type === 'link') return inlineContentToPlainText(item.content);
      if (item.type === 'mention') {
        const props = item.props ?? item.attrs ?? {};
        const username = props.username;
        const displayName = props.displayName;
        return username ? `@${username}` : `@[${displayName || 'Unknown'}]`;
      }
      if (typeof item.text === 'string') return item.text;
      if (Array.isArray(item.content)) return inlineContentToPlainText(item.content);
      return '';
    })
    .join('');
}

function blockTextContent(block: any): string {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'table') {
    const rows = Array.isArray(block.content?.rows) ? block.content.rows : [];
    return rows
      .map((row: any) =>
        (Array.isArray(row?.cells) ? row.cells : [])
          .map((cell: unknown) => inlineContentToPlainText(tableCellInlineContent(cell)))
          .join(' | ')
      )
      .join('\n');
  }
  if (Array.isArray(block.content)) return inlineContentToPlainText(block.content);
  if (typeof block.content === 'string') return block.content;
  return '';
}

function collectBlockNoteLines(block: any, lines: string[]): void {
  if (!block || typeof block !== 'object') return;
  lines.push(blockTextContent(block));
  if (Array.isArray(block.children)) {
    for (const child of block.children) {
      collectBlockNoteLines(child, lines);
    }
  }
}

function proseMirrorInlineToPlainText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((node: any) => {
      if (!node || typeof node !== 'object') return '';
      if (node.type === 'text') return node.text ?? '';
      if (node.type === 'hard_break' || node.type === 'hardBreak') return '\n';
      return proseMirrorNodeToPlainText(node);
    })
    .join('');
}

function proseMirrorNodeToPlainText(node: any): string {
  if (!node || typeof node !== 'object') return '';
  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hard_break':
    case 'hardBreak':
      return '\n';
    case 'paragraph':
    case 'heading':
      return proseMirrorInlineToPlainText(node.content);
    case 'code_block':
    case 'codeBlock':
      return (Array.isArray(node.content) ? node.content : []).map((n: any) => n?.text ?? '').join('');
    case 'bullet_list':
    case 'ordered_list':
    case 'bulletList':
    case 'orderedList':
    case 'list_item':
    case 'listItem':
    case 'blockquote':
    case 'doc':
      return (Array.isArray(node.content) ? node.content : []).map(proseMirrorNodeToPlainText).join('\n');
    default:
      if (Array.isArray(node.content)) return proseMirrorInlineToPlainText(node.content);
      if (typeof node.text === 'string') return node.text;
      return '';
  }
}

/**
 * Flattens BlockNote (or ProseMirror) structured content to the plain-text
 * projection stored in `quotes.terms_and_conditions`. Block-level nodes become
 * lines so multiple paragraphs survive a text-only consumer; links flatten to
 * their text.
 */
export function flattenBlockContentToPlainText(blockData: unknown): string {
  if (blockData === null || blockData === undefined) return '';

  let parsed: unknown = blockData;
  if (typeof blockData === 'string') {
    try {
      parsed = JSON.parse(blockData);
    } catch {
      return blockData;
    }
  }

  if (!parsed || typeof parsed !== 'object') return String(parsed ?? '');

  if (!Array.isArray(parsed) && (parsed as { type?: string }).type === 'doc') {
    return proseMirrorNodeToPlainText(parsed);
  }

  if (Array.isArray(parsed)) {
    const lines: string[] = [];
    for (const block of parsed) {
      collectBlockNoteLines(block, lines);
    }
    return lines.join('\n');
  }

  // A lone BlockNote block object (not wrapped in an array).
  if (typeof (parsed as { type?: unknown }).type === 'string') {
    const lines: string[] = [];
    collectBlockNoteLines(parsed, lines);
    return lines.join('\n');
  }

  // Unknown object shape: nothing human-readable to project (never "[object Object]").
  return '';
}

/** Default max length (characters) of the plain-text projection shown on invoices. */
export const BLOCKNOTE_PLAIN_TEXT_MAX_LENGTH = 160;

const looksLikeBlockContent = (value: unknown): boolean => {
  const isBlock = (item: unknown): boolean =>
    Boolean(item) && typeof item === 'object' && !Array.isArray(item) && typeof (item as { type?: unknown }).type === 'string';
  return Array.isArray(value) ? value.length > 0 && value.every(isBlock) : isBlock(value);
};

const truncateAtWordBoundary = (text: string, maxLen: number): string => {
  if (text.length <= maxLen) return text;
  const slice = text.slice(0, Math.max(0, maxLen));
  // Cut back to the last whitespace unless that would discard nearly everything.
  const lastSpace = slice.search(/\s\S*$/);
  const cut = lastSpace > maxLen / 2 ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s.,;:!?-]+$/, '')}…`;
};

/**
 * Converts a ticket/rich-text description to a single-line plain string for
 * contexts that cannot render rich content (invoices, PDFs).
 *
 * Accepts a BlockNote/ProseMirror JSON string, an already-parsed tree, or plain
 * text. Never throws. Idempotent: plain text returns unchanged (whitespace
 * collapsed), so it is safe to apply at both write and read time. A document
 * with only empty blocks yields ''. Output longer than `maxLen` is cut at a word
 * boundary and suffixed with "…".
 */
export function blockNoteToPlainText(value: unknown, maxLen: number = BLOCKNOTE_PLAIN_TEXT_MAX_LENGTH): string {
  try {
    if (value === null || value === undefined) return '';
    let source: unknown = value;
    let structured = typeof value === 'object';
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          // An empty BlockNote document serialises as "[]". It carries no text,
          // so never let it become the literal string "[]".
          if (Array.isArray(parsed) && parsed.length === 0) return '';
          if (looksLikeBlockContent(parsed) || (parsed && (parsed as { type?: unknown }).type === 'doc')) {
            source = parsed;
            structured = true;
          }
        } catch {
          // Not JSON: treat as plain text.
        }
      }
    }
    const raw = structured ? flattenBlockContentToPlainText(source) : String(source);
    const text = raw.replace(/\s+/g, ' ').trim();
    return truncateAtWordBoundary(text, maxLen);
  } catch {
    return '';
  }
}
