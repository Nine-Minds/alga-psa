'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import { useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import '@blocknote/core/fonts/inter.css';
import './blocknote-styles.css';
import {
  BlockNoteSchema,
  defaultInlineContentSpecs,
  type PartialBlock,
} from '@blocknote/core';
import { Mention } from './Mention';
import { splitEmbeddedNewlineBlocks } from './normalizeBlocks';
import { hasMeaningfulDescendants } from './hasEditorContent';
import styles from './TicketDetails.module.css';
import dynamic from 'next/dynamic';
import { useTranslation } from '../lib/i18n/client';

export interface RichTextViewerProps {
  id?: string;
  content: string | PartialBlock[];
  className?: string;
  /** Keep a trailing parent with meaningful descendants. */
  preserveNestedContent?: boolean;
}

const schema = BlockNoteSchema.create({
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mention: Mention,
  },
});

const DEFAULT_EMPTY_BLOCK: PartialBlock[] = [
  {
    type: 'paragraph' as const,
    props: {
      textAlignment: 'left' as const,
      backgroundColor: 'default' as const,
      textColor: 'default' as const,
    },
    content: [
      {
        type: 'text' as const,
        text: '',
        styles: {},
      },
    ],
  },
];

const MARKDOWN_PATTERN = /^#{1,6}\s|^\*\s|^-\s|^\d+\.\s|\*\*[^*]+\*\*|\[.+\]\(.+\)|^```/m;
const URL_REGEX = /(?:https?:\/\/|www\.)[^\s<>)"'\]]+/g;

/**
 * Check if parsed blocks contain plain text with markdown syntax.
 * This handles the case where content was stored as BlockNote JSON but the
 * text within the blocks was never converted from markdown.
 */
function blocksContainRawMarkdown(blocks: PartialBlock[]): string | null {
  // If there are already non-paragraph block types (headings, lists, etc.)
  // then the content is already structured — no need to re-parse
  if (blocks.some((b) => b.type && b.type !== 'paragraph')) return null;

  // BlockNote-authored blocks always carry `props` with default values
  // (textAlignment, backgroundColor, textColor). Raw markdown-in-JSON
  // stored from imports or legacy data never has these props. If blocks
  // have BlockNote props, they were created by the editor and should not
  // be re-parsed as markdown (even if the text happens to contain
  // markdown-like characters such as `**` or `*`).
  const hasBlockNoteProps = blocks.some((b) => {
    const props = b.props as Record<string, unknown> | undefined;
    return props && ('textAlignment' in props || 'backgroundColor' in props || 'textColor' in props);
  });
  if (hasBlockNoteProps) return null;

  const lines: string[] = [];
  for (const block of blocks) {
    if (!Array.isArray(block.content) || block.content.length === 0) {
      lines.push('');
      continue;
    }

    const items = block.content as any[];
    // If any item is not plain text (e.g. link, mention, styled text),
    // this content is already formatted
    if (items.some((item) => item.type !== 'text')) return null;
    const hasAppliedStyles = items.some((item) => {
      if (!item.styles) return false;
      return Object.values(item.styles).some((v) => v === true || (typeof v === 'string' && v !== ''));
    });
    if (hasAppliedStyles) return null;

    lines.push(items.map((item) => item.text || '').join(''));
  }

  // Smart join: single \n between consecutive list items (flat list),
  // double \n\n between other blocks (paragraph separation)
  const isListLine = (line: string) => /^[-*+]\s|^\d+\.\s/.test(line.trim());
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    parts.push(lines[i]);
    if (i < lines.length - 1) {
      parts.push(isListLine(lines[i]) && isListLine(lines[i + 1]) ? '\n' : '\n\n');
    }
  }
  const fullText = parts.join('');
  return MARKDOWN_PATTERN.test(fullText) ? fullText : null;
}

/**
 * Walk through block content and convert plain-text URLs to link inline content.
 */
