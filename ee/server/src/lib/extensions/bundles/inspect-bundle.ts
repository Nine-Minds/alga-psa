/**
 * Bounded inspection of a `.tar.zst` extension bundle.
 *
 * Streams compressed bytes -> zstd -> tar and keeps nothing but the first
 * manifest entry, so memory stays small and fixed whatever the archive expands
 * to. The whole archive is read, because the runner unpacks all of it.
 *
 * Not a "use server" module: every async export of one is a callable endpoint.
 */
import type { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import * as tarStream from "tar-stream";

const MiB = 1024 * 1024;

export interface BundleLimits {
  compressedBytes: number;
  /** Largest zstd window the decoder may allocate. A power of two. */
  windowBytes: number;
  expandedBytes: number;
  entries: number;
  /**
   * Tar bytes allowed with no entry or entry data, which bounds the PAX and GNU
   * long-name bodies tar-stream buffers. Enforced to within a few stream chunks.
   */
  metadataBytes: number;
  pathBytes: number;
  manifestBytes: number;
  /** Records in a PAX global header. See `boundPaxGlobal`. */
  paxGlobalRecords: number;
}

export const DEFAULT_BUNDLE_LIMITS: Readonly<BundleLimits> = {
  compressedBytes: 200 * MiB,
  windowBytes: 8 * MiB,
  expandedBytes: 256 * MiB,
  entries: 10_000,
  metadataBytes: MiB,
  pathBytes: 1024,
  manifestBytes: MiB,
  // `git archive` writes one (`comment`).
  paxGlobalRecords: 16,
};

export interface BundleInspection {
  /** First `manifest.json` at the root or one level down, or null. */
  manifestJson: string | null;
  compressedBytes: number;
  expandedBytes: number;
  entries: number;
}

export class BundleLimitError extends Error {
  constructor(readonly limit: keyof BundleLimits, readonly max: number) {
    super(`Bundle exceeds the ${limit} limit of ${max}`);
    this.name = "BundleLimitError";
  }
}

export class BundleArchiveError extends Error {
  constructor(reason: string) {
    super(`Invalid bundle archive: ${reason}`);
    this.name = "BundleArchiveError";
  }
}

export class BundleInspectionUnavailableError extends Error {
  constructor() {
    super("This Node.js runtime has no zstd support (22.15+ or 23.8+ is required)");
    this.name = "BundleInspectionUnavailableError";
  }
}

/** The zstd part of `node:zlib`, which the installed `@types/node` does not declare. */
interface ZstdZlib {
  createZstdDecompress?: (options: { params: Record<number, number> }) => Transform & { bytesWritten: number };
  constants: { ZSTD_d_windowLogMax?: number };
}

function createDecoder(windowBytes: number) {
  const { createZstdDecompress, constants } = zlib as unknown as ZstdZlib;
  if (typeof createZstdDecompress !== "function" || constants.ZSTD_d_windowLogMax === undefined) {
    throw new BundleInspectionUnavailableError();
  }
  return createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: Math.log2(windowBytes) } });
}

function checkPath(name: string, maxBytes: number): void {
  if (Buffer.byteLength(name) > maxBytes) throw new BundleLimitError("pathBytes", maxBytes);
  if (name.startsWith("/") || name.includes("\\") || name.includes("\0") || name.split("/").includes("..")) {
    throw new BundleArchiveError("unsafe entry path");
  }
}

/**
 * tar-stream copies every PAX global record onto each later PAX header,
 * synchronously, so a large global header turns a few KiB of upload into minutes
 * of blocked event loop within the other limits. It has no option for this, so
 * guard the field it keeps them in. A test fails if that field is renamed.
 */
function boundPaxGlobal(extract: tarStream.Extract, max: number, fail: (error: Error) => Error): void {
  let records: object | null = null;
  Object.defineProperty(extract, "_paxGlobal", {
    get: () => records,
    set: (next: object | null) => {
      if (next && Object.keys(next).length > max) throw fail(new BundleLimitError("paxGlobalRecords", max));
      records = next;
    },
  });
}

