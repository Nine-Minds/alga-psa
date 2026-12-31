/**
 * Turning a pull's part objects back into the files a connector reads (FR22).
 *
 * A pull stores each feed as an ordered series of standalone part files,
 * because object storage cannot append. The connector knows nothing about
 * that: it reads a directory of whole feeds, exactly as it would after an
 * operator's own export. This module is the join between the two, and it
 * streams — a 162 MB feed is assembled without ever being in memory, which is
 * the whole reason the parts exist.
 *
 * Two formats, two rules:
 *
 *  - **CSV**: a plain concatenation. `serializePullPart` writes the header into
 *    part one only, so there is nothing to drop — and nothing may be dropped,
 *    since a data row that happened to equal the header would go with it.
 *  - **OData JSON**: each part is `{ "value": [ … ] }`; the envelope of each
 *    part is stripped and the arrays are joined, so the result is one envelope
 *    holding every record. The bytes were written by `serializePullPart`, which
 *    is why the opening `[` and the closing `]}` can be found without parsing.
 */
import { createWriteStream } from 'node:fs';
import { basename, join } from 'node:path';
import { PassThrough, Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Part names are `<feed file>.partNNNN`; the feed file is what it assembles to. */
const PART_SUFFIX = /\.part\d{4,}$/;

export function isPullPartName(name: string): boolean {
  return PART_SUFFIX.test(name);
}

/** The feed file a part belongs to, or the name itself when it is not a part. */
export function pullPartFeedFile(name: string): string {
  return basename(name).replace(PART_SUFFIX, '');
}

/** The part number inside its feed, for ordering. */
export function pullPartNumber(name: string): number {
  const match = /\.part(\d{4,})$/.exec(basename(name));
  return match ? Number(match[1]) : 1;
}

export interface PullPartSource {
  /** The stored part's own name, `<feed file>.partNNNN`. */
  name: string;
  /** Opens the part's bytes; called once, and consumed as a stream. */
  open(): Promise<Readable> | Readable;
}

export interface AssembledPullFeed {
  /** The file the connector reads, inside the directory. */
  name: string;
  path: string;
  parts: number;
  bytes: number;
}

/**
 * Group parts by the feed they belong to, in part order. A name that is not a
 * part stands for a whole feed of one part, so a job whose sources were
 * uploaded rather than pulled passes through unchanged.
 */
export function groupPullParts(parts: readonly PullPartSource[]): Map<string, PullPartSource[]> {
  const grouped = new Map<string, PullPartSource[]>();
  for (const part of parts) {
    const feedFile = pullPartFeedFile(part.name);
    const existing = grouped.get(feedFile);
    if (existing) existing.push(part);
    else grouped.set(feedFile, [part]);
  }
  for (const group of grouped.values()) {
    group.sort((left, right) => pullPartNumber(left.name) - pullPartNumber(right.name));
  }
  return grouped;
}

/**
 * Write one feed's parts into `directory` as the single file the connector
 * reads. The file name comes from the part names, which the puller's feed
 * descriptors chose — never from the source — so it cannot become a path.
 */
export async function assemblePullFeed(
  feedFile: string,
  parts: readonly PullPartSource[],
  directory: string,
): Promise<AssembledPullFeed> {
  const name = basename(feedFile);
  const path = join(directory, name);
  const json = name.toLowerCase().endsWith('.json');
  const output = createWriteStream(path, { mode: 0o600 });
  // One pipeline per part, all into the same open file, so the listener count
  // grows with the number of parts; a large feed is many parts and the default
  // ceiling of ten would log a leak warning that is not one.
  output.setMaxListeners(parts.length + 10);
  let bytes = 0;

  const write = (text: string): Promise<void> => new Promise((resolve, reject) => {
    bytes += Buffer.byteLength(text, 'utf8');
    output.write(text, 'utf8', (error) => (error ? reject(error) : resolve()));
  });

  try {
    if (json) await write('{\n  "value": [');
    let wroteRecord = false;
    for (const part of parts) {
      const source = await part.open();
      const transform = json
        ? new ODataValueArray({ separator: wroteRecord })
        : new PassThrough();
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback: TransformCallback) {
          bytes += chunk.byteLength;
          callback(null, chunk);
        },
      });
      await pipeline(source, transform, counter, output, { end: false });
      if (json && transform instanceof ODataValueArray && transform.emitted) wroteRecord = true;
    }
    if (json) await write(wroteRecord ? '\n  ]\n}\n' : ']\n}\n');
  } catch (error) {
    output.destroy();
    throw error;
  }
  await new Promise<void>((resolve, reject) => {
    output.end((error?: Error | null) => (error ? reject(error) : resolve()));
  });
  return { name, path, parts: parts.length, bytes };
}

/**
 * Strip the envelope's closing `] }` and the whitespace around it, in bytes.
 *
 * Bytes, not a decoded string: the held-back tail is a byte suffix, and a
 * multi-byte character straddling its boundary would become a replacement
 * character if it were decoded here. A UTF-8 continuation byte is never one of
 * the four characters this looks at, so scanning backwards is safe.
 */
function trimEnvelopeClose(tail: Buffer): Buffer {
  const space = (byte: number): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
  let end = tail.byteLength;
  while (end > 0 && space(tail[end - 1])) end -= 1;
  if (end === 0 || tail[end - 1] !== 0x7d) return tail; // '}'
  end -= 1;
  while (end > 0 && space(tail[end - 1])) end -= 1;
  if (end === 0 || tail[end - 1] !== 0x5d) return tail; // ']'
  return tail.subarray(0, end - 1);
}

/**
 * Emits the contents of one part's `value` array, without its envelope.
 *
 * Bounded memory: at most the prefix it is still looking for, and the tail it
 * holds back so the closing `]}` never reaches the output.
 */
class ODataValueArray extends Transform {
  /** True once a byte of the array's contents has been emitted. */
  emitted = false;
  private readonly separator: boolean;
  private prefix: Buffer | null = Buffer.alloc(0);
  private tail = Buffer.alloc(0);

  constructor({ separator }: { separator: boolean }) {
    super();
    this.separator = separator;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    let body = chunk;
    if (this.prefix !== null) {
      const scanned = Buffer.concat([this.prefix, chunk]);
      const open = scanned.indexOf(0x5b); // '['
      if (open === -1) {
        if (scanned.byteLength > 64 * 1024) {
          callback(new Error('A stored JSON part does not start with an OData envelope'));
          return;
        }
        this.prefix = scanned;
        callback();
        return;
      }
      this.prefix = null;
      body = scanned.subarray(open + 1);
    }
    // Hold back enough bytes that the envelope's `\n  ]\n}\n` is always inside
    // the tail when the part ends.
    const held = Buffer.concat([this.tail, body]);
    const keep = Math.min(32, held.byteLength);
    this.tail = held.subarray(held.byteLength - keep);
    const out = held.subarray(0, held.byteLength - keep);
    callback(null, out.byteLength > 0 ? this.prepend(out) : undefined);
  }

  override _flush(callback: TransformCallback): void {
    const trimmed = trimEnvelopeClose(this.tail);
    callback(null, trimmed.byteLength > 0 ? this.prepend(trimmed) : undefined);
  }

  /** A comma between two parts' records, written once, before the first byte. */
  private prepend(out: Buffer): Buffer {
    if (this.emitted) return out;
    this.emitted = true;
    return this.separator ? Buffer.concat([Buffer.from(',', 'utf8'), out]) : out;
  }
}