function autolinkBlocks(blocks: PartialBlock[]): PartialBlock[] {
  return blocks.map((block) => {
    if (!block.content || !Array.isArray(block.content)) return block;

    const newContent: any[] = [];
    let changed = false;

    for (const item of block.content as any[]) {
      // Only process text items (skip links, mentions, etc.)
      if (item.type !== 'text' || !item.text || typeof item.text !== 'string') {
        newContent.push(item);
        continue;
      }

      const text = item.text as string;
      const segments = splitTextByUrls(text, item.styles || {});

      if (segments.length === 1 && segments[0].type === 'text') {
        newContent.push(item);
      } else {
        newContent.push(...segments);
        changed = true;
      }
    }

    const processedBlock = changed ? { ...block, content: newContent } as PartialBlock : block;

    // Recurse into children
    if (processedBlock.children && Array.isArray(processedBlock.children) && processedBlock.children.length > 0) {
      return { ...processedBlock, children: autolinkBlocks(processedBlock.children as PartialBlock[]) } as PartialBlock;
    }

    return processedBlock;
  });
}

function splitTextByUrls(text: string, itemStyles: Record<string, unknown>): any[] {
  const segments: any[] = [];
  let lastIndex = 0;

  URL_REGEX.lastIndex = 0;
  let match;
  while ((match = URL_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        text: text.slice(lastIndex, match.index),
        styles: itemStyles,
      });
    }

    const url = match[0];
    const href = url.startsWith('www.') ? `https://${url}` : url;
    segments.push({
      type: 'link',
      href,
      content: [{ type: 'text', text: url, styles: itemStyles }],
    });

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({
      type: 'text',
      text: text.slice(lastIndex),
      styles: itemStyles,
    });
  }

  return segments.length > 0 ? segments : [{ type: 'text', text, styles: itemStyles }];
}

/**
 * Trim trailing empty placeholder-prone blocks (paragraph, heading, list
 * items, code, quote). Mirrors the on-save normalization in TextEditor so
 * legacy comments saved before the trim was applied don't show ghost
 * "Heading" / "List item" placeholder text. Media and tables are preserved.
 */
const PLACEHOLDER_PRONE_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'codeBlock',
  'quote',
]);

function trimTrailingEmpty(blocks: PartialBlock[], preserveNestedContent: boolean): PartialBlock[] {
  if (blocks.length === 0) return DEFAULT_EMPTY_BLOCK;

  const isTextContent = (
    item: unknown
  ): item is { type: 'text'; text: string; styles: Record<string, unknown> } => {
    return typeof item === 'object' && item !== null && (item as any).type === 'text' && typeof (item as any).text === 'string';
  };

  const hasContent = (candidate: PartialBlock): boolean => {
    if (!candidate.content) return false;
    if (!Array.isArray(candidate.content)) return false;
    return candidate.content.some((item) => {
      if (isTextContent(item)) {
        return item.text.trim() !== '';
      }
      return true;
    });
  };

  let i = blocks.length - 1;
  while (i >= 0) {
    const block = blocks[i];
    const isTrimmable =
      typeof block.type === 'string' && PLACEHOLDER_PRONE_BLOCK_TYPES.has(block.type);
    if (!isTrimmable) break;
    if (hasContent(block) || (preserveNestedContent && hasMeaningfulDescendants(block))) break;
    i--;
  }

  return i >= 0 ? blocks.slice(0, i + 1) : DEFAULT_EMPTY_BLOCK;
}

/**
 * Sanitize blocks so they are safe for BlockNote's `initialContent`.
 * Converts content items with non-string `text` to strings, and
 * falls back to a plain paragraph for blocks with unrecognised types.
 */
function sanitizeBlocks(blocks: PartialBlock[]): PartialBlock[] {
  if (!Array.isArray(blocks) || blocks.length === 0) return DEFAULT_EMPTY_BLOCK;

  const KNOWN_BLOCK_TYPES = new Set([
    'paragraph', 'heading', 'bulletListItem', 'numberedListItem',
    'checkListItem', 'table', 'image', 'video', 'audio', 'file',
    'codeBlock',
  ]);

  const sanitized: PartialBlock[] = [];

  for (const block of blocks) {
    // If block is not an object, skip it
    if (!block || typeof block !== 'object') continue;

    // If block type is unknown, try to extract text and wrap in a paragraph
    if (block.type && !KNOWN_BLOCK_TYPES.has(block.type)) {
      const text = extractTextFromBlock(block);
      if (text) {
        sanitized.push({
          type: 'paragraph' as const,
          content: [{ type: 'text' as const, text, styles: {} }],
        });
      }
      continue;
    }

    // Sanitize content items
    if (Array.isArray(block.content)) {
      const cleanContent = (block.content as any[]).map((item) => {
        if (item && item.type === 'text' && typeof item.text !== 'string') {
          return { ...item, text: item.text != null ? String(item.text) : '' };
        }
        return item;
      });
      sanitized.push({ ...block, content: cleanContent } as PartialBlock);
    } else {
      sanitized.push(block);
    }
  }

  return sanitized.length > 0 ? sanitized : DEFAULT_EMPTY_BLOCK;
}

