import type { PartialBlock } from '@blocknote/core';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { convertMarkdownToBlocks } from '@shared/lib/utils/markdownToBlocks';

const DEFAULT_BLOCK: PartialBlock[] = [
  {
    type: 'paragraph',
    props: {
      textAlignment: 'left',
      backgroundColor: 'default',
      textColor: 'default',
    },
    content: [
      {
        type: 'text',
        text: '',
        styles: {},
      },
    ],
  },
];

/**
 * Signature for a BlockNote-serialized description: a JSON array whose first
 * element is an object. Plain text starting with `[` (e.g. `[URGENT] Fix bug`)
 * won't match because the character after `[` isn't `{`, so we avoid a wasted
 * JSON.parse attempt on those descriptions.
 */
const BLOCK_NOTE_JSON_SIGNATURE = /^\s*\[\s*\{/;

/**
 * BlockNote block types whose emptiness is determined by their inline content.
 * Any block type NOT in this set (image, table, video, audio, file, codeBlock,
 * embed, etc.) is inherently non-empty — even when it has no `content` array.
 */
const TEXT_CONTAINER_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'quote',
]);

/**
 * Parse a task description string into BlockNote blocks.
 * Handles:
 * - null/undefined/empty -> default empty block
 * - JSON array string (BlockNote format) -> parsed blocks
 * - Plain text string -> wrapped in a paragraph block
 */
export function parseTaskRichTextContent(
  content: string | null | undefined,
): PartialBlock[] {
  if (!content) {
    return structuredClone(DEFAULT_BLOCK);
  }

  const trimmed = content.trim();
  if (!trimmed) {
    return structuredClone(DEFAULT_BLOCK);
  }

  if (BLOCK_NOTE_JSON_SIGNATURE.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as PartialBlock[];
      }
    } catch {
      // Fall through to plain text handling
    }
  }

  // Markdown-only writers (REST/workflows) do not carry editor JSON. Recover
  // standalone images from their projection without changing legacy plain text.
  if (/^\s*!\[.*?\]\(.*?\)\s*$/m.test(content)) {
    return convertMarkdownToBlocks(content) as PartialBlock[];
  }

  // Plain text: wrap in a paragraph block
  return [
    {
      type: 'paragraph',
      props: {
        textAlignment: 'left',
        backgroundColor: 'default',
        textColor: 'default',
      },
      content: [
        {
          type: 'text',
          text: content,
          styles: {},
        },
      ],
    },
  ];
}

/**
 * Serialize BlockNote blocks to a JSON string for database storage.
 */
export function serializeTaskRichTextContent(content: PartialBlock[]): string {
  return JSON.stringify(content);
}

/**
 * Serialize BlockNote blocks into both storage formats:
 *   - description: markdown string (for search/display/portability)
 *   - description_rich_text: BlockNote JSON string (for editor round-tripping)
 *
 * Returns null values when the content is empty.
 */
export function serializeTaskDescriptions(
  content: PartialBlock[],
): { description: string | null; description_rich_text: string | null } {
  if (isTaskRichTextEmpty(content)) {
    return { description: null, description_rich_text: null };
  }
  return {
    description: convertBlockNoteToMarkdown(content),
    description_rich_text: serializeTaskRichTextContent(content),
  };
}

/**
 * Extract the display text from a single inline content item.
 * Handles text nodes, mentions, links, and other inline types.
 */
function extractInlineText(item: any): string {
  if (!item) return '';
  if (typeof item.text === 'string') return item.text;
  // Mention nodes store display info in props
  if (item.type === 'mention') {
    const name = item.props?.displayName || item.props?.username || '';
    return name ? `@${name}` : '';
  }
  // Link nodes have nested content
  if (item.type === 'link' && Array.isArray(item.content)) {
    return item.content.map(extractInlineText).join('');
  }
  return '';
}

/**
 * Check if a single inline content item has meaningful content.
 */
function hasInlineContent(item: any): boolean {
  if (!item) return false;
  if (typeof item.text === 'string' && item.text.trim() !== '') return true;
  // Non-text inline types (mentions, links, etc.) count as content
  if (item.type && item.type !== 'text') return true;
  return false;
}

/**
 * Collect one line per block, descending into nested (indented) child blocks so
 * their text is not dropped from the plain-text rendering.
 */
function collectBlockLines(block: any, lines: string[], includeImages = false): void {
  if (!block) return;

  if (includeImages && block.type === 'image' && block.props?.url) {
    lines.push(`![${block.props.caption || block.props.name || ''}](${block.props.url})`);
  }

  if (Array.isArray(block.content)) {
    lines.push(block.content.map(extractInlineText).join(''));
  }

  if (Array.isArray(block.children)) {
    for (const child of block.children) {
      collectBlockLines(child, lines, includeImages);
    }
  }
}

/**
 * Extract plain text from a task description for display in cards, lists, and search.
 * Handles both BlockNote JSON and plain text strings.
 * Exports opt into image captions and URLs; text previews retain their existing projection.
 */
export function extractTaskDescriptionText(description: string | null | undefined, includeImages = false): string {
  if (!description) return '';

  const trimmed = description.trim();
  if (!trimmed) return '';

  if (BLOCK_NOTE_JSON_SIGNATURE.test(trimmed)) {
    try {
      const blocks = JSON.parse(trimmed);
      if (!Array.isArray(blocks)) return description;

      const lines: string[] = [];
      for (const block of blocks) {
        collectBlockLines(block, lines, includeImages);
      }
      return lines.join('\n').trim();
    } catch {
      return description;
    }
  }

  if (!includeImages && /!\[.*?\]\(.*?\)/.test(description)) {
    return description.replace(/!\[(?:\\.|[^\]])*\]\([^)]*\)/g, '').trim();
  }
  return description;
}

/**
 * Check if a block carries content of its own, or nests a child block that
 * does. A text container with blank inline content can still hold indented
 * children (a list item with sub-items, a paragraph with a nested image).
 */
function blockHasMeaningfulContent(block: any): boolean {
  if (!block) return false;

  const blockType = block.type;

  // Non-text block types (image, table, video, audio, file, codeBlock, etc.)
  // are inherently non-empty even without an inline content array.
  if (blockType && !TEXT_CONTAINER_BLOCK_TYPES.has(blockType)) {
    return true;
  }

  if (Array.isArray(block.content) && (block.content as any[]).some(hasInlineContent)) {
    return true;
  }

  return Array.isArray(block.children)
    && (block.children as any[]).some((child) => blockHasMeaningfulContent(child));
}

/**
 * Check if a BlockNote content array represents empty content (no real text,
 * inline elements, or non-text blocks like images/tables/embeds) at any
 * nesting depth.
 */
export function isTaskRichTextEmpty(content: PartialBlock[]): boolean {
  if (!content || content.length === 0) return true;

  return !content.some((block) => blockHasMeaningfulContent(block));
}
