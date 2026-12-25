'use client';

import { useEffect, useRef, useState, MutableRefObject, type RefObject } from 'react';
import { Button } from '../components/Button';
import { useTranslation } from '../lib/i18n/client';
import { useTheme } from 'next-themes';
import {
  useCreateBlockNote,
  SuggestionMenuController,
  DefaultReactSuggestionItem,
  GridSuggestionMenuController,
  DefaultReactGridSuggestionItem,
  GridSuggestionMenuProps,
  getDefaultReactSlashMenuItems,
} from "@blocknote/react";
import { BlockNoteView } from '@blocknote/mantine';
import './blocknote-styles.css';
import {
  BlockNoteEditor,
  PartialBlock,
  BlockNoteSchema,
  defaultInlineContentSpecs,
  filterSuggestionItems,
} from '@blocknote/core';
import { TextSelection } from '@tiptap/pm/state';
import { Mention } from './Mention';
import { splitEmbeddedNewlineBlocks } from './normalizeBlocks';
import { hasMeaningfulDescendants } from './hasEditorContent';
import { Emoticon } from './EmoticonExtension';
import { useShortcutScope } from '../keyboard-shortcuts';
import { SnippetPicker } from './SnippetPicker';
import { filterSnippets, stripBlockIds, type EditorSnippet, type EditorSnippetsConfig } from './snippets';

// Debug flag
const DEBUG = false;

// Custom emoji grid that silently hides when no items match, instead of
// showing "No items found" (prevents flash after emoticon conversion).
function EmojiGrid(props: GridSuggestionMenuProps<DefaultReactGridSuggestionItem>) {
  const { items, selectedIndex, onItemClick, columns, loadingState } = props;

  if (items.length === 0 && loadingState === 'loaded') {
    return null;
  }

  if (loadingState === 'loading-initial' || loadingState === 'loading') {
    return <div className="bn-grid-suggestion-menu-loader">Loading...</div>;
  }

  return (
    <div
      id="bn-grid-suggestion-menu"
      className="bn-grid-suggestion-menu"
      role="grid"
      style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}
    >
      {items.map((item, i) => (
        <div
          key={item.id}
          role="option"
          aria-selected={i === selectedIndex}
          className={`bn-grid-suggestion-menu-item${i === selectedIndex ? ' bn-grid-suggestion-menu-item-selected' : ''}`}
          style={{ cursor: 'pointer' }}
          onClick={() => onItemClick?.(item)}
        >
          {item.icon}
        </div>
      ))}
    </div>
  );
}

export interface MentionUser {
  user_id: string;
  display_name: string;
  username?: string | null;
  email: string;
}

interface TextEditorProps {
  id?: string;
  roomName?: string;
  initialContent?: string | PartialBlock[];
  /** Keep a prepared draft's blocks, including intentional spacing and nested content. */
  preserveInitialBlocks?: boolean;
  /** Preserve subtrees during normalization. A ref lets imperative callers opt in before a transaction. */
  preserveNestedContent?: boolean | RefObject<boolean>;
  onContentChange?: (blocks: PartialBlock[]) => void;
  children?: React.ReactNode;
  editorRef?: MutableRefObject<BlockNoteEditor<any, any, any> | null>;
  documentId?: string;
  searchMentions?: (query: string) => Promise<MentionUser[]>;
  placeholder?: string;
  uploadFile?: (file: File, blockId?: string) => Promise<string | Record<string, any>>;
  /** Optionally track an upload until its editor transaction can no longer affect this draft. */
  beginUploadOperation?: () => () => void;
  /** Owns an asynchronous snippet selection through insertion and completion. */
  beginSnippetOperation?: () => { isCurrent: () => boolean; finish: () => void };
  autoFocus?: boolean;
  allowFileAttachments?: boolean;
  /** Extra controls rendered in the footer row next to "Attach files". */
  footerActions?: React.ReactNode;
  /**
   * Caps the editing surface (any CSS length, e.g. '45vh') so long content scrolls inside the
   * editor instead of growing the page. Omit it and the editor keeps filling its container.
   */
  maxHeight?: string;
  /**
   * Reusable-content library (e.g. canned ticket responses). When set the editor gains a "/" slash
   * entry, a toolbar button and the Ctrl/Cmd+J shortcut, all opening a searchable picker. Omit it and
   * the editor is unchanged.
   */
  snippets?: EditorSnippetsConfig;
  /**
   * Whether the document can be edited. Defaults to true. When false the surface renders
   * contenteditable="false" (and aria-readonly), leaves the tab order, and the editing affordances
   * (attach files, slash/mention/emoji menus, snippets, formatting toolbar) are not offered.
   */
  editable?: boolean;
}

