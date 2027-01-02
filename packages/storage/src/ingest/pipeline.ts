import { createHash } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileTypeFromBuffer } from 'file-type';

import {
  DEFAULT_PART_SIZE,
  type PartReceipt,
  type StorageProviderInterface,
  type UploadResult,
  type WriteSessionHandle,
  type WriteSessionOptions,
} from '../providers/StorageProvider';
import { UploadSizeLimitError } from './errors';
import { MAX_BUFFERED_IMAGE_BYTES } from './bufferedCap';
import { isSvgMime, resolveUploadMime, svgRootCheck, SVG_CHECK_BLOCK_BYTES } from './mime';

/** Bytes of the stream head handed to file-type. */
export const SNIFF_HEAD_BYTES = 4100;

const asBuffer = (chunk: unknown): Buffer =>
  Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);

/** Counts bytes and fails the moment the running total passes `limit`. */
export interface ByteCounter extends Transform {
  readonly bytes: number;
}
export function byteCounter(limit: number): ByteCounter {
  let bytes = 0;
  const stage = new Transform({
    transform(chunk, _enc, cb) {
      bytes += asBuffer(chunk).length;
      if (bytes > limit) return cb(new UploadSizeLimitError(limit));
      cb(null, chunk);
    },
  }) as ByteCounter;
  Object.defineProperty(stage, 'bytes', { get: () => bytes });
  return stage;
}

/**
 * Holds back the first ~4 KB, runs file-type on it and lets `decide` accept (return) or
 * reject (throw) before any byte moves downstream; then passes everything through.
 *
 * When `declaredMime` is SVG and those bytes do not settle the root element, holding continues
 * until the root is decided, up to MAX_BUFFERED_IMAGE_BYTES. file-type still sees only the head.
 */
export interface SniffHead extends Transform {
  readonly detectedMime: string | undefined;
  readonly resolvedMime: string | undefined;
}
export function sniffHead(
  decide: (detectedMime: string | undefined, info: { empty: boolean; head: Buffer; prefix: boolean; svgRoot?: boolean }) => string,
  declaredMime?: string,
): SniffHead {
  const svg = declaredMime !== undefined && isSvgMime(declaredMime) ? svgRootCheck() : undefined;
  let held = Buffer.allocUnsafe(SNIFF_HEAD_BYTES);
  let heldBytes = 0;
  let svgRoot: boolean | undefined;
  let decided = false;
  let detectedMime: string | undefined;
  let resolvedMime: string | undefined;

  /** Copied into one buffer, so many small chunks cost no more than their bytes. */
  const hold = (bytes: Buffer) => {
    if (heldBytes + bytes.length > held.length) {
      const grown = Buffer.allocUnsafe(Math.min(MAX_BUFFERED_IMAGE_BYTES, Math.max(held.length * 2, heldBytes + bytes.length)));
      held.copy(grown, 0, 0, heldBytes);
      held = grown;
    }
    bytes.copy(held, heldBytes);
    heldBytes += bytes.length;
  };

  const decideNow = async (prefix: boolean) => {
    decided = true;
    const buf = held.subarray(0, heldBytes);
    held = Buffer.alloc(0);
    const head = buf.subarray(0, SNIFF_HEAD_BYTES);
    detectedMime = (await fileTypeFromBuffer(head))?.mime;
    resolvedMime = decide(detectedMime, { empty: buf.length === 0, head, prefix, svgRoot });
    return buf;
  };

  const stage = new Transform({
    transform(chunk, _enc, cb) {
      if (decided) return cb(null, chunk);
      const buf = asBuffer(chunk);
      let offset = 0;
      let ready = false;
      // Block by block, so that a huge chunk is copied only as far as the decision needs.
      while (!ready && offset < buf.length) {
        const boundary = svg
          ? Math.min(MAX_BUFFERED_IMAGE_BYTES, (Math.floor(heldBytes / SVG_CHECK_BLOCK_BYTES) + 1) * SVG_CHECK_BLOCK_BYTES)
          : SNIFF_HEAD_BYTES;
        const part = buf.subarray(offset, offset + boundary - heldBytes);
        hold(part);
        offset += part.length;
        svgRoot = svg?.push(part);
        ready = svg ? svgRoot !== undefined : heldBytes === SNIFF_HEAD_BYTES;
      }
      if (!ready) return cb();
      decideNow(true).then((prefix) => {
        stage.push(prefix);
        cb(null, offset < buf.length ? buf.subarray(offset) : undefined);
      }, cb);
    },
    flush(cb) {
      if (decided) return cb();
      svgRoot = svg?.end();
      decideNow(false).then((all) => cb(null, all.length ? all : undefined), cb);
    },
  }) as SniffHead;
  Object.defineProperty(stage, 'detectedMime', { get: () => detectedMime });
  Object.defineProperty(stage, 'resolvedMime', { get: () => resolvedMime });
  return stage;
}

