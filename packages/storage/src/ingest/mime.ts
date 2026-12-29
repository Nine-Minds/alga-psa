import { SaxesParser } from 'saxes';
import { fileTypeFromBuffer, supportedMimeTypes } from 'file-type';
import { isMimeAllowed, normalizeMime } from '../config/storage-mime';
import { UploadContentTypeError } from './errors';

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
  const m = mime.toLowerCase();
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

const DISALLOWED_TEXT_CONTROLS = /[\x00-\x08\x0b\x0e-\x1f\x7f]/;

function decodeUploadText(bytes: Buffer, prefix: boolean, decoder = new TextDecoder('utf-8', { fatal: true })): string | undefined {
  try {
    const text = decoder.decode(bytes, { stream: prefix });
    return DISALLOWED_TEXT_CONTROLS.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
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

/** A decision requires a complete opening tag. Errors before it reject the root. */
function svgRootProbe() {
  const svg = Symbol('SVG root');
  const parser = new SaxesParser({ xmlns: true });
  parser.on('opentag', (tag) => {
    if (tag.local === 'svg' && (tag.uri === 'http://www.w3.org/2000/svg' || !tag.uri)) throw svg;
    throw new Error('Unexpected XML root');
  });
  return (text: string | undefined): boolean | undefined => {
    if (text === undefined) return false;
    try {
      parser.write(text);
    } catch (error) {
      return error === svg;
    }
    return undefined;
  };
}

/** Recognize an SVG root after common XML declarations, comments and a doctype. */
export function hasSvgRoot(bytes: Buffer, prefix = false): boolean {
  return svgRootProbe()(decodeUploadText(bytes, prefix)) === true;
}

async function hasSvgRootBeyondPrefix(head: Buffer, readRemainder: () => AsyncIterable<Buffer>): Promise<boolean> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const probe = svgRootProbe();
  const check = (bytes: Buffer) => probe(decodeUploadText(bytes, true, decoder));
  const headResult = check(head);
  if (headResult !== undefined) return headResult;
  for await (const bytes of readRemainder()) {
    const result = check(bytes);
    if (result !== undefined) return result;
  }
  return false;
}

export interface ResolvedUploadMime {
  /** MIME to store on the object and the file_stores row. */
  mime: string;
  source: 'detected' | 'declared';
}

/**
 * The single rule deciding which MIME an upload is stored as, and whether it is accepted.
 *
 *  1. Bytes matched a type (and it is not a generic text/xml match): the detected type must be
 *     on the allowlist and is what we store. Exception: a container family (zip, CFB) whose
 *     declared type belongs to that family stores the declared type, which must be allowlisted.
 *     A conflicting binary or text claim is rejected unless the type is a compatible container.
 *  2. Nothing matched: reject recognizable binary claims and unknown image types. Text claims
 *     with a supported detector use the bounded prefix. Other allowlisted formats without a
 *     reliable signature, such as message/rfc822, retain their declared type.
 *
 * Declared text/plain and text/csv need not be UTF-8: UTF-16 with a BOM must decode cleanly,
 * other bytes must contain no NUL or disallowed control character (so BOM-less UTF-16 is
 * rejected). application/json must be UTF-8. file-type reports the UTF-16LE BOM as audio/mpeg,
 * so for these two text types alone, cleanly decoding UTF-16LE skips rule 1.
 *
 * An empty stream has no bytes to contradict the declaration: only the allowlist applies.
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
  const utf16LeSniffedAsMpeg = detected === 'audio/mpeg' && plainText && head !== undefined &&
    utf16BomEncoding(head) === 'utf-16le' && isPlainTextContent(head, prefix);

  if (detected && !isTextual(detected) && !utf16LeSniffedAsMpeg) {
    const family = CONTAINER_FAMILIES[detected];
    if (family && family.test(declared)) {
      if (!allowed(declared)) throw reject('File type not allowed');
      return { mime: declared, source: 'declared' };
    }
    if (!allowed(detected) && !(detected === declared && allowed(declaredMime))) {
      throw reject(`File content (${detected}) is not an allowed file type`);
    }
    // Browsers may label QuickTime-family uploads as MP4. file-type uses
    // the container brand to distinguish them.
    const quickTimeContainer = declared === 'video/mp4' && detected === 'video/quicktime';
    if (declared !== GENERIC_MIME && declared !== detected && !quickTimeContainer &&
        (isDetectableDeclaredType(declared) || declared.startsWith('image/') ||
         isTextual(declared) || declared === 'application/json')) {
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
  if (isDetectableDeclaredType(declared) || (declared.startsWith('image/') && declared !== 'image/svg+xml')) {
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
  const svgRoot = prefix && readSvgRemainder && canonicalMime(declared) === 'image/svg+xml' && (!detected || isTextual(detected))
    ? await hasSvgRootBeyondPrefix(content, readSvgRemainder)
    : undefined;
  return resolveUploadMime(declared, detected, allowedMimeTypes, { empty: content.length === 0, head: content, prefix, svgRoot });
}
