/**
 * The one check that bytes are an SVG document, shared by the entity-image, ordinary, resumable
 * and local-completion upload paths. It reads only as far as the root opening tag, and resolves
 * the internal DOCTYPE entities that tag uses (Adobe Illustrator writes its namespaces that way).
 * Nothing external is ever loaded, and the uploaded bytes are never rewritten.
 */
import { SaxesParser } from 'saxes';
import { MAX_BUFFERED_IMAGE_BYTES } from './bufferedCap';

/** `<!ENTITY>` declarations of any kind in one DOCTYPE. Illustrator can write one per style. */
export const MAX_SVG_ENTITIES = 512;
/** Characters in an entity name. */
export const MAX_SVG_ENTITY_NAME_LENGTH = 128;
/** Characters in an entity value, after character references are expanded. */
export const MAX_SVG_ENTITY_VALUE_LENGTH = 2048;
/** Characters all entity references in the root tag may expand to, repeats included. */
export const MAX_SVG_ENTITY_EXPANSION_LENGTH = 16 * 1024;

/**
 * Bytes are decoded and parsed in blocks at fixed offsets, so the verdict does not depend on how
 * the stream was chunked. The first block is the MIME sniff window.
 */
export const SVG_CHECK_BLOCK_BYTES = 4100;

export const DISALLOWED_TEXT_CONTROLS = /[\x00-\x08\x0b\x0e-\x1f\x7f]/;

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const PREDEFINED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const NAME = /[\p{L}_:][\p{L}\p{M}\p{N}_.:\-\u00b7]*/uy;
const SPACE = /[ \t\r\n]+/y;
const QUOTED = /"[^"]*"|'[^']*'/y;

/** A cursor over the DOCTYPE text. Every pattern is sticky and linear. */
function doctypeScanner(text: string) {
  let at = 0;
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) return undefined;
    at = pattern.lastIndex;
    return match[0];
  };
  const eat = (literal: string): boolean => {
    if (!text.startsWith(literal, at)) return false;
    at += literal.length;
    return true;
  };
  const expect = <T>(value: T | undefined | false): T => {
    if (value === undefined || value === false) throw new Error('Malformed DOCTYPE');
    return value;
  };
  return {
    take,
    eat,
    expect,
    done: () => at >= text.length,
    skip: () => { at += 1; },
    /** Moves past the next `terminator`. */
    past(terminator: string) {
      const end = text.indexOf(terminator, at);
      expect(end >= 0);
      at = end + terminator.length;
    },
    /** A quoted literal without its quotes. */
    quoted: (): string | undefined => take(QUOTED)?.slice(1, -1),
  };
}

/** Replacement text of an entity literal: character references expanded once, nothing else. */
function replacementText(literal: string): string {
  // Parameter entity references are not allowed inside internal subset declarations.
  // A bare '%' as in "50%" is tolerated.
  if (/%[\p{L}_:][\p{L}\p{N}_.:\-]*;/u.test(literal)) throw new Error('Entity value refers to another entity');
  const value = literal.replace(/&#(?:x([0-9a-fA-F]+)|([0-9]+));/g, (_, hex, decimal) =>
    String.fromCodePoint(parseInt(hex ?? decimal, hex ? 16 : 10)));
  if (DISALLOWED_TEXT_CONTROLS.test(value)) throw new Error('Control character in entity value');
  // Any ampersand left, written directly or as `&#38;`, would be a further reference.
  if (value.includes('&')) throw new Error('Entity value refers to another entity');
  return value;
}

/**
 * Internal general entities of a DOCTYPE internal subset. The first declaration of a name wins.
 * External and parameter entities are never loaded; a use of one is an undefined entity.
 */