/** Running sha256 of the bytes passing through. */
export interface Sha256Stage extends Transform {
  /** Hex digest; valid once the stage has finished. */
  digest(): string;
}
export function sha256Stage(): Sha256Stage {
  const hash = createHash('sha256');
  let hex: string | undefined;
  const stage = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
    flush(cb) {
      hex = hash.digest('hex');
      cb();
    },
  }) as Sha256Stage;
  stage.digest = () => {
    if (hex === undefined) throw new Error('sha256 is not available until the stream has ended');
    return hex;
  };
  return stage;
}

/**
 * Terminal stage that deliberately buffers the whole stream (for callers like sharp that need
 * the full image), capped at `maxBytes`; past the cap it fails with the same size error.
 */
export interface Collect extends Writable {
  /** The collected bytes; valid once the stage has finished. */
  buffer(): Buffer;
}
export function collect(maxBytes: number): Collect {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stage = new Writable({
    write(chunk, _enc, cb) {
      const buf = asBuffer(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) return cb(new UploadSizeLimitError(maxBytes));
      chunks.push(buf);
      cb();
    },
  }) as Collect;
  stage.buffer = () => Buffer.concat(chunks, bytes);
  return stage;
}

/**
 * The one wrapper around a provider write session. Owns part numbering, the 5 MiB minimum for
 * non-final parts (the last part goes out with `{ final: true }`), the receipts, and
 * `abortWrite` on any error. At most one part (plus the chunk in flight) is held in memory.
 */
export interface WriteSessionSink {
  write(chunk: Buffer): Promise<void>;
  commit(): Promise<UploadResult>;
  /** Idempotent; a no-op after a successful commit. Never throws. */
  abort(): Promise<void>;
}
export function openWriteSessionSink(
  provider: StorageProviderInterface,
  path: string,
  /** Evaluated when the session opens, i.e. on the first byte, after upstream stages have decided the MIME. */
  options: () => WriteSessionOptions = () => ({}),
  partSize: number = DEFAULT_PART_SIZE
): WriteSessionSink {
  let handle: WriteSessionHandle | undefined;
  const ensureOpen = async (): Promise<WriteSessionHandle> => {
    if (!handle) handle = await provider.beginWrite(path, options());
    return handle;
  };
  const receipts: PartReceipt[] = [];
  let pending: Buffer | undefined;
  let pendingBytes = 0;
  let state: 'open' | 'committed' | 'aborted' = 'open';

  const sendPart = async (data: Buffer, final: boolean) => {
    const h = await ensureOpen();
    receipts.push(await provider.writePart(h, receipts.length + 1, data, data.length, { final }));
  };

  // Operations in flight; abort waits for them so it cannot race a part or the session opening.
  let inflight: Promise<unknown> = Promise.resolve();
  const track = <T>(op: () => Promise<T>): Promise<T> => {
    const p = inflight.then(op);
    inflight = p.catch(() => undefined);
    return p;
  };

  const discard = async () => {
    if (state !== 'open') return;
    state = 'aborted';
    pending = undefined;
    if (handle) await provider.abortWrite(handle).catch(() => undefined);
  };
  const abort = async () => {
    await inflight;
    await discard();
  };

  return {
    write: (chunk) => track(async () => {
      if (state !== 'open') throw new Error('Write session is closed');
      let offset = 0;
      while (offset < chunk.length) {
        if (pendingBytes === partSize) {
          await sendPart(pending!, false);
          pendingBytes = 0;
        }
        pending ??= Buffer.allocUnsafe(partSize);
        const length = Math.min(partSize - pendingBytes, chunk.length - offset);
        chunk.copy(pending, pendingBytes, offset, offset + length);
        pendingBytes += length;
        offset += length;
      }
    }),
    commit: () => track(async () => {
      if (state !== 'open') throw new Error('Write session is closed');
      try {
        await sendPart(pending?.subarray(0, pendingBytes) ?? Buffer.alloc(0), true);
        pending = undefined;
        const result = await provider.completeWrite(await ensureOpen(), receipts);
        state = 'committed';
        return result;
      } catch (error) {
        await discard();
        throw error;
      }
    }),
    abort,
  };
}

