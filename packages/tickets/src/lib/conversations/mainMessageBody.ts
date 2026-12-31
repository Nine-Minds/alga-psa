/**
 * Removes from a main-stream message body every upload its reader cannot open, with the name and
 * caption that travel with it. For the response only: a filtered body is never stored.
 * Text an author typed that merely matches a file name is left alone.
 */
/** The uploads the reader can open, keyed by the lowercased id their URL carries. */
type ReadableUploads = ReadonlyMap<string, { fileName: string }>;

interface Filter {
  files: ReadableUploads;
  /** Readable uploads the filtered body still shows, so they are not listed a second time. */
  shown: Set<string>;
  /** Normalized labels of removed markdown definitions. None may still be used anywhere in the body. */
  hiddenLabels: Set<string>;
  /** A removal left markup behind that may still name the file. */
  withhold: boolean;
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
// The two forms an upload URL takes: `view|download/{file or document id}` and
// `{document id}/download|content|preview|thumbnail`, which workspace transfers write. Wider than
// comment attachment claiming on purpose: here a missed form would name a file to the wrong reader.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const DOCUMENT_ACTIONS = '(?:download|content|preview|thumbnail)';
const UPLOAD_PATH = `/api/documents/(?:(?:view|download)/${UUID}|${UUID}/${DOCUMENT_ACTIONS})`;
const UPLOAD_ID = new RegExp(`/api/documents/(?:(?:view|download)/(${UUID})(?![0-9a-f-])|(${UUID})/${DOCUMENT_ACTIONS})`, 'gi');
const AUTOLINK = new RegExp(`<[^<>\\s"'=]*${UPLOAD_PATH}[^<>\\s"']*>`, 'gi');
const UPLOAD_URL = new RegExp(`(?:https?://[^\\s"'<>()[\\]]+)?${UPLOAD_PATH}[^\\s"'<>()[\\]]*`, 'gi');
/** Text that stops inside a markdown link destination or definition. */
const OPEN_REFERENCE = /\](?:\(|:)\s*<?$/;

function uploadIds(value: string): string[] {
  return [...new Set(Array.from(value.matchAll(UPLOAD_ID), (match) => (match[1] ?? match[2]).toLowerCase()))];
}

/** The upload ids a body names, read after JSON unescaping. */
export function messageUploadIds(body: string | null): string[] {
  if (!body) return [];
  const document = parseDocument(body);
  return uploadIds(document ? JSON.stringify(document) : body);
}

function parseDocument(body: string): object | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const isHidden = (value: string, { files }: Filter) => uploadIds(value).some((id) => !files.has(id));

/** Whether what follows `before` belongs to a link destination or definition. */
const insideReference = (before: string) => /\]\([^)]*$/.test(before) || /\]:\s*$/.test(before);

/** Reference labels match ignoring case and runs of whitespace. */
const normalizeLabel = (label: string) => label.replace(/\s+/g, ' ').trim().toLowerCase().toUpperCase();

/**
 * Whether a URL is prose of its own. One that is part of a link, definition or attribute we could not
 * take apart stays, so the whole body is withheld rather than left naming the file.
 */