const SLASH_SNIPPET_LIMIT = 6;
const SLASH_CACHE_MS = 30_000;

/**
 * Inserts snippet blocks at the cursor. A lone paragraph goes inline (so it can sit mid-sentence);
 * anything richer replaces an empty current block or lands after the current one.
 */
export function insertSnippetBlocks(editor: BlockNoteEditor<any, any, any>, blocks: PartialBlock[]): void {
  const fresh = stripBlockIds(blocks);
  if (fresh.length === 0) return;
  const only = fresh.length === 1 ? (fresh[0] as any) : null;
  if (only && only.type === 'paragraph' && Array.isArray(only.content) && !(only.children?.length)) {
    editor.insertInlineContent(only.content);
    return;
  }
  const current = editor.getTextCursorPosition().block as any;
  const currentIsEmpty =
    current.type === 'paragraph' &&
    (!current.content || current.content.every((c: any) => c.type === 'text' && c.text === '')) &&
    !(current.children?.length);
  if (currentIsEmpty) {
    editor.replaceBlocks([current.id], fresh as any);
  } else {
    editor.insertBlocks(fresh as any, current.id, 'after');
  }
}

export const DEFAULT_BLOCK: PartialBlock[] = [{
  type: "paragraph",
  props: {
    textAlignment: "left",
    backgroundColor: "default",
    textColor: "default"
  },
  content: [{
    type: "text",
    text: "",
    styles: {}
  }]
}];

// Block types whose empty form renders a "Heading" / "List item" / etc.
// placeholder. Trailing instances of these are stripped on save so the
// placeholder ghost text never appears in saved content.
const PLACEHOLDER_PRONE_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'codeBlock',
  'quote',
]);

const MEDIA_BLOCK_TYPES = new Set(['image', 'video', 'audio', 'file']);

const isTextContentItem = (item: any): item is { type: 'text'; text: string; styles: Record<string, unknown> } =>
  item?.type === 'text' && typeof item?.text === 'string';

const blockHasContent = (block: PartialBlock): boolean => {
  if (!block.content) {
    if (typeof block.type === 'string' && MEDIA_BLOCK_TYPES.has(block.type)) {
      const props = block.props as Record<string, unknown> | undefined;
      return Boolean(props?.url || props?.name);
    }
    return false;
  }
  if (Array.isArray(block.content)) {
    return block.content.some((item) => {
      if (isTextContentItem(item)) {
        return item.text.trim() !== '';
      }
      return true;
    });
  }
  return false;
};

function isEmptyPlaceholderBlock(block: PartialBlock): boolean {
  return typeof block?.type === 'string' && PLACEHOLDER_PRONE_BLOCK_TYPES.has(block.type) && !blockHasContent(block);
}

/**
 * Strip trailing empty placeholder-prone blocks (paragraph, heading, list
 * items, code, quote). Leaves media and tables alone — those are intentional
 * even when "empty" — and only trims from the tail so users can keep blank
 * paragraphs between content for spacing.
 */
