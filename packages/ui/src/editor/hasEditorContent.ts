export interface EditorContentBlock {
  type?: string;
  content?: unknown;
  props?: Record<string, unknown>;
  children?: readonly EditorContentBlock[];
}

// LEVERAGE: pattern block-has-content — TextEditor.tsx (blockHasContent) and RichTextViewer.tsx (hasContent) answer the same "is this block non-empty" question; kept dependency-free here so dirty-state checks do not import the whole editor
const MEDIA_BLOCK_TYPES = new Set(['image', 'video', 'audio', 'file']);

function hasOwnContent(block: EditorContentBlock): boolean {
  if (Array.isArray(block.content)) {
    const hasInline = (block.content as Array<{ type?: string; text?: unknown }>).some((item) =>
      item?.type === 'text' && typeof item.text === 'string' ? item.text.trim() !== '' : true,
    );
    if (hasInline) {
      return true;
    }
  } else if (block.content && typeof block.content === 'object') {
    // Table content and other structured inline content is intentional content.
    return true;
  }

  if (typeof block.type === 'string' && MEDIA_BLOCK_TYPES.has(block.type)) {
    const props = block.props;
    if (props?.url || props?.name) {
      return true;
    }
  }

  return false;
}

function blockHasContent(block: EditorContentBlock): boolean {
  return hasOwnContent(block) || (block.children ?? []).some(blockHasContent);
}

function hasNonBlankString(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** Content that can be authored and read in a BlockNote draft, including its shorthand forms. */
export function hasAuthoredEditorContent(value: unknown): boolean {
  if (typeof value === 'string') return hasNonBlankString(value);
  if (Array.isArray(value)) return value.some(hasAuthoredEditorContent);
  if (!value || typeof value !== 'object') return false;

  const node = value as EditorContentBlock & { text?: unknown; rows?: unknown; cells?: unknown };
  if (node.type === 'text') return hasNonBlankString(node.text);
  if (node.type === 'mention') {
    return hasNonBlankString(node.props?.userId) &&
      (hasNonBlankString(node.props?.username) || hasNonBlankString(node.props?.displayName));
  }
  if (node.type && MEDIA_BLOCK_TYPES.has(node.type)) {
    if (hasNonBlankString(node.props?.url) || hasNonBlankString(node.props?.name)) return true;
  }
  if (node.type === 'tableContent') return hasAuthoredEditorContent(node.rows);
  if (Array.isArray(node.cells)) return node.cells.some(hasAuthoredEditorContent);
  return hasAuthoredEditorContent(node.content) || hasMeaningfulDescendants(node);
}

export function hasMeaningfulDescendants(block: { children?: unknown } | null | undefined): boolean {
  return Array.isArray(block?.children) && block.children.some(hasAuthoredEditorContent);
}

/**
 * True when the editor document holds anything a user would be upset to lose:
 * non-blank text, a mention, a table, or an uploaded media block. Blank
 * placeholder paragraphs do not count.
 */
export function hasEditorContent(blocks: readonly EditorContentBlock[] | null | undefined): boolean {
  return Boolean(blocks?.some(blockHasContent));
}
