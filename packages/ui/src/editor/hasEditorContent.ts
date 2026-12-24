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

function descendantHasContent(block: EditorContentBlock): boolean {
  if (!block || typeof block !== 'object') return false;
  // PartialBlock accepts plain text shorthand before BlockNote initializes it.
  return (typeof block.content === 'string' && block.content.trim() !== '') ||
    hasOwnContent(block) || hasMeaningfulDescendants(block);
}

export function hasMeaningfulDescendants(block: { children?: unknown } | null | undefined): boolean {
  return Array.isArray(block?.children) && block.children.some(descendantHasContent);
}

/**
 * True when the editor document holds anything a user would be upset to lose:
 * non-blank text, a mention, a table, or an uploaded media block. Blank
 * placeholder paragraphs do not count.
 */
export function hasEditorContent(blocks: readonly EditorContentBlock[] | null | undefined): boolean {
  return Boolean(blocks?.some(blockHasContent));
}