export function trimTrailingPlaceholderBlocks(
  blocks: PartialBlock[],
  { preserveNestedContent = false } = {},
): PartialBlock[] {
  let i = blocks.length - 1;
  while (i >= 0) {
    const block = blocks[i];
    if (!isEmptyPlaceholderBlock(block) || (preserveNestedContent && hasMeaningfulDescendants(block))) break;
    i--;
  }
  return i >= 0 ? blocks.slice(0, i + 1) : [];
}

function normalizeEditorBlocks(blocks: PartialBlock[], preserveNestedContent: boolean | RefObject<boolean>) {
  const preserveSubtrees = typeof preserveNestedContent === 'boolean' ? preserveNestedContent : preserveNestedContent.current;
  return trimTrailingPlaceholderBlocks(
    splitEmbeddedNewlineBlocks(blocks, { preserveChildSubtrees: preserveSubtrees }),
    { preserveNestedContent: preserveSubtrees },
  );
}

// Create custom schema with mention support
const schema = BlockNoteSchema.create({
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mention: Mention,
  },
});

// Pattern for detecting markdown in pasted text
const markdownPattern = /^#{1,6}\s|^\*\s|^-\s|^\d+\.\s|\*\*[^*]+\*\*|\[.+\]\(.+\)|^```/m;