function extractTextFromBlock(block: PartialBlock): string {
  if (!block.content || !Array.isArray(block.content)) return '';
  return (block.content as any[])
    .map((item) => {
      if (typeof item?.text === 'string') return item.text;
      if (item?.text != null) return String(item.text);
      return '';
    })
    .join('');
}

/**
 * Recursively extract text from a ProseMirror/Tiptap JSON document.
 */
function extractTextFromProseMirror(node: any): string {
  if (!node) return '';
  if (typeof node.text === 'string') return node.text;
  if (Array.isArray(node.content)) {
    return node.content.map(extractTextFromProseMirror).join(
      node.type === 'doc' || node.type === 'paragraph' ? '\n' : ''
    );
  }
  return '';
}

type MarkdownTranslator = (key: string, options: { defaultValue: string }) => string;

/**
 * Convert ProseMirror inline content (text nodes with marks) to markdown.
 */
function pmInlineToMarkdown(nodes: any[] | undefined, t: MarkdownTranslator): string {
  if (!nodes) return '';
  return nodes.map((node) => {
    if (node.type === 'text' && typeof node.text === 'string') {
      let text = node.text;
      if (node.marks) {
        for (const mark of node.marks) {
          switch (mark.type) {
            case 'bold': text = `**${text}**`; break;
            case 'italic': text = `*${text}*`; break;
            case 'code': text = `\`${text}\``; break;
            case 'strike': text = `~~${text}~~`; break;
            case 'link': {
              const href = mark.attrs?.href || '';
              text = `[${text}](${href})`;
              break;
            }
          }
        }
      }
      return text;
    }
    if (node.type === 'hardBreak' || node.type === 'hard_break') return '\n';
    if (node.type === 'mention') {
      const label = node.attrs?.displayName || node.attrs?.username || t('common:editor.mentions.fallback', { defaultValue: 'mention' });
      return `@${label}`;
    }
    return '';
  }).join('');
}

/**
 * Convert a ProseMirror JSON document to markdown text.
 * Preserves headings, lists, code blocks, blockquotes, inline formatting, etc.
 */
export function prosemirrorToMarkdown(
  doc: any,
  t: MarkdownTranslator = (_key, options) => options.defaultValue,
): string {
  if (!doc || !Array.isArray(doc.content)) return '';

  const renderNode = (node: any): string => {
    switch (node.type) {
      case 'paragraph':
        return pmInlineToMarkdown(node.content, t);

      case 'heading': {
        const level = node.attrs?.level || 1;
        return '#'.repeat(level) + ' ' + pmInlineToMarkdown(node.content, t);
      }

      case 'bulletList':
      case 'bullet_list':
        return (node.content || []).map((li: any) => {
          const inner = (li.content || [])
            .map((child: any) => {
              if (child.type === 'paragraph') return pmInlineToMarkdown(child.content, t);
              return renderNode(child);
            })
            .join('\n');
          return `- ${inner}`;
        }).join('\n');

      case 'orderedList':
      case 'ordered_list': {
        let num = Number(node.attrs?.order ?? node.attrs?.start ?? 1);
        return (node.content || []).map((li: any) => {
          const inner = (li.content || [])
            .map((child: any) => {
              if (child.type === 'paragraph') return pmInlineToMarkdown(child.content, t);
              return renderNode(child);
            })
            .join('\n');
          return `${num++}. ${inner}`;
        }).join('\n');
      }

      case 'codeBlock':
      case 'code_block': {
        const lang = node.attrs?.language || '';
        const code = (node.content || []).map((n: any) => n.text || '').join('\n');
        return '```' + lang + '\n' + code + '\n```';
      }

      case 'blockquote':
        return (node.content || []).map((child: any) => {
          const text = child.type === 'paragraph'
            ? pmInlineToMarkdown(child.content, t)
            : renderNode(child);
          return text.split('\n').map((line: string) => `> ${line}`).join('\n');
        }).join('\n');

      case 'horizontalRule':
      case 'horizontal_rule':
        return '---';

      case 'image': {
        const src = node.attrs?.src || node.props?.url || '';
        if (!src) return '';
        const alt = node.attrs?.alt || node.attrs?.title || node.props?.caption || '';
        return `![${alt}](${src})`;
      }

      default:
        if (node.content) {
          return node.content.map(renderNode).join('\n');
        }
        return '';
    }
  };

  return doc.content.map(renderNode).join('\n\n');
}