/**
 * Terminal Writable over a WriteSessionSink. The session is committed when the stream ends
 * (so every upstream stage has already validated) and aborted if the stream is destroyed or fails.
 */
export interface WriteSessionStage extends Writable {
  /** Result of completeWrite; valid once the stage has finished. */
  result(): UploadResult;
}
export function writeSessionSink(sink: WriteSessionSink): WriteSessionStage {
  let result: UploadResult | undefined;
  const stage = new Writable({
    write(chunk, _enc, cb) {
      sink.write(asBuffer(chunk)).then(() => cb(), cb);
    },
    final(cb) {
      sink.commit().then((r) => {
        result = r;
        cb();
      }, cb);
    },
    destroy(error, cb) {
      if (error) sink.abort().then(() => cb(error), () => cb(error));
      else cb(null);
    },
  }) as WriteSessionStage;
  stage.result = () => {
    if (!result) throw new Error('Write session has not been committed');
    return result;
  };
  return stage;
}

export type IngestStage = Transform | Writable;

/** Runs `source` through `stages` (the last one terminal) with error and backpressure propagation. */
export function runPipeline(source: Readable, ...stages: [IngestStage, ...IngestStage[]]): Promise<void> {
  return pipeline(source, ...(stages as [IngestStage, ...IngestStage[]])) as Promise<void>;
}

export interface IngestResult {
  size: number;
  /** What file-type recognised in the bytes; undefined for formats without magic bytes. */
  detectedMime: string | undefined;
  /** The MIME to store (see resolveUploadMime). */
  mime: string;
  sha256: string;
  upload: UploadResult;
}

/**
 * Standard upload composition: byteCounter -> sniffHead -> sha256Stage -> writeSessionSink.
 * `allowedMimeTypes: null` skips the content sniff. Only for bytes whose MIME product code chose;
 * anything a user or email sender labelled must pass a list.
 * On any failure the session is aborted, so no object remains; the caller creates the row only on success.
 */
export async function ingestToWriteSession(
  source: Readable,
  provider: StorageProviderInterface,
  path: string,
  options: {
    maxFileSize: number;
    declaredMime: string;
    allowedMimeTypes: string[] | null;
    metadata?: Record<string, string>;
    partSize?: number;
  }
): Promise<IngestResult> {
  const counter = byteCounter(options.maxFileSize);
  const hasher = sha256Stage();
  const sniff = options.allowedMimeTypes === null
    ? null
    : sniffHead(
      (detected, info) => resolveUploadMime(options.declaredMime, detected, options.allowedMimeTypes, info).mime,
      options.declaredMime,
    );

  // The session opens lazily, so the object is stored with the sniffed MIME.
  const sink = openWriteSessionSink(
    provider,
    path,
    () => ({ mimeType: sniff?.resolvedMime ?? options.declaredMime, metadata: options.metadata, origin: options.allowedMimeTypes === null ? 'system-artifact' : undefined }),
    options.partSize
  );
  const writer = writeSessionSink(sink);
  try {
    const stages: IngestStage[] = [counter, ...(sniff ? [sniff] : []), hasher, writer];
    await runPipeline(source, ...(stages as [IngestStage, ...IngestStage[]]));
  } catch (error) {
    await sink.abort();
    throw error;
  }
  return {
    size: counter.bytes,
    detectedMime: sniff?.detectedMime,
    mime: sniff?.resolvedMime ?? options.declaredMime,
    sha256: hasher.digest(),
    upload: writer.result(),
  };
}
