import { getSchema, type JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode, NodeType, Schema } from '@tiptap/pm/model';
import {
  blockNoteJsonToProsemirrorJson,
  convertRawMarkdownProsemirror,
  detectBlockContentFormat,
  isRawMarkdownInProsemirror,
  normalizeProsemirrorJson,
  parseBlockContent,
  type BlockContentFormat,
} from './blockContentFormat';
import { createDocumentContentExtensions } from './documentContentExtensions';

export interface ResolvedDocumentContent {
  /**
   * - `ok`: everything stored can be shown.
   * - `empty`: nothing is stored, or nothing visible is.
   * - `degraded`: `doc` holds the text, but some elements or formatting are not supported.
   * - `unreadable`: no document could be built; `text` holds whatever text was found.
   */
  status: 'ok' | 'empty' | 'degraded' | 'unreadable';
  /** Valid for the shared schema. `null` when nothing is stored or it is unreadable. */
  doc: JSONContent | null;
  /** Stored in an older format (BlockNote, raw markdown). An editor may store `doc` in its place. */
  converted: boolean;
  text: string;
}

/**
 * True when an editor could only show part of what is stored, or none of it.
 * Such a document must not be put into an editor: saving it would replace the
 * stored one with less.
 */
export const losesStoredContent = ({ status }: ResolvedDocumentContent): boolean =>
  status === 'degraded' || status === 'unreadable';

let documentSchema: Schema | undefined;
const getDocumentSchema = (): Schema =>
  (documentSchema ??= getSchema(createDocumentContentExtensions({ linkOpenOnClick: false })));

/** Text found anywhere in a stored value, one line per block. */
const collectText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(collectText).filter(Boolean).join('\n');
  }
  if (!value || typeof value !== 'object') return '';
  const { text, content, children } = value as { text?: unknown; content?: unknown; children?: unknown };
  if (typeof text === 'string') return text;
  const inline = Array.isArray(content) && content.every((child) => typeof child?.text === 'string');
  const own = inline ? (content as Array<{ text: string }>).map((child) => child.text).join('') : collectText(content);
  return [own, collectText(children)].filter(Boolean).join('\n');
};

/**
 * Rebuilds the parts of a document the schema refuses, so one unsupported
 * element does not blank the rest: unknown marks are dropped, unknown nodes
 * give way to their children or their text.
 */
const repairForSchema = (doc: JSONContent, schema: Schema): { doc: JSONContent; lossy: boolean } => {
  let lossy = false;

  const repairNode = (node: JSONContent, parent: NodeType | undefined): JSONContent[] => {
    if (node?.type === 'text') {
      // An empty text node carries nothing, but ProseMirror throws on it.
      if (typeof node.text !== 'string' || node.text === '') return [];
      const marks = node.marks?.filter((mark) => mark?.type && schema.marks[mark.type]);
      if (marks && marks.length !== node.marks?.length) lossy = true;
      return [{ ...node, ...(marks ? { marks } : {}) }];
    }

    const type = node?.type ? schema.nodes[node.type] : undefined;
    if (type) {
      return [{ ...node, ...(Array.isArray(node.content) ? { content: repairNodes(node.content, type) } : {}) }];
    }

    lossy = true;
    const children = Array.isArray(node?.content) ? repairNodes(node.content, parent) : [];
    if (children.length > 0) {
      const inline = children.every((child) => child.type && schema.nodes[child.type]?.isInline);
      return inline && !parent?.inlineContent ? [{ type: 'paragraph', content: children }] : children;
    }
    const text = collectText(node);
    if (!text) return [];
    const textNode = { type: 'text', text };
    return [parent?.inlineContent ? textNode : { type: 'paragraph', content: [textNode] }];
  };
  const repairNodes = (nodes: JSONContent[], parent: NodeType | undefined): JSONContent[] =>
    nodes.flatMap((node) => repairNode(node, parent));

  return {
    doc: { type: 'doc', content: repairNodes(Array.isArray(doc.content) ? doc.content : [], schema.nodes.doc) },
    lossy,
  };
};

const hasVisibleContent = (node: ProseMirrorNode): boolean => {
  if (node.textContent.trim()) return true;
  let found = false;
  node.descendants((child) => {
    // An image, a rule, a table or a list shows something even without text.
    if (!child.isText && !child.isTextblock && child.type.name !== 'hardBreak') found = true;
    return !found;
  });
  return found;
};

const toProsemirrorDoc = (
  parsed: unknown,
  format: BlockContentFormat,
): { doc: JSONContent | null; converted: boolean } => {
  if (format === 'blocknote') {
    return { doc: blockNoteJsonToProsemirrorJson(parsed), converted: true };
  }
  // A bare string is text stored without any document around it.
  const doc = typeof parsed === 'string'
    ? {
        type: 'doc',
        content: parsed.split('\n').map((line) => ({
          type: 'paragraph',
          ...(line ? { content: [{ type: 'text', text: line }] } : {}),
        })),
      }
    : format === 'prosemirror' ? normalizeProsemirrorJson(parsed) : null;
  if (isRawMarkdownInProsemirror(doc)) {
    return { doc: convertRawMarkdownProsemirror(doc), converted: true };
  }
  return { doc: doc as JSONContent | null, converted: false };
};

/**
 * Turns stored block data of any format into a document the editors and the
 * viewer can show, and says how much of it survived. Pure: it never writes.
 */
export function resolveStoredDocumentContent(blockData: unknown): ResolvedDocumentContent {
  const format = detectBlockContentFormat(blockData);
  const parsed = parseBlockContent(blockData);
  if (format === 'empty' || parsed === '') {
    return { status: 'empty', doc: null, converted: false, text: '' };
  }

  try {
    const { doc, converted } = toProsemirrorDoc(parsed, format);
    if (doc) {
      const schema = getDocumentSchema();
      const build = (candidate: JSONContent, status: 'ok' | 'degraded'): ResolvedDocumentContent => {
        const node = schema.nodeFromJSON(candidate); // throws on anything the schema refuses
        return {
          status: status === 'ok' && !hasVisibleContent(node) ? 'empty' : status,
          doc: candidate,
          converted,
          text: '',
        };
      };
      try {
        return build(doc, 'ok');
      } catch {
        const repaired = repairForSchema(doc, schema);
        return build(repaired.doc, repaired.lossy ? 'degraded' : 'ok');
      }
    }
  } catch (error) {
    console.error('[resolveStoredDocumentContent] Stored document cannot be shown:', error);
  }
  return { status: 'unreadable', doc: null, converted: false, text: collectText(parsed) };
}