/**
 * Error boundary that catches BlockNote render errors and shows the content
 * as plain text instead.
 */
class RichTextErrorBoundary extends React.Component<
  { children: React.ReactNode; fallbackText?: string },
  { hasError: boolean }
> {
  constructor(props: { children: React.ReactNode; fallbackText?: string }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="w-full text-sm text-[rgb(var(--color-text-700))] whitespace-pre-wrap break-words">
          {this.props.fallbackText || ''}
        </div>
      );
    }
    return this.props.children;
  }
}

function RichTextViewerInternal({
  id = 'rich-text-viewer',
  content,
  className = '',
  preserveNestedContent = false,
}: RichTextViewerProps) {
  const { t } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const blockNoteTheme = resolvedTheme === 'dark' ? 'dark' : 'light';
  const [markdownBlocks, setMarkdownBlocks] = useState<PartialBlock[] | null>(null);

  // Synchronous parse: JSON blocks or detect raw markdown string
  const { syncBlocks, rawMarkdown } = useMemo(() => {
    const parseBlocks = (blocks: PartialBlock[]) => {
      // Reparsing as markdown flattens the block tree.
      const markdown = preserveNestedContent && blocks.some(hasMeaningfulDescendants)
        ? null
        : blocksContainRawMarkdown(blocks);
      if (markdown) return { syncBlocks: DEFAULT_EMPTY_BLOCK, rawMarkdown: markdown };

      const trimmed = trimTrailingEmpty(
        splitEmbeddedNewlineBlocks(blocks, { preserveChildSubtrees: preserveNestedContent }),
        preserveNestedContent,
      );
      return { syncBlocks: sanitizeBlocks(autolinkBlocks(trimmed)), rawMarkdown: null };
    };

    if (Array.isArray(content)) return parseBlocks(content);

    // Try JSON parse
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed) && parsed.length > 0) return parseBlocks(parsed);
      // Handle ProseMirror/Tiptap JSON format: { type: "doc", content: [...] }
      if (parsed && typeof parsed === 'object' && parsed.type === 'doc' && Array.isArray(parsed.content)) {
        const markdown = prosemirrorToMarkdown(parsed, t);
        if (markdown && markdown.trim()) {
          return { syncBlocks: DEFAULT_EMPTY_BLOCK, rawMarkdown: markdown };
        }
        // Fall back to plain text extraction if markdown conversion yields nothing
        const text = extractTextFromProseMirror(parsed);
        if (text) {
          const plainBlock: PartialBlock[] = [{
            type: 'paragraph' as const,
            content: [{ type: 'text' as const, text, styles: {} }],
          }];
          return { syncBlocks: autolinkBlocks(plainBlock), rawMarkdown: null };
        }
      }
    } catch {
      // Not JSON
    }

    // Check if raw string content looks like markdown or contains URLs
    if (content && (MARKDOWN_PATTERN.test(content) || URL_REGEX.test(content))) {
      return { syncBlocks: DEFAULT_EMPTY_BLOCK, rawMarkdown: content };
    }

    // Plain text fallback — still autolink URLs
    const plainBlock: PartialBlock[] = [
      {
        type: 'paragraph' as const,
        props: {
          textAlignment: 'left' as const,
          backgroundColor: 'default' as const,
          textColor: 'default' as const,
        },
        content: [
          {
            type: 'text' as const,
            text: content,
            styles: {},
          },
        ],
      },
    ];
    return { syncBlocks: autolinkBlocks(plainBlock), rawMarkdown: null };
  }, [content, preserveNestedContent, t]);

  // The blocks to display: markdown-parsed blocks take priority over sync blocks
  const displayBlocks = rawMarkdown ? (markdownBlocks || syncBlocks) : syncBlocks;

  const contentKey = useMemo(() => {
    try {
      return JSON.stringify(displayBlocks);
    } catch {
      return String(Date.now());
    }
  }, [displayBlocks]);

  const isFirstRender = useRef(true);
  const prevContentKey = useRef(contentKey);
  const shouldRemount = !isFirstRender.current && prevContentKey.current !== contentKey;

  useEffect(() => {
    isFirstRender.current = false;
    prevContentKey.current = contentKey;
  }, [contentKey]);

  // Read-only: the empty block BlockNote appends for typing is pure whitespace
  // here, and hiding it with CSS also hid real last blocks ending in a newline.
  const editor = useCreateBlockNote({
    schema,
    initialContent: displayBlocks,
    trailingBlock: false,
  });

  // Async markdown-to-blocks conversion
  useEffect(() => {
    if (!rawMarkdown || !editor) return;

    let cancelled = false;
    (async () => {
      try {
        const blocks = await editor.tryParseMarkdownToBlocks(rawMarkdown);
        if (!cancelled && blocks && blocks.length > 0) {
          setMarkdownBlocks(autolinkBlocks(trimTrailingEmpty(blocks as PartialBlock[], preserveNestedContent)));
        }
      } catch (e) {
        // Markdown parse failed — fall back to plain text with autolink
        if (!cancelled) {
          const fallback: PartialBlock[] = [
            {
              type: 'paragraph' as const,
              props: {
                textAlignment: 'left' as const,
                backgroundColor: 'default' as const,
                textColor: 'default' as const,
              },
              content: [
                {
                  type: 'text' as const,
                  text: rawMarkdown,
                  styles: {},
                },
              ],
            },
          ];
          setMarkdownBlocks(autolinkBlocks(fallback));
        }
      }
    })();

    return () => { cancelled = true; };
  }, [rawMarkdown, editor, preserveNestedContent]);

  // Update editor when display blocks change. Keyed on contentKey (a JSON
  // string) and never on displayBlocks: callers rebuild that array on every
  // render, and replaceBlocks rewrites the whole ProseMirror doc — which wipes
  // the reader's text selection mid-highlight. initialContent already seeded
  // the editor, so the first run is a no-op we skip.
  const appliedContentKey = useRef(contentKey);
  useEffect(() => {
    if (!editor || appliedContentKey.current === contentKey) return;
    appliedContentKey.current = contentKey;
    editor.replaceBlocks(
      editor.document.map((b) => b.id),
      displayBlocks as any
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- displayBlocks is read fresh; contentKey is its stable identity
  }, [editor, contentKey]);

  return (
    <div className={`w-full min-w-0 ${className} ${styles.forceTextBreak}`}>
      <div className="w-full rounded-lg overflow-auto min-w-0">
        <BlockNoteView
          key={shouldRemount ? contentKey : 'stable'}
          editor={editor}
          editable={false}
          formattingToolbar={false}
          theme={blockNoteTheme}
          className="w-full min-w-0"
          style={{
            overflowWrap: 'break-word',
            wordBreak: 'break-word',
            minWidth: 0,
            maxWidth: '100%',
          }}
        />
      </div>
    </div>
  );
}

function RichTextViewerWithBoundary(props: RichTextViewerProps) {
  // Extract plain text for error fallback
  const fallbackText = useMemo(() => {
    try {
      const raw = Array.isArray(props.content) ? props.content : JSON.parse(props.content as string);
      if (Array.isArray(raw)) {
        return raw.map((b: any) => {
          if (!Array.isArray(b?.content)) return '';
          return b.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('');
        }).filter(Boolean).join('\n');
      }
    } catch { /* ignore */ }
    return typeof props.content === 'string' ? props.content : '';
  }, [props.content]);

  return (
    <RichTextErrorBoundary fallbackText={fallbackText}>
      <RichTextViewerInternal {...props} />
    </RichTextErrorBoundary>
  );
}

function RichTextViewerLoading() {
  const { t } = useTranslation('common');
  return <div>{t('status.loading')}</div>;
}

const RichTextViewer = dynamic(() => Promise.resolve(RichTextViewerWithBoundary), {
  ssr: false,
  loading: RichTextViewerLoading,
});

export default RichTextViewer;
