import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { Header, Pax } from 'tar';
import { bundleLimits } from './limits';

const BLOCK = 512;
const MAX_TAR_METADATA = 64 * 1024;

function safeTarPath(path: string): string {
  const name = path.replace(/^\.\//, '').replace(/\/$/, '');
  if (/^\/|^[a-z]:|[\\\0]/i.test(name) || name.split('/').includes('..')) {
    throw new Error('Unsafe tar path');
  }
  return name;
}

export async function extractBundleManifest(input: Readable, compressedSize: number): Promise<string | undefined> {
  if (compressedSize <= 0 || compressedSize > bundleLimits.compressed) {
    input.destroy();
    throw new Error('Compressed bundle limit exceeded');
  }
  let compressed = 0;
  let expanded = 0;
  const cap = Math.min(bundleLimits.expanded, compressedSize * bundleLimits.ratio);
  // The repository's Node types predate native Zstandard support in Node 22.
  const nativeZstd = zlib as typeof zlib & {
    createZstdDecompress(options: { params: Record<number, number>; chunkSize: number; readableHighWaterMark: number }): Transform;
    constants: { ZSTD_d_windowLogMax: number };
  };
  const decoder = nativeZstd.createZstdDecompress({
    params: { [nativeZstd.constants.ZSTD_d_windowLogMax]: 23 },
    chunkSize: 1024,
    readableHighWaterMark: 1024,
  });
  const pipe = pipeline(input, new Transform({
    transform(chunk, _, callback) {
      compressed += chunk.length;
      callback(compressed > compressedSize ? new Error('Compressed bundle limit exceeded') : null, chunk);
    },
  }), decoder);
  void pipe.catch(() => {});

  const chunks = decoder.iterator({ destroyOnReturn: true });
  let current = Buffer.alloc(0);
  async function take(size: number, capture: boolean): Promise<Buffer | undefined> {
    const buffers: Buffer[] = [];
    let remaining = size;
    while (remaining > 0) {
      if (!current.length) {
        const next = await chunks.next();
        if (next.done) {
          if (remaining !== size) throw new Error('Truncated tar entry');
          return undefined;
        }
        const chunk = next.value as Buffer<ArrayBuffer>;
        expanded += chunk.length;
        if (expanded > cap) throw new Error('Expanded bundle limit exceeded');
        current = chunk;
      }
      const count = Math.min(current.length, remaining);
      if (capture) buffers.push(current.subarray(0, count));
      current = current.subarray(count);
      remaining -= count;
    }
    return capture ? Buffer.concat(buffers, size) : Buffer.alloc(0);
  }

  let perEntry: Pax | undefined;
  let global: Pax | undefined;
  let longPath: string | undefined;
  try {
    for (let count = 0; ; count++) {
      const bytes = await take(BLOCK, true);
      if (!bytes) return;
      const raw = new Header(bytes);
      if (raw.nullBlock) return;
      if (!raw.cksumValid) throw new Error('Invalid tar checksum');
      if (count >= bundleLimits.entries) throw new Error('Too many tar entries');
      const metadata = ['ExtendedHeader', 'GlobalExtendedHeader', 'NextFileHasLongPath', 'OldGnuLongPath', 'NextFileHasLongLinkpath'].includes(raw.type);
      const header = metadata ? raw : new Header(bytes, 0, perEntry, global);
      const size = header.size ?? 0;
      if (!Number.isSafeInteger(size) || size < 0 || size > cap) throw new Error('Invalid tar entry size');
      const name = safeTarPath((metadata ? raw.path : longPath ?? header.path) ?? '');
      const isManifest = !metadata && /^(?:[^/]+\/)?manifest\.json$/.test(name);
      if (isManifest && (header.type !== 'File' && header.type !== 'OldFile' || size > bundleLimits.manifest)) {
        throw new Error('Invalid manifest entry');
      }
      if (metadata && size > MAX_TAR_METADATA) throw new Error('Tar metadata exceeds limit');
      const data = await take(size, metadata || isManifest);
      if (!data) throw new Error('Truncated tar entry');
      if (isManifest) return data.toString('utf8');
      const padding = (BLOCK - size % BLOCK) % BLOCK;
      if (!await take(padding, false)) throw new Error('Truncated tar padding');

      if (raw.type === 'ExtendedHeader') perEntry = Pax.parse(data.toString('utf8'));
      else if (raw.type === 'GlobalExtendedHeader') global = Pax.parse(data.toString('utf8'));
      else if (raw.type === 'NextFileHasLongPath' || raw.type === 'OldGnuLongPath') {
        longPath = safeTarPath(data.toString('utf8').replace(/\0.*$/, ''));
      } else if (!metadata) {
        perEntry = undefined;
        longPath = undefined;
      }
    }
  } finally {
    decoder.destroy();
    await pipe.catch(() => undefined);
  }
}