function internalEntities(doctype: string): Map<string, string> {
  const scan = doctypeScanner(doctype);
  const entities = new Map<string, string | undefined>();
  // Find the internal subset; public and system identifiers may contain '['.
  while (!scan.done() && !scan.eat('[')) {
    if (scan.quoted() === undefined) scan.skip();
  }
  let declarations = 0;
  while (!scan.done()) {
    if (scan.take(SPACE) !== undefined) continue;
    if (scan.eat(']')) break;
    if (scan.eat('<!--')) scan.past('-->');
    else if (scan.eat('<?')) scan.past('?>');
    else if (scan.eat('<!ENTITY')) {
      if (++declarations > MAX_SVG_ENTITIES) throw new Error('Too many entities');
      scan.expect(scan.take(SPACE));
      const parameter = scan.eat('%');
      if (parameter) scan.expect(scan.take(SPACE));
      const name = scan.expect(scan.take(NAME));
      if (name.length > MAX_SVG_ENTITY_NAME_LENGTH) throw new Error('Entity name is too long');
      scan.expect(scan.take(SPACE));
      const literal = scan.quoted();
      let value: string | undefined;
      if (literal === undefined) {
        // SYSTEM or PUBLIC: skip the identifiers without loading anything.
        scan.expect(scan.eat('SYSTEM') || scan.eat('PUBLIC'));
        while (!scan.eat('>')) {
          scan.expect(!scan.done());
          if (scan.quoted() === undefined) scan.skip();
        }
      } else {
        // Predefined entities keep their built-in meaning, whatever the redeclaration says.
        if (!parameter && !Object.hasOwn(PREDEFINED_ENTITIES, name)) {
          value = replacementText(literal);
          if (value.length > MAX_SVG_ENTITY_VALUE_LENGTH) throw new Error('Entity value is too long');
        }
        scan.take(SPACE);
        scan.expect(scan.eat('>'));
      }
      if (!parameter && !entities.has(name)) entities.set(name, value);
    } else if (scan.eat('<!')) {
      while (!scan.eat('>')) {
        scan.expect(!scan.done());
        if (scan.quoted() === undefined) scan.skip();
      }
    } else if (scan.eat('%')) {
      // An unread parameter entity could declare anything, so later declarations do not count.
      break;
    } else {
      throw new Error('Malformed DOCTYPE');
    }
  }
  const usable = new Map<string, string>();
  // A value holding markup is legal in element content but not in the root tag's attributes.
  for (const [name, value] of entities) if (value !== undefined && !value.includes('<')) usable.set(name, value);
  return usable;
}

/** A decision requires a complete opening tag. Errors before it reject the root. */
function rootParser(): (text: string) => boolean | undefined {
  const svg = Symbol('SVG root');
  const parser = new SaxesParser({ xmlns: true });
  // Without a prototype, so that `&constructor;` is as undefined as any other name.
  parser.ENTITIES = Object.assign(Object.create(null), PREDEFINED_ENTITIES);
  let expanded = 0;
  parser.on('doctype', (doctype) => {
    for (const [name, value] of internalEntities(doctype)) {
      Object.defineProperty(parser.ENTITIES, name, {
        get: () => {
          expanded += value.length;
          if (expanded > MAX_SVG_ENTITY_EXPANSION_LENGTH) throw new Error('Entity expansion is too large');
          return value;
        },
      });
    }
  });
  parser.on('opentag', (tag) => {
    if (tag.local === 'svg' && (tag.uri === SVG_NAMESPACE || !tag.uri)) throw svg;
    throw new Error('Unexpected XML root');
  });
  return (text) => {
    try {
      parser.write(text);
    } catch (error) {
      return error === svg;
    }
    return undefined;
  };
}

export interface SvgRootCheck {
  /** Feed the next bytes. Returns the verdict once there is one, after which bytes are ignored. */
  push(bytes: Buffer): boolean | undefined;
  /** No more bytes are coming: an undecided root is not SVG. `truncated`: the file goes on past them. */
  end(truncated?: boolean): boolean;
}

/**
 * Incremental SVG root check over a UTF-8 stream. It gives up (false) if the root is still
 * undecided after MAX_BUFFERED_IMAGE_BYTES, which limits the search for the root, not file size.
 */
export function svgRootCheck(): SvgRootCheck {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parse = rootParser();
  const block = Buffer.allocUnsafe(SVG_CHECK_BLOCK_BYTES);
  let filled = 0;
  let consumed = 0;
  let verdict: boolean | undefined;

  const check = (bytes: Buffer, last: boolean) => {
    let text: string;
    try {
      text = decoder.decode(bytes, { stream: !last });
    } catch {
      return false;
    }
    return DISALLOWED_TEXT_CONTROLS.test(text) ? false : parse(text);
  };

  return {
    push(bytes) {
      let offset = 0;
      while (verdict === undefined && offset < bytes.length) {
        const length = Math.min(
          bytes.length - offset,
          SVG_CHECK_BLOCK_BYTES - filled,
          MAX_BUFFERED_IMAGE_BYTES - consumed,
        );
        bytes.copy(block, filled, offset, offset + length);
        filled += length;
        offset += length;
        consumed += length;
        const exhausted = consumed === MAX_BUFFERED_IMAGE_BYTES;
        if (filled === SVG_CHECK_BLOCK_BYTES || exhausted) {
          verdict = check(block.subarray(0, filled), false);
          filled = 0;
          if (exhausted) verdict ??= false;
        }
      }
      return verdict;
    },
    end(truncated = false) {
      verdict ??= check(block.subarray(0, filled), !truncated) === true;
      return verdict;
    },
  };
}

/** Whether a complete file, or (`prefix`) the start of one, shows an SVG root. */
export function hasSvgRoot(bytes: Buffer, prefix = false): boolean {
  const check = svgRootCheck();
  return check.push(bytes) ?? check.end(prefix);
}
