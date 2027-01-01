'use client';

import { useEffect, useId, useRef, useState, MutableRefObject } from 'react';
import { Button } from '../components/Button';
import { FormFieldBoundary, useFormFieldControl } from '../components/FormFieldContext';
import { useFocusWithin } from '../lib/useFocusWithin';
import { cn } from '../lib/utils';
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
  BlockNoteViewEditor,
  FormattingToolbar,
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
import { Emoticon } from './EmoticonExtension';
import { useShortcutScope } from '../keyboard-shortcuts';
import { SnippetPicker } from './SnippetPicker';
import { filterSnippets, stripBlockIds, type EditorSnippet, type EditorSnippetsConfig } from './snippets';

// Debug flag
const DEBUG = false;

// Custom emoji grid that silently hides when no items match, instead of
// showing "No items found" (prevents flash after emoticon conversion).
function EmojiGrid(props: GridSuggestionMenuProps<DefaultReactGridSuggestionItem>) {
  const { t } = useTranslation('common');
  const { items, selectedIndex, onItemClick, columns, loadingState } = props;

  if (items.length === 0 && loadingState === 'loaded') {
    return null;
  }

  if (loadingState === 'loading-initial' || loadingState === 'loading') {
    return <div className="bn-grid-suggestion-menu-loader">{t('status.loading', 'Loading...')}</div>;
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
  onContentChange?: (blocks: PartialBlock[]) => void;
  children?: React.ReactNode;
  editorRef?: MutableRefObject<BlockNoteEditor<any, any, any> | null>;
  documentId?: string;
  searchMentions?: (query: string) => Promise<MentionUser[]>;
  /** Offers "@everyone" in the mention menu. Defaults to true; turn off where a broadcast mention is refused. */
  allowEveryoneMention?: boolean;
  placeholder?: string;
  uploadFile?: (file: File, blockId?: string) => Promise<string | Record<string, any>>;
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

/**
 * Strip trailing empty placeholder-prone blocks (paragraph, heading, list
 * items, code, quote). Leaves media and tables alone — those are intentional
 * even when "empty" — and only trims from the tail so users can keep blank
 * paragraphs between content for spacing.
 */
export function trimTrailingPlaceholderBlocks(blocks: PartialBlock[]): PartialBlock[] {
  let i = blocks.length - 1;
  while (i >= 0) {
    const block = blocks[i];
    const isTrimmable =
      typeof block.type === 'string' && PLACEHOLDER_PRONE_BLOCK_TYPES.has(block.type);
    if (!isTrimmable) break;
    if (blockHasContent(block)) break;
    i--;
  }
  return i >= 0 ? blocks.slice(0, i + 1) : [];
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

/**
 * The shared rich text editor, in one of two kinds that it picks itself:
 * - `field`, inside a `FormField`: looks and stands like the inputs around it. No block side menu,
 *   and the toolbar shows under the text while the field has focus.
 * - `writing`, everywhere else (comments, notes, documents): the wide gutter with the side menu and
 *   the toolbar that floats over a selection.
 */
export default function TextEditor({
  id = 'text-editor',
  roomName,
  initialContent: propInitialContent,
  onContentChange,
  children,
  editorRef,
  documentId,
  searchMentions,
  allowEveryoneMention = true,
  placeholder,
  uploadFile,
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

    const trimmed = trimTrailingPlaceholderBlocks(splitEmbeddedNewlineBlocks(blocks));
    // BlockNote adds a caret paragraph after a media insertion. Restore it on
    // reopen so a user can paste again after a final, non-editable media block.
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
      const result = await uploadFile(file, blockId);
      // Comment files render as download links; images keep BlockNote's inline behavior.
      if (typeof result === 'string' && result.startsWith('/api/documents/download/') && !file.type.startsWith('image/')) {
        return { type: 'file', props: { url: result, name: file.name } };
      }
      return result;
    } : undefined,
    placeholders: {
      default: placeholder || t('editor.placeholder', 'Start typing...'),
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

  const contentId = useId();
  const field = useFormFieldControl(contentId, () => editor.focus());
  const isField = field.inField;
  const { labelId, required, invalid } = field;
  const describedBy = field.aria['aria-describedby'];
  const { focused, focusProps } = useFocusWithin();
  const frameRef = useRef<HTMLDivElement>(null);

  // Get mention menu items based on search query
  const getMentionMenuItems = async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    try {
      const users = await (searchMentions ? searchMentions(query) : Promise.resolve([]));

      const items: DefaultReactSuggestionItem[] = [];

      // Add @everyone option if it matches the query
      if (allowEveryoneMention && ('everyone'.includes(query.toLowerCase()) || query === '')) {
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
    const blocks = await snippets.resolve(snippet);
    insertSnippetBlocks(editor, blocks);
    try {
      await snippets.onInserted?.(snippet);
    } catch {
      // Recording a use is best-effort; the text is already in the editor.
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
      if (editorRef) {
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

  // The editing surface is BlockNote's own element, so the field's wiring is mirrored onto it too.
  // `editor.domElement` is only set a moment after the element is there.
  useEffect(() => {
    const dom = frameRef.current?.querySelector('.bn-editor');
    if (!isField || !dom) return;
    const attributes: Record<string, string | undefined> = {
      id: contentId,
      'aria-multiline': 'true',
      'aria-labelledby': labelId,
      'aria-describedby': describedBy,
      'aria-required': required ? 'true' : undefined,
      'aria-invalid': invalid ? 'true' : undefined,
    };
    for (const [name, value] of Object.entries(attributes)) {
      if (value) dom.setAttribute(name, value);
      else dom.removeAttribute(name);
    }
  }, [editable, isField, contentId, labelId, describedBy, required, invalid]);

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
      if (onContentChange) {
        // Strip empty trailing heading/list/etc. blocks so their placeholder
        // text ("Heading", "List item", ...) doesn't ghost into saved content.
        // Normalize any text items carrying raw "\n" (multi-line paste,
        // programmatic inserts) into separate blocks before saving.
        const trimmed = trimTrailingPlaceholderBlocks(
          splitEmbeddedNewlineBlocks(editor.document as PartialBlock[])
        );
        onContentChange((trimmed.length > 0 ? trimmed : DEFAULT_BLOCK) as any);
      }
    };

    const cleanup = editor.onChange(handleChange);
    return cleanup;
  }, [editor, onContentChange]);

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

  const menus = (
    <>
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
    </>
  );

  return (
    <div
      className="w-full h-full min-w-0"
      data-editor-kind={isField ? 'field' : 'writing'}
      {...(isField ? focusProps : {})}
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
          } finally { setUploadingFiles(false); }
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
        ref={frameRef}
        className={isField
          ? cn(
              'flex min-h-[100px] w-full min-w-0 flex-col editor-paper rounded-lg border border-border focus-within:outline focus-within:outline-2 focus-within:outline-[rgb(var(--color-primary-500))]',
              !maxHeight && 'h-full',
              invalid && 'border-destructive',
            )
          : `min-h-[100px] ${maxHeight ? '' : 'h-full '}w-full editor-paper border border-[rgb(var(--color-border-200))] rounded-lg p-4 overflow-auto min-w-0`}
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
          renderEditor={!isField}
          sideMenu={!isField}
          className={cn(isField && 'flex min-h-0 flex-1 flex-col', "w-full min-w-0 [&_.ProseMirror]:break-words [&_.ProseMirror]:max-w-full [&_.ProseMirror]:min-w-0 [&_.ProseMirror_a]:text-[rgb(var(--badge-info-text))] [&_.ProseMirror_a]:font-medium [&_.ProseMirror_a]:underline [&_.ProseMirror_a]:decoration-[rgb(var(--badge-info-text)/0.4)] [&_.ProseMirror_a]:underline-offset-2 [&_.ProseMirror_a:hover]:decoration-[rgb(var(--badge-info-text))]")}
          editable={editable}
          formattingToolbar={editable && !isField}
          style={{
            overflowWrap: 'break-word',
            minWidth: 0
          }}
        >
          {isField ? (
            <>
              <div className="flex min-h-0 flex-1 flex-col overflow-auto rounded-lg">
                <BlockNoteViewEditor>{menus}</BlockNoteViewEditor>
              </div>
              {editable && focused && (
                <div
                  // The toolbar's own handler keeps Tab inside it. In a form Tab goes on to the next field.
                  onKeyDown={(event) => { if (event.key === 'Tab') event.stopPropagation(); }}
                  className="relative border-t border-[rgb(var(--color-border-200))]"
                  data-editor-toolbar
                >
                  <FormattingToolbar />
                </div>
              )}
            </>
          ) : menus}
        </BlockNoteView>
      </div>
      {snippets && (
        <FormFieldBoundary>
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
        </FormFieldBoundary>
      )}
    </div>
  );
}
