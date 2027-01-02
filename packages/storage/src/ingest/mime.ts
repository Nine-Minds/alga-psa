import { fileTypeFromBuffer, supportedMimeTypes } from 'file-type';
import { isMimeAllowed, normalizeMime } from '../config/storage-mime';
import { UploadContentTypeError } from './errors';
import { DISALLOWED_TEXT_CONTROLS, hasSvgRoot, svgRootCheck } from './svgRoot';

export * from './svgRoot';

/** Text and XML formats are matched by file-type only when a recognisable header is present. */
function isTextual(mime: string): boolean {
  return mime.startsWith('text/') || mime === 'application/xml' || mime.endsWith('+xml') || mime.endsWith('+json');
}

/**
 * True if file-type has a signature for the declared type, so bytes matching nothing are evidence
 * of a mismatch. Types it has no signature for (message/rfc822, S/MIME, PGP, vendor types, plain
 * text, CSV, JSON, SVG, octet-stream...) can never be detected, so their absence proves nothing.
 * Textual formats are exempt even when file-type knows one by header (ics, vcard, xml).
 */
export function isDetectableDeclaredType(mime: string): boolean {
  const m = normalizeMime(mime);
  return supportedMimeTypes.has(m as never) && !isTextual(m);
}

/**
 * file-type reports a family for these containers; the real document type
 * (e.g. .doc is a CFB file) is only knowable from the declaration, so a declared
 * type belonging to the family is accepted.
 */
const CONTAINER_FAMILIES: Record<string, RegExp> = {
  'application/x-cfb': /^application\/(msword|vnd\.ms-[a-z0-9.-]+|x-msi)$/,
  'application/zip': /^application\/(vnd\.openxmlformats-officedocument\.[a-z0-9.+-]+|vnd\.oasis\.opendocument\.[a-z0-9.+-]+|epub\+zip|x-zip-compressed)$/,
};

/**
 * Detected types that run code or redirect execution when opened, by file-type's names. A label
 * claiming another format would disguise one. Archives and documents are deliberately not listed.
 */
const EXECUTABLE_TYPES = new Set([
  'application/x-msdownload', // Windows PE
  'application/x-elf',
  'application/x-mach-binary',
  'application/java-vm', // Java class file
  'application/wasm',
  'application/x-shockwave-flash',
  'application/x.ms.shortcut', // Windows .lnk
]);

const GENERIC_MIME = 'application/octet-stream';
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/vnd.microsoft.icon': 'image/x-icon',
};

function canonicalMime(mime: string): string {
  const bare = normalizeMime(mime);
  return Object.hasOwn(MIME_ALIASES, bare) ? MIME_ALIASES[bare] : bare;
}

