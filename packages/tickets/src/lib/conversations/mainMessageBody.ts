/**
 * Removes from a main-stream message body every upload its reader cannot open, with the name and
 * caption that travel with it. For the response only: a filtered body is never stored.
 * Text an author typed that merely matches a file name is left alone.
 */
import { commentAttachmentFileIds } from '@alga-psa/shared/lib/ticketCommentAttachments';

/** The uploads the reader can open, keyed by the lowercased id their URL carries. */
type ReadableUploads = ReadonlyMap<string, { fileName: string }>;

interface Filter {
  files: ReadableUploads;
  /** Readable uploads the filtered body still shows, so they are not listed a second time. */
  shown: Set<string>;
}

interface BodyNode {
  type?: unknown;
  text?: unknown;
  href?: unknown;
  content?: unknown;
  children?: unknown;
  props?: { url?: unknown };
  attrs?: { src?: unknown; href?: unknown; url?: unknown };
  marks?: Array<{ attrs?: { href?: unknown } }>;
}

/** Blocks the reader gets as a listed file in place of the block. Images stay inline. */
const LISTED_BLOCK_TYPES = new Set(['file', 'video', 'audio']);

// An HTML tag's attributes; a quoted value may hold `>`.
const ATTRS = `(?:"[^"]*"|'[^']*'|[^'">])*`;
const HTML_REFERENCES = [
  new RegExp(`<figure\\b${ATTRS}>[\\s\\S]*?</figure\\s*>`, 'gi'),
  new RegExp(`<(a|video|audio|object|iframe)\\b${ATTRS}>[\\s\\S]*?</\\1\\s*>`, 'gi'),
  new RegExp(`<(?:img|source|embed)\\b${ATTRS}>`, 'gi'),
];
// `[text]`, allowing one level of brackets inside, and `(destination "title")`.
const LABEL = String.raw`\[(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\])*\]`;
const DESTINATION = String.raw`\(\s*(?:<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`;
const INLINE_REFERENCE = new RegExp(`!?${LABEL}${DESTINATION}`, 'g');
const DEFINITION = /^ {0,3}\[((?:[^[\]\\]|\\.)+)\]:[ \t]*\n?[ \t]*(?:<[^<>\n]*>|\S+)(?:[ \t]*\n?[ \t]*(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/gm;
const AUTOLINK = /<[^<>\s"'=]*\/api\/documents\/(?:view|download)\/[^<>\s"']*>/gi;
const UPLOAD_URL = /(?:https?:\/\/[^\s"'<>()[\]]+)?\/api\/documents\/(?:view|download)\/[^\s"'<>()[\]]+/gi;

/** The upload ids a body names, read after JSON unescaping. */
export function messageUploadIds(body: string | null): string[] {
  if (!body) return [];
  const document = parseDocument(body);
  return commentAttachmentFileIds(document ? JSON.stringify(document) : body);
}

function parseDocument(body: string): object | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const isHidden = (value: string, { files }: Filter) => commentAttachmentFileIds(value).some((id) => !files.has(id));

/**
 * Whether a URL is prose of its own. One that is part of a link, definition or attribute we could not
 * take apart stays, so the whole body is withheld rather than left naming the file.
 */
function standsAlone(text: string, start: number, end: number): boolean {
  const before = text.slice(0, start);
  if (before && !/[\s(]$/.test(before)) return false;
  if (/\]\([^)]*$/.test(before) || /\]:\s*$/.test(before)) return false;
  // A closing bracket with no opening one belongs to markup that started elsewhere.
  return text[end] !== ')' || /\([^()]*$/.test(before);
}

/** Markdown, HTML or plain text: a whole body, or a string inside a document. */
function filterText(value: string, filter: Filter): string {
  if (commentAttachmentFileIds(value).length === 0) return value;
  const drop = (reference: string) => isHidden(reference, filter) ? '' : reference;
  let result = HTML_REFERENCES.reduce((text, pattern) => text.replace(pattern, drop), value);

  const hiddenLabels: string[] = [];
  result = result.replace(DEFINITION, (definition, label: string) => {
    if (!isHidden(definition, filter)) return definition;
    hiddenLabels.push(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return '';
  });
  for (const label of hiddenLabels) {
    result = result.replace(new RegExp(`!?${LABEL}\\[${label}\\]|!?\\[${label}\\](?:\\[\\])?(?![[(:])`, 'gi'), '');
  }
  result = result.replace(INLINE_REFERENCE, drop).replace(AUTOLINK, drop)
    .replace(UPLOAD_URL, (url, start: number, text: string) => (
      isHidden(url, filter) && standsAlone(text, start, start + url.length) ? '' : url));

  // Markdown that already displays a readable upload: its image, or a link labelled with its name.
  for (const [reference] of result.matchAll(INLINE_REFERENCE)) {
    for (const id of commentAttachmentFileIds(reference)) {
      const name = filter.files.get(id)?.fileName;
      if (reference.startsWith('!') || reference.startsWith(`[${name}](`)) filter.shown.add(id);
    }
  }
  return result;
}

function linkTargets(node: BodyNode): string[] {
  return [node.href, node.props?.url, node.attrs?.src, node.attrs?.href, node.attrs?.url,
    ...(Array.isArray(node.marks) ? node.marks.map((mark) => mark?.attrs?.href) : [])]
    .flatMap((target) => typeof target === 'string' ? commentAttachmentFileIds(target) : []);
}

function linkText(node: BodyNode): string {
  if (typeof node.text === 'string') return node.text;
  return Array.isArray(node.content) ? node.content.map((item: BodyNode) => item?.text ?? '').join('') : '';
}

/**
 * One value of a BlockNote or ProseMirror document. Returns what takes its place: itself, nothing,
 * or the nested blocks of a block that was removed.
 */
function filterNode(value: unknown, filter: Filter): unknown[] {
  if (typeof value === 'string') return [filterText(value, filter)];
  if (Array.isArray(value)) return [value.flatMap((item) => filterNode(item, filter))];
  if (value === null || typeof value !== 'object') return [value];

  const node = value as BodyNode;
  const targets = linkTargets(node);
  const listed = typeof node.type === 'string' && LISTED_BLOCK_TYPES.has(node.type);
  if (targets.some((id) => !filter.files.has(id)) || (targets.length > 0 && listed)) {
    return Array.isArray(node.children) ? node.children.flatMap((child) => filterNode(child, filter)) : [];
  }
  for (const id of targets) {
    if (node.type === 'image' || linkText(node) === filter.files.get(id)?.fileName) filter.shown.add(id);
  }
  return [Object.fromEntries(Object.entries(node).map(([key, item]) => [key, filterNode(item, filter)[0]]))];
}

/** `body` is null when nothing is left, or when it names a hidden upload in a form we cannot remove. */
export function filterMessageBody(body: string, files: ReadableUploads): { body: string | null; shown: Set<string> } {
  const filter: Filter = { files, shown: new Set() };
  const ids = messageUploadIds(body);
  if (ids.length === 0) return { body, shown: filter.shown };

  const document = parseDocument(body);
  let result: string | null;
  if (document) {
    const [filtered] = filterNode(document, filter);
    const emptied = Array.isArray(filtered) && filtered.length === 0;
    const serialized = JSON.stringify(filtered);
    result = emptied ? null : serialized === JSON.stringify(document) ? body : serialized;
  } else {
    result = filterText(body, filter);
  }

  const remaining = result?.toLowerCase();
  if (!remaining?.trim() || ids.some((id) => !files.has(id) && remaining.includes(id))) result = null;
  return { body: result, shown: filter.shown };
}