function standsAlone(text: string, start: number, end: number): boolean {
  const before = text.slice(0, start);
  if (before && !/[\s(]$/.test(before)) return false;
  if (insideReference(before)) return false;
  // A closing bracket with no opening one belongs to markup that started elsewhere.
  return text[end] !== ')' || /\([^()]*$/.test(before);
}

/** Markdown, HTML or plain text: a whole body, or a string inside a document. */
function filterText(value: string, filter: Filter): string {
  if (uploadIds(value).length === 0) return value;
  const drop = (reference: string) => isHidden(reference, filter) ? '' : reference;
  let result = HTML_REFERENCES.reduce((text, pattern) => text.replace(pattern, drop), value);

  const removed: string[] = [];
  result = result.replace(DEFINITION, (definition, label: string) => {
    if (!isHidden(definition, filter)) return definition;
    filter.hiddenLabels.add(normalizeLabel(label));
    removed.push(normalizeLabel(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'));
    return '';
  });
  for (const label of removed) {
    const use = `\\[\\s*${label}\\s*\\]`;
    // A `[label]` right after `]` ends a reference whose text the pattern could not match. It stays,
    // so the check at the end withholds the body.
    result = result.replace(new RegExp(`!?${LABEL}${use}|(?<!\\])!?${use}(?:\\[\\])?(?![[(:])`, 'gi'), '');
  }
  result = result.replace(INLINE_REFERENCE, drop)
    .replace(AUTOLINK, (link, start: number, text: string) => (
      isHidden(link, filter) && !insideReference(text.slice(0, start)) ? '' : link))
    .replace(UPLOAD_URL, (url, start: number, text: string) => (
      isHidden(url, filter) && standsAlone(text, start, start + url.length) ? '' : url));

  // Markdown that already displays a readable upload: its image, or a link labelled with its name.
  for (const [reference] of result.matchAll(INLINE_REFERENCE)) {
    for (const id of uploadIds(reference)) {
      const name = filter.files.get(id)?.fileName;
      if (reference.startsWith('!') || reference.startsWith(`[${name}](`)) filter.shown.add(id);
    }
  }
  return result;
}

function linkTargets(node: BodyNode): string[] {
  return [node.href, node.props?.url, node.attrs?.src, node.attrs?.href, node.attrs?.url,
    ...(Array.isArray(node.marks) ? node.marks.map((mark) => mark?.attrs?.href) : [])]
    .flatMap((target) => typeof target === 'string' ? uploadIds(target) : []);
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
  if (Array.isArray(value)) {
    // `[name](` or `[label]: ` in one item and its hidden URL in the next: removing the URL
    // would leave the name behind.
    value.forEach((item, index) => {
      const before = (value[index - 1] as BodyNode | undefined)?.text;
      if (typeof before === 'string' && OPEN_REFERENCE.test(before) && isHidden(JSON.stringify(item), filter)) {
        filter.withhold = true;
      }
    });
    return [value.flatMap((item) => filterNode(item, filter))];
  }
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

/** Every string of a filtered document, and its text runs joined as a reader sees them. */
function readingTexts(value: unknown): string[] {
  const strings: string[] = [];
  let runs = '';
  const visit = (item: unknown, key?: string) => {
    if (typeof item === 'string') {
      strings.push(item);
      if (key === 'text') runs += item;
    } else if (item !== null && typeof item === 'object') {
      for (const [name, child] of Object.entries(item)) visit(child, name);
    }
  };
  visit(value);
  return [strings.join('\n'), runs];
}

function usesLabel(texts: string[], labels: ReadonlySet<string>): boolean {
  return texts.some((text) => {
    // Quote markers are not part of a label that wraps onto the next line.
    const read = normalizeLabel(text.replace(/^[ \t]*(?:>[ \t]*)+/gm, '')).replace(/\[ /g, '[').replace(/ \]/g, ']');
    return [...labels].some((label) => read.includes(`[${label}]`));
  });
}

/** `body` is null when nothing is left, or when it names a hidden upload in a form we cannot remove. */
export function filterMessageBody(body: string, files: ReadableUploads): { body: string | null; shown: Set<string> } {
  const filter: Filter = { files, shown: new Set(), hiddenLabels: new Set(), withhold: false };
  const ids = messageUploadIds(body);
  if (ids.length === 0) return { body, shown: filter.shown };

  const document = parseDocument(body);
  let result: string | null;
  let texts: string[];
  if (document) {
    const [filtered] = filterNode(document, filter);
    const emptied = Array.isArray(filtered) && filtered.length === 0;
    const serialized = JSON.stringify(filtered);
    result = emptied ? null : serialized === JSON.stringify(document) ? body : serialized;
    texts = readingTexts(filtered);
  } else {
    result = filterText(body, filter);
    texts = [result];
  }

  const remaining = result?.toLowerCase();
  if (!remaining?.trim() || filter.withhold || usesLabel(texts, filter.hiddenLabels) ||
      ids.some((id) => !files.has(id) && remaining.includes(id))) result = null;
  return { body: result, shown: filter.shown };
}