export default function TextEditor({
  id = 'text-editor',
  roomName,
  initialContent: propInitialContent,
  preserveInitialBlocks = false,
  preserveNestedContent = false,
  onContentChange,
  children,
  editorRef,
  documentId,
  searchMentions,
  placeholder,
  uploadFile,
  beginUploadOperation,
  beginSnippetOperation,
  autoFocus = false,
  allowFileAttachments = false,
  footerActions,
  maxHeight,
  snippets,
  editable = true,
}: TextEditorProps) {
  useShortcutScope('editor');
  const { t } = useTranslation('common');
  const filePickerRef = useRef<HTMLInputElement>(null);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const { resolvedTheme } = useTheme();
  const blockNoteTheme = resolvedTheme === 'dark' ? 'dark' : 'light';
  // Parse initial content and remove empty trailing blocks
  const initialContent = (() => {
    let blocks: PartialBlock[] = [];
    
    if (!propInitialContent) return DEFAULT_BLOCK;
    
    if (Array.isArray(propInitialContent)) {
      blocks = propInitialContent;
    } else {
      try {
        const parsed = JSON.parse(propInitialContent);
        if (Array.isArray(parsed) && parsed.length > 0) {
          blocks = parsed;
        }
      } catch {
        // If string can't be parsed as JSON, create a text block with it
        blocks = [{
          type: "paragraph" as const,
          props: {
            textAlignment: "left" as const,
            backgroundColor: "default" as const,
            textColor: "default" as const
          },
          content: [{
            type: "text" as const,
            text: propInitialContent,
            styles: {}
          }]
        }];
      }
    }

    // If we still have no blocks, return default
    if (blocks.length === 0) {
      return DEFAULT_BLOCK;
    }
    if (preserveInitialBlocks) return blocks;

    const trimmed = normalizeEditorBlocks(blocks, preserveNestedContent);
    // Restore a caret paragraph after a final non-editable media block when reopening.
    if (editable && MEDIA_BLOCK_TYPES.has(trimmed[trimmed.length - 1]?.type ?? '')) {
      return [...trimmed, ...DEFAULT_BLOCK];
    }
    return trimmed.length > 0 ? trimmed : DEFAULT_BLOCK;
  })();

  // Ref for accessing editor instance from ProseMirror handlers
  const bnEditorRef = useRef<BlockNoteEditor<any, any, any> | null>(null);

  // Create editor instance with custom schema and initial content
  const editor = useCreateBlockNote({
    schema,
    initialContent,
    uploadFile: uploadFile ? async (file, blockId) => {
      const finishUpload = beginUploadOperation?.();
      try {
        const result = await uploadFile(file, blockId);
        // Comment files render as download links; images keep BlockNote's inline behavior.
        if (typeof result === 'string' && result.startsWith('/api/documents/download/') && !file.type.startsWith('image/')) {
          return { type: 'file', props: { url: result, name: file.name } };
        }
        return result;
      } finally {
        // BlockNote's paste/drop and file panel insert the result after awaiting
        // this callback. Release after their promise continuations have run.
        if (finishUpload) setTimeout(finishUpload, 0);
      }
    } : undefined,
    placeholders: {
      default: placeholder || "Start typing...",
    },
    domAttributes: {
      editor: {
        class: 'block-note-editor',
        contenteditable: editable ? 'true' : 'false',
        ...(editable ? {} : { 'aria-readonly': 'true' })
      }
    },
    _tiptapOptions: {
      extensions: [Emoticon],
      editorProps: {
        handleDOMEvents: {
          mousedown: (view, event) => {
            // Fix: clicking in empty space to the left/right of text places
            // cursor at the wrong position. Intercept at mousedown to prevent
            // flash, and manually handle drag-to-select from the corrected anchor.
            if (event.detail > 1 || event.shiftKey || event.button !== 0) return false;

            const posInfo = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (!posInfo) return false;

            const { state } = view;
            const $pos = state.doc.resolve(posInfo.pos);

            if (!$pos.parent.isTextblock || $pos.parent.content.size === 0) return false;

            const blockStart = $pos.start();
            if (posInfo.pos !== blockStart) return false;

            const startCoords = view.coordsAtPos(blockStart);
            const endCoords = view.coordsAtPos($pos.end());

            let anchorPos: number | null = null;
            if (event.clientX > endCoords.left) {
              anchorPos = $pos.end(); // right of text → end
            } else if (event.clientX < startCoords.left) {
              anchorPos = blockStart; // left of text → start
            }

            if (anchorPos === null) return false;

            event.preventDefault();
            view.dispatch(
              state.tr.setSelection(TextSelection.create(state.doc, anchorPos))
            );
            view.focus();

            // Handle drag-to-select from the corrected anchor
            const onMouseMove = (e: MouseEvent) => {
              if (view.isDestroyed) return;
              const movePos = view.posAtCoords({ left: e.clientX, top: e.clientY });
              if (movePos) {
                const sel = TextSelection.create(view.state.doc, anchorPos!, movePos.pos);
                view.dispatch(view.state.tr.setSelection(sel));
              }
            };

            const onMouseUp = () => {
              document.removeEventListener('mousemove', onMouseMove);
              document.removeEventListener('mouseup', onMouseUp);
            };

            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);

            return true;
          },
          paste: (_view, event) => {
            // Detect markdown in pasted text and convert to rich blocks.
            // This runs at the DOM level (before BlockNote's internal paste
            // handler) so it reliably intercepts clipboard content regardless
            // of whether BlockNote would otherwise consume the event.
            const plainText = event.clipboardData?.getData('text/plain');
            if (!plainText || !markdownPattern.test(plainText) || !bnEditorRef.current) {
              return false;
            }

            const htmlText = event.clipboardData?.getData('text/html');
            if (htmlText) {
              // If the clipboard carries HTML with semantic block-level markup
              // (headings, lists, etc.), the source app already structured the
              // content — let BlockNote handle it via its default HTML paste.
              const hasSemanticHtml = /<(h[1-6]|ul|ol|li|blockquote|pre|table)[\s>]/i.test(htmlText);
              if (hasSemanticHtml) {
                return false;
              }
              // Otherwise the HTML is trivial wrapping (e.g. VS Code's
              // syntax-highlighted spans) — prefer the markdown conversion.
            }

            event.preventDefault();
            const ed = bnEditorRef.current;
            (async () => {
              try {
                const blocks = await ed.tryParseMarkdownToBlocks(plainText);
                if (blocks && blocks.length > 0) {
                  const currentBlock = ed.getTextCursorPosition().block;
                  ed.replaceBlocks([currentBlock.id], blocks);
                }
              } catch (e) {
                ed.insertInlineContent([{ type: "text", text: plainText, styles: {} }]);
              }
            })();
            return true;
          },
        },
        handlePaste: (view, event, slice) => {
          // Handle pasting into empty blocks
          const { state, dispatch } = view;
          const { selection } = state;
          const $pos = selection.$anchor;
          const parent = $pos.parent;

          if (parent.content.size === 0 && slice.content.size > 0) {
            try {
              const tr = state.tr;
              tr.replace(selection.from, selection.to, slice);
              dispatch(tr);
              return true;
            } catch (error) {
              console.error('Paste error:', error);
              return false;
            }
          }

          // For non-empty blocks, let BlockNote handle it normally
          return false;
        }
      }
    }
  });

  bnEditorRef.current = editor;

  // Get mention menu items based on search query
  const getMentionMenuItems = async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    try {
      const users = await (searchMentions ? searchMentions(query) : Promise.resolve([]));

      const items: DefaultReactSuggestionItem[] = [];

      // Add @everyone option if it matches the query
      if ('everyone'.includes(query.toLowerCase()) || query === '') {
        items.push({
          title: 'Everyone',
          subtext: '@everyone - Mention all internal users',
          onItemClick: () => {
            editor.insertInlineContent([
              {
                type: "mention",
                props: {
                  userId: '@everyone',
                  username: 'everyone',
                  displayName: 'Everyone'
                }
              },
              " ", // Add space after mention
            ]);
          },
        });
      }

      // Add regular user items
      items.push(...users.map((user) => ({
        title: user.display_name,
        subtext: user.username ? `@${user.username}` : user.email,
        onItemClick: () => {
          editor.insertInlineContent([
            {
              type: "mention",
              props: {
                userId: user.user_id,
                username: user.username ?? '',
                displayName: user.display_name
              }
            },
            " ", // Add space after mention
          ]);
        },
      })));

      return items;
    } catch (error) {
      console.error('[TextEditor] Error fetching mention users:', error);
      return [];
    }
  };

  const [snippetPickerOpen, setSnippetPickerOpen] = useState(false);
  const snippetCacheRef = useRef<{ at: number; items: Promise<EditorSnippet[]> } | null>(null);

  const insertSnippet = async (snippet: EditorSnippet) => {
    if (!snippets) return;
    const operation = beginSnippetOperation?.();
    try {
      const blocks = await snippets.resolve(snippet);
      if (operation && (!operation.isCurrent() || !editor.isEditable || (editorRef && editorRef.current !== editor))) return;
      insertSnippetBlocks(editor, blocks);
      try {
        await snippets.onInserted?.(snippet);
      } catch {
        // Recording a use is best-effort; the text is already in the editor.
      }
    } finally {
      operation?.finish();
    }
  };

  const getSlashMenuItems = async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const defaults = filterSuggestionItems(getDefaultReactSlashMenuItems(editor), query);
    if (!snippets) return defaults;
    const group = snippets.labels.slashGroup;
    const browse = filterSuggestionItems(
      [{
        title: snippets.labels.slashBrowse,
        subtext: snippets.labels.slashBrowseHint,
        aliases: ['canned', 'response', 'snippet', 'template', 'reply'],
        group,
        onItemClick: () => setSnippetPickerOpen(true),
      }],
      query
    );
    let matches: DefaultReactSuggestionItem[] = [];
    if (query.trim()) {
      try {
        const cached = snippetCacheRef.current;
        if (!cached || Date.now() - cached.at > SLASH_CACHE_MS) {
          snippetCacheRef.current = { at: Date.now(), items: snippets.load() };
        }
        const library = await snippetCacheRef.current!.items;
        matches = filterSnippets(library, query)
          .slice(0, SLASH_SNIPPET_LIMIT)
          .map((snippet) => ({
            title: snippet.title,
            subtext: snippet.preview,
            group,
            onItemClick: () => {
              insertSnippet(snippet).catch((error) => console.error('[TextEditor] Snippet insert failed:', error));
            },
          }));
      } catch (error) {
        snippetCacheRef.current = null;
        console.error('[TextEditor] Failed to load snippets:', error);
      }
    }
    return [...matches, ...browse, ...defaults];
  };

  // Update editorRef when editor is created
  useEffect(() => {
    if (editorRef) {
      editorRef.current = editor;
    }
    
    // Cleanup editorRef when component unmounts
    return () => {
      if (editorRef?.current === editor) {
        editorRef.current = null;
      }
    };
  }, [editor, editorRef]);

  // Keep the editor's editable state in step with the prop. domAttributes are fixed at creation,
  // so the contenteditable attribute is mirrored onto the DOM directly when the prop changes.
  useEffect(() => {
    if (editor.isEditable !== editable) {
      editor.isEditable = editable;
    }
    const dom = editor.domElement as HTMLElement | undefined;
    if (dom) {
      dom.setAttribute('contenteditable', editable ? 'true' : 'false');
      if (editable) dom.removeAttribute('aria-readonly');
      else dom.setAttribute('aria-readonly', 'true');
    }
  }, [editor, editable]);

  useEffect(() => {
    if (!autoFocus) return;

    const animationFrame = window.requestAnimationFrame(() => {
      editor.focus();
    });
    const timeout = window.setTimeout(() => {
      editor.focus();
    }, 0);

    return () => {
      window.cancelAnimationFrame(animationFrame);
      window.clearTimeout(timeout);
    };
  }, [autoFocus, editor]);

  // Handle content changes
  useEffect(() => {
    if (!editor) return;

    const handleChange = () => {
      if (DEBUG) {
        console.log('TextEditor: Editor content changed:', editor.document);
      }
      if (onContentChange && (!editorRef || editorRef.current === editor)) {
        // Strip empty trailing heading/list/etc. blocks so their placeholder
        // text ("Heading", "List item", ...) doesn't ghost into saved content.
        // Normalize any text items carrying raw "\n" (multi-line paste,
        // programmatic inserts) into separate blocks before saving.
        const trimmed = normalizeEditorBlocks(editor.document as PartialBlock[], preserveNestedContent);
        onContentChange((trimmed.length > 0 ? trimmed : DEFAULT_BLOCK) as any);
      }
    };

    const cleanup = editor.onChange(handleChange);
    return cleanup;
  }, [editor, editorRef, onContentChange, preserveNestedContent]);

  const snippetButton = snippets ? (
    <Button
      id={`${id}-snippets`}
      type="button"
      variant="outline"
      size="sm"
      title={snippets.labels.buttonTooltip}
      aria-label={snippets.labels.buttonTooltip}
      aria-haspopup="dialog"
      onClick={() => setSnippetPickerOpen(true)}
    >
      {snippets.labels.button}
    </Button>
  ) : null;

  return (
    <div
      className="w-full h-full min-w-0"
      data-keyboard-shortcuts-editor-root="true"
      onKeyDownCapture={snippets ? (event) => {
        // Ctrl/Cmd+J opens the snippet picker. Handled here (not in the global shortcut catalog)
        // because it only exists while an editor with a snippet library is focused.
        if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'j') {
          event.preventDefault();
          event.stopPropagation();
          setSnippetPickerOpen(true);
        }
      } : undefined}
    >
      {children}
      {editable && allowFileAttachments && uploadFile && <div className="mb-2 flex items-center gap-2">
        <input id={`${id}-attachment-input`} ref={filePickerRef} type="file" multiple hidden onChange={async event => {
          const files = Array.from(event.target.files || []);
          event.target.value = '';
          const finishUpload = files.length > 0 ? beginUploadOperation?.() : undefined;
          setUploadingFiles(true); setUploadError(null);
          try {
            for (const file of files) {
              const uploaded = await uploadFile(file);
              const block = typeof uploaded === 'string' ? {
                type: file.type.startsWith('image/') ? 'image' : 'file', props: { url: uploaded, name: file.name },
              } : uploaded;
              editor.insertBlocks([block as any], editor.getTextCursorPosition().block, 'after');
            }
          } catch (error) {
            setUploadError(error instanceof Error ? error.message : t('editor.fileUploadFailed', 'File upload failed.'));
          } finally {
            finishUpload?.();
            setUploadingFiles(false);
          }
        }} />
        <Button id={`${id}-attach-files`} type="button" variant="outline" size="sm" disabled={uploadingFiles} onClick={() => filePickerRef.current?.click()}>
          {uploadingFiles ? t('editor.uploadingFiles', 'Uploading files…') : t('editor.attachFiles', 'Attach files')}
        </Button>
        {snippetButton}
        {footerActions}
        {uploadError && <span role="alert" className="text-sm text-[rgb(var(--color-text-700))]">{uploadError}</span>}
      </div>}
      {/* Without the attachment row there is no footer yet; render one so the
          slot still has a home. Omitting the slot leaves the layout unchanged. */}
      {editable && (footerActions || snippetButton) && !(allowFileAttachments && uploadFile) && (
        <div className="mb-2 flex items-center gap-2">{snippetButton}{footerActions}</div>
      )}
      <div
        className={`min-h-[100px] ${maxHeight ? '' : 'h-full '}w-full editor-paper border border-[rgb(var(--color-border-200))] rounded-lg p-4 overflow-auto min-w-0`}
        style={maxHeight ? { maxHeight } : undefined}
        onDragStart={(e) => {
          // Only prevent drag from elements with draggable="true" attribute (the drag handle)
          const target = e.target as HTMLElement;
          if (target.getAttribute('draggable') === 'true') {
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      >
        <BlockNoteView
          editor={editor}
          theme={blockNoteTheme}
          emojiPicker={false}
          slashMenu={editable && !snippets}
          className="w-full min-w-0 [&_.ProseMirror]:break-words [&_.ProseMirror]:max-w-full [&_.ProseMirror]:min-w-0 [&_.ProseMirror_a]:text-[rgb(var(--badge-info-text))] [&_.ProseMirror_a]:font-medium [&_.ProseMirror_a]:underline [&_.ProseMirror_a]:decoration-[rgb(var(--badge-info-text)/0.4)] [&_.ProseMirror_a]:underline-offset-2 [&_.ProseMirror_a:hover]:decoration-[rgb(var(--badge-info-text))]"
          editable={editable}
          formattingToolbar={editable}
          style={{
            overflowWrap: 'break-word',
            minWidth: 0
          }}
        >
          {editable && (
            <SuggestionMenuController
              triggerCharacter="@"
              getItems={async (query) => getMentionMenuItems(query)}
            />
          )}
          {editable && snippets && (
            <SuggestionMenuController
              triggerCharacter="/"
              getItems={getSlashMenuItems}
            />
          )}
          {editable && (
            <GridSuggestionMenuController
              triggerCharacter=":"
              columns={10}
              minQueryLength={2}
              gridSuggestionMenuComponent={EmojiGrid}
            />
          )}
        </BlockNoteView>
      </div>
      {snippets && (
        <SnippetPicker
          isOpen={snippetPickerOpen}
          config={snippets}
          onClose={() => {
            setSnippetPickerOpen(false);
            window.setTimeout(() => editor.focus(), 0);
          }}
          onPick={async (snippet) => {
            await insertSnippet(snippet);
            setSnippetPickerOpen(false);
            window.setTimeout(() => editor.focus(), 0);
          }}
        />
      )}
    </div>
  );
}