/**
 * Read `source` to the end, enforcing every limit. `source` is destroyed on any
 * failure. Throws BundleLimitError, BundleArchiveError,
 * BundleInspectionUnavailableError, or whatever error `source` itself raised.
 */
export async function inspectBundle(source: Readable, limits: Partial<BundleLimits> = {}): Promise<BundleInspection> {
  const max: BundleLimits = { ...DEFAULT_BUNDLE_LIMITS, ...limits };
  let decoder: ReturnType<typeof createDecoder>;
  try {
    decoder = createDecoder(max.windowBytes);
  } catch (error) {
    source.destroy();
    throw error;
  }
  const extract = tarStream.extract();

  // pipeline() destroys every stage with the first error, so whoever reports it
  // first is the one that raised it.
  let failure: Error | undefined;
  const fail = (error: Error): Error => (failure ??= error);
  source.on("error", fail);
  decoder.on("error", (error: NodeJS.ErrnoException) => {
    fail(
      error.code === "ZSTD_error_frameParameter_windowTooLarge"
        ? new BundleLimitError("windowBytes", max.windowBytes)
        : new BundleArchiveError(error.message),
    );
  });
  extract.on("error", (error: Error) => fail(new BundleArchiveError(error.message)));
  boundPaxGlobal(extract, max.paxGlobalRecords, fail);

  let compressedBytes = 0;
  let expandedBytes = 0;
  let entries = 0;
  /** `expandedBytes` when the tar parser last produced an entry or entry data. */
  let progressAt = 0;
  let manifest: Promise<string> | null = null;

  extract.on("entry", (header, entry, next) => {
    // Refusing an entry destroys its stream with the error; unhandled, that
    // 'error' event would take down the process.
    entry.on("error", () => {});
    progressAt = expandedBytes;

    try {
      if (++entries > max.entries) throw new BundleLimitError("entries", max.entries);
      // A PAX record can override the size with any text.
      const size = header.size as number;
      if (!Number.isSafeInteger(size) || size < 0) throw new BundleArchiveError("invalid entry size");
      checkPath(header.name, max.pathBytes);

      const name = header.name.replace(/^\.\//, "").replace(/\/$/, "");
      const isManifest = manifest === null && /^([^/]+\/)?manifest\.json$/.test(name);
      if (isManifest && size > max.manifestBytes) throw new BundleLimitError("manifestBytes", max.manifestBytes);

      const chunks: Buffer[] = [];
      entry.on("data", (chunk: Buffer) => {
        progressAt = expandedBytes;
        if (isManifest) chunks.push(chunk);
      });
      const read = new Promise<string>((resolve) => {
        entry.on("end", () => {
          resolve(Buffer.concat(chunks).toString("utf-8"));
          next();
        });
      });
      if (isManifest) manifest = read;
    } catch (error) {
      next(fail(error as Error));
    }
  });

  async function* countCompressed(chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      compressedBytes += chunk.length;
      if (compressedBytes > max.compressedBytes) throw fail(new BundleLimitError("compressedBytes", max.compressedBytes));
      yield chunk;
    }
  }

  async function* countExpanded(chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      // Checked before counting this chunk: the parser has not seen it yet.
      if (expandedBytes - progressAt > max.metadataBytes) throw fail(new BundleLimitError("metadataBytes", max.metadataBytes));
      expandedBytes += chunk.length;
      if (expandedBytes > max.expandedBytes) throw fail(new BundleLimitError("expandedBytes", max.expandedBytes));
      yield chunk;
    }
  }

  try {
    await pipeline(source, countCompressed, decoder, countExpanded, extract as unknown as NodeJS.WritableStream);
  } catch (error) {
    throw failure ?? error;
  }

  // Node 22 stops silently after the first zstd frame and Node 26 ignores
  // trailing garbage. The runner reads every frame, so nothing may go unread.
  if (decoder.bytesWritten !== compressedBytes) throw new BundleArchiveError("data after the zstd frame");
  // Node 22 also accepts a truncated frame, which can yield no output at all.
  if (expandedBytes === 0) throw new BundleArchiveError("empty or truncated");

  return { manifestJson: manifest === null ? null : await manifest, compressedBytes, expandedBytes, entries };
}