function decodeUploadText(bytes: Buffer, prefix: boolean, decoder = new TextDecoder('utf-8', { fatal: true })): string | undefined {
  try {
    const text = decoder.decode(bytes, { stream: prefix });
    return DISALLOWED_TEXT_CONTROLS.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Whether a complete buffer is UTF-8 text with no disallowed control character. */
export function isUtf8Text(bytes: Buffer): boolean {
  return decodeUploadText(bytes, false) !== undefined;
}

function utf16BomEncoding(bytes: Buffer): 'utf-16le' | 'utf-16be' | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return undefined;
}

/**
 * The content check for text/plain and text/csv, whose encoding is unknown. UTF-16 with a BOM
 * must decode cleanly; any other encoding only has to be free of disallowed control bytes.
 */
function isPlainTextContent(bytes: Buffer, prefix: boolean): boolean {
  const encoding = utf16BomEncoding(bytes);
  if (!encoding) return !DISALLOWED_TEXT_CONTROLS.test(bytes.toString('latin1'));
  return decodeUploadText(bytes, prefix, new TextDecoder(encoding, { fatal: true })) !== undefined;
}

export function isSvgMime(mime: string): boolean {
  return canonicalMime(mime) === 'image/svg+xml';
}

/** SVG is excluded: it is text, checked by its root element rather than a signature. */
function isRasterImageMime(mime: string): boolean {
  return mime.startsWith('image/') && mime !== 'image/svg+xml';
}

/**
 * Whether the bytes open like HTML or XML. A stray NUL or control byte makes markup fail the text
 * check, so image labels with no signature need this as well. NULs are skipped so that UTF-16
 * without a mark is caught.
 */
function startsAsMarkup(bytes: Buffer): boolean {
  return /^(?:\xef\xbb\xbf|\xff\xfe|\xfe\xff)?[\s\0]*<\0*[a-z!?/]/i.test(bytes.toString('latin1'));
}

async function hasSvgRootBeyondPrefix(head: Buffer, readRemainder: () => AsyncIterable<Buffer>): Promise<boolean> {
  const check = svgRootCheck();
  const headResult = check.push(head);
  if (headResult !== undefined) return headResult;
  for await (const bytes of readRemainder()) {
    const result = check.push(bytes);
    if (result !== undefined) return result;
  }
  return check.end();
}

export interface ResolvedUploadMime {
  /** MIME to store on the object and the file_stores row. */
  mime: string;
  source: 'detected' | 'declared';
}

/**
 * The single rule deciding which MIME an upload is stored as, and whether it is accepted.
 *
 *  1. Bytes matched a binary type: it must be on the allowlist and is what we store, whatever the
 *     label says, because one format goes by many names (text/rtf, audio/mp4 for M4A). Exception:
 *     a container family (zip, CFB) whose declared type belongs to that family stores the declared
 *     type, which must be allowlisted. Two spoofs are refused: an executable or active type under a
 *     label claiming another format, and non-text bytes labelled text/plain, text/csv or
 *     application/json.
 *  2. Nothing matched, or only a textual type: reject recognizable binary claims. Image labels
 *     file-type has no signature for (EMF, WMF) need bytes that are neither text nor open as
 *     markup, so HTML and scripts are refused. Text claims with a supported detector use the bounded
 *     prefix. Other allowlisted formats without a reliable signature, such as message/rfc822, retain
 *     their declared type.
 *
 * Declared text/plain and text/csv need not be UTF-8: UTF-16 with a BOM must decode cleanly,
 * other bytes must contain no NUL or disallowed control character (so BOM-less UTF-16 is
 * rejected). application/json must be UTF-8. file-type reports the UTF-16LE BOM as audio/mpeg,
 * so the mark is not evidence against a textual declared type: rule 1 is skipped. text/plain and
 * text/csv must also decode cleanly, and SVG still needs its root element, read as UTF-8. Under other image
 * labels, UTF-16LE that decodes cleanly or opens as markup skips rule 1 and meets the checks of
 * rule 2.
 *
 * A caller that passes no `head` (the entity-image raster check) cannot show the content fits, so
 * a text label on a detected type and an image label file-type does not know are both refused.
 *
 * An empty stream has no bytes to contradict the declaration: only the allowlist applies.
 *
 * Parameters and case of the declared type are ignored in every comparison.
 *
 * `allowedMimeTypes` null means no allowlist applies (system artifacts never reach here).
 */
export function resolveUploadMime(
  declaredMime: string,
  detectedMime: string | undefined,
  allowedMimeTypes: string[] | null,
  { empty = false, head, prefix = false, svgRoot }: { empty?: boolean; head?: Buffer; prefix?: boolean; svgRoot?: boolean } = {}
): ResolvedUploadMime {
  const allowed = (mime: string) => allowedMimeTypes === null || isMimeAllowed(allowedMimeTypes, mime);
  const reject = (why: string) => new UploadContentTypeError(why, declaredMime, detectedMime);
  const declared = canonicalMime(declaredMime);
  const detected = detectedMime ? canonicalMime(detectedMime) : undefined;

  if (empty) {
    if (!allowed(declared)) throw reject('File type not allowed');
    return { mime: declaredMime, source: 'declared' };
  }

  const plainText = declared === 'text/plain' || declared === 'text/csv';
  // FF FE also looks like an MPEG frame sync to file-type.
  const utf16LeSniffedAsMpeg = detected === 'audio/mpeg' && head !== undefined && utf16BomEncoding(head) === 'utf-16le' &&
    (plainText
      ? isPlainTextContent(head, prefix)
      // Under an image label, markup counts even if a NUL or a stray byte stops it decoding.
      : isTextual(declared) || (declared.startsWith('image/') && (isPlainTextContent(head, prefix) || startsAsMarkup(head))));

  if (detected && !isTextual(detected) && !utf16LeSniffedAsMpeg) {
    const family = CONTAINER_FAMILIES[detected];
    if (family && family.test(declared)) {
      if (!allowed(declared)) throw reject('File type not allowed');
      return { mime: declared, source: 'declared' };
    }
    if (!allowed(detected) && !(detected === declared && allowed(declaredMime))) {
      throw reject(`File content (${detected}) is not an allowed file type`);
    }
    const claimsAnotherFormat = declared !== GENERIC_MIME && declared !== detected &&
      (isDetectableDeclaredType(declared) || declared.startsWith('image/') ||
       isTextual(declared) || declared === 'application/json');
    const textClaim = plainText || declared === 'application/json';
    const isClaimedText = head !== undefined &&
      (plainText ? isPlainTextContent(head, prefix) : decodeUploadText(head, prefix) !== undefined);
    if ((EXECUTABLE_TYPES.has(detected) && claimsAnotherFormat) || (textClaim && !isClaimedText)) {
      throw reject(`File content (${detected}) does not match the declared type ${declaredMime}`);
    }
    return { mime: detectedMime!, source: 'detected' };
  }

  if (head && declared === 'image/svg+xml' && !(svgRoot ?? hasSvgRoot(head, prefix))) {
    throw reject('File content is not SVG');
  }
  if (head && plainText && !isPlainTextContent(head, prefix)) {
    throw reject(`File content does not match the declared type ${declaredMime}`);
  }
  if (head && declared === 'application/json') {
    const text = decodeUploadText(head, prefix);
    if (text === undefined || !isJsonText(text, prefix)) {
      throw reject(`File content does not match the declared type ${declaredMime}`);
    }
  }
  const unprovenImage = isRasterImageMime(declared) &&
    (!head || isPlainTextContent(head, prefix) || startsAsMarkup(head));
  if (isDetectableDeclaredType(declared) || unprovenImage) {
    throw reject(`File content does not match the declared type ${declaredMime}`);
  }
  if (!allowed(declared)) throw reject('File type not allowed');
  return { mime: declaredMime, source: 'declared' };
}

function isJsonText(text: string, prefix: boolean): boolean {
  if (prefix) return /^\s*(?:[{"\[0-9-]|true|false|null)/.test(text);
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve MIME from a buffer or sniff prefix. A staged file can supply a bounded
 * stream following the prefix for SVG root validation.
 */
export async function resolveMimeForBuffer(
  declaredMime: string | null,
  content: Buffer,
  allowedMimeTypes: string[] | null,
  prefix = false,
  readSvgRemainder?: () => AsyncIterable<Buffer>,
): Promise<ResolvedUploadMime> {
  const detected = (await fileTypeFromBuffer(content))?.mime;
  const declared = declaredMime || GENERIC_MIME;
  const svgRoot = prefix && readSvgRemainder && isSvgMime(declared) && (!detected || isTextual(detected))
    ? await hasSvgRootBeyondPrefix(content, readSvgRemainder)
    : undefined;
  return resolveUploadMime(declared, detected, allowedMimeTypes, { empty: content.length === 0, head: content, prefix, svgRoot });
}
