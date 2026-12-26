import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BundleArchiveError,
  BundleLimitError,
  DEFAULT_BUNDLE_LIMITS,
  inspectBundle,
  type BundleLimits,
} from '../../lib/extensions/bundles/inspect-bundle';
import { bundle, MANIFEST, TAR_END, tarEntry, tarFiller, tarHeader, zstdFrame } from './helpers/bundleFixtures';

const KiB = 1024;
const MiB = 1024 * KiB;

function sourceOf(...chunks: Buffer[]) {
  return Readable.from(chunks);
}

/** Inspect, and on refusal also require that the source was destroyed. */
async function inspect(bytes: Buffer | Buffer[], limits: Partial<BundleLimits> = {}) {
  const source = sourceOf(...[bytes].flat());
  try {
    return await inspectBundle(source, limits);
  } catch (error) {
    expect(source.destroyed).toBe(true);
    throw error;
  }
}

const overLimit = (limit: keyof BundleLimits) => ({ name: 'BundleLimitError', limit });

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body);
  while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}
const withPax = (key: string, value: string, content = '') =>
  [tarEntry('PaxHeader', paxRecord(key, value), 'x'), tarEntry('file', content)];

const manifestEntry = tarEntry('manifest.json', MANIFEST);

describe('inspectBundle reads a valid bundle', () => {
  it.each(['manifest.json', './manifest.json', 'package/manifest.json'])('returns %s', async (name) => {
    const bytes = bundle(tarEntry(name, MANIFEST), tarEntry('dist/main.wasm', 'wasm'));
    expect(await inspect(bytes)).toEqual({
      manifestJson: MANIFEST,
      compressedBytes: bytes.length,
      expandedBytes: 4 * 512 + 1024,
      entries: 2,
    });
  });

  it('ignores a manifest two levels down and keeps the first one that matches', async () => {
    const bytes = bundle(tarEntry('a/b/manifest.json', 'deep'), tarEntry('pkg/manifest.json', 'first'), tarEntry('manifest.json', 'second'));
    expect((await inspect(bytes)).manifestJson).toBe('first');
    expect((await inspect(bundle(tarEntry('a/b/manifest.json', 'deep')))).manifestJson).toBeNull();
  });

  it('reads a manifest that is the last bytes of an archive without an end marker', async () => {
    expect((await inspect(zstdFrame([tarEntry('manifest.json', MANIFEST)]))).manifestJson).toBe(MANIFEST);
  });

  it('accepts a streamed compressor frame, which declares no content size', async () => {
    const tar = Buffer.concat([manifestEntry, TAR_END]);
    const compress = (zlib as any).createZstdCompress({ params: { [(zlib.constants as any).ZSTD_c_compressionLevel]: 19 } });
    const chunks: Buffer[] = [];
    for await (const chunk of Readable.from([tar]).pipe(compress)) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    // Frame_Header_Descriptor: no content-size field and not single-segment.
    expect(bytes[4] & 0xe0).toBe(0);
    expect((await inspect(bytes)).manifestJson).toBe(MANIFEST);
  });

  it('accepts large entries under the default metadata bound', async () => {
    const bytes = bundle(manifestEntry, tarFiller('a.bin', 20 * MiB), tarFiller('b.bin', 20 * MiB));
    expect((await inspect(bytes)).entries).toBe(3);
  });

  it('allows symlinks, directories and a supplied "./" root', async () => {
    const bytes = bundle(tarEntry('./', '', '5'), tarHeader('link', 0, '2'), manifestEntry);
    expect((await inspect(bytes)).entries).toBe(3);
  });
});

describe('inspectBundle limits, at the value and one over', () => {
  const tar = Buffer.concat([manifestEntry, tarEntry('ui/index.html', '<p>'), TAR_END]);
  const bytes = zstdFrame([tar]);

  it.each([
    ['compressedBytes', bytes.length],
    ['expandedBytes', tar.length],
    ['entries', 2],
    ['pathBytes', 'ui/index.html'.length],
    ['manifestBytes', Buffer.byteLength(MANIFEST)],
  ] as const)('%s', async (limit, exact) => {
    await expect(inspect(bytes, { [limit]: exact })).resolves.toMatchObject({ entries: 2 });
    await expect(inspect(bytes, { [limit]: exact - 1 })).rejects.toMatchObject({ ...overLimit(limit), max: exact - 1 });
  });

  it('applies the default path and manifest sizes exactly', async () => {
    await expect(inspect(bundle(withPax('path', 'a'.repeat(1024))))).resolves.toMatchObject({ entries: 1 });
    await expect(inspect(bundle(withPax('path', 'a'.repeat(1025))))).rejects.toMatchObject(overLimit('pathBytes'));
    await expect(inspect(bundle(tarEntry('manifest.json', MANIFEST.padEnd(MiB))))).resolves.toMatchObject({ entries: 1 });
    await expect(inspect(bundle(tarEntry('manifest.json', MANIFEST.padEnd(MiB + 1))))).rejects.toMatchObject(overLimit('manifestBytes'));
  });

  it('accepts an 8 MiB zstd window and refuses 16 MiB', async () => {
    const tarBytes = [manifestEntry, TAR_END];
    await expect(inspect(zstdFrame(tarBytes, 23))).resolves.toMatchObject({ manifestJson: MANIFEST });
    await expect(inspect(zstdFrame(tarBytes, 24))).rejects.toMatchObject(overLimit('windowBytes'));
  });

  it('refuses a 10-byte frame that declares a 1 GiB window', async () => {
    const frame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0xa0, 0x01, 0x00, 0x00]);
    await expect(inspect(frame)).rejects.toMatchObject(overLimit('windowBytes'));
  });

  it('refuses a high-ratio bomb at the default expanded size', async () => {
    const bytes = bundle(tarFiller('bomb', 600 * MiB));
    await expect(inspect(bytes)).rejects.toMatchObject({ ...overLimit('expandedBytes'), max: DEFAULT_BUNDLE_LIMITS.expandedBytes });
  });
});

describe('inspectBundle bounds tar metadata', () => {
  // tar-stream buffers these bodies without emitting an entry.
  it.each([['PAX', 'x'], ['PAX global', 'g'], ['GNU long name', 'L']])('refuses a 200 MiB %s body', async (_name, type) => {
    const bytes = zstdFrame([tarHeader('long', 200 * MiB, type), { fill: 0x41, length: 200 * MiB }, TAR_END]);
    await expect(inspect(bytes)).rejects.toMatchObject(overLimit('metadataBytes'));
  });

  // The bound is checked per stream chunk, so these stay a few chunks clear of it.
  it('allows a body under the bound and refuses one over it', async () => {
    const body = (size: number) => bundle(tarEntry('PaxHeader', paxRecord('comment', 'c'.repeat(size)), 'x'), manifestEntry);
    await expect(inspect(body(900 * KiB))).resolves.toMatchObject({ entries: 1 });
    await expect(inspect(body(2 * MiB))).rejects.toMatchObject(overLimit('metadataBytes'));
  });
});

describe('inspectBundle bounds PAX global records', () => {
  const global = (count: number) =>
    tarEntry('g', Array.from({ length: count }, (_, i) => paxRecord(`k${i}`, 'v')).join(''), 'g');

  it('allows the value and refuses one over', async () => {
    const max = DEFAULT_BUNDLE_LIMITS.paxGlobalRecords;
    await expect(inspect(bundle(global(max), withPax('comment', 'c')))).resolves.toMatchObject({ entries: 1 });
    await expect(inspect(bundle(global(max + 1), manifestEntry))).rejects.toMatchObject(overLimit('paxGlobalRecords'));
  });

  // Copied onto every later PAX header, these would block the event loop for about a minute.
  it('refuses a large global header before it is copied around', async () => {
    const pax = tarEntry('PaxHeader', paxRecord('a', ''), 'x');
    const bytes = (zlib as any).zstdCompressSync(Buffer.concat([global(40_000), ...Array(400).fill(pax), manifestEntry, TAR_END]));
    await expect(inspect(bytes)).rejects.toMatchObject(overLimit('paxGlobalRecords'));
  }, 5_000);
});

describe('inspectBundle refuses malformed archives', () => {
  const valid = bundle(manifestEntry);
  const noise = Buffer.alloc(300 * KiB, 0x55);

  it.each([
    ['not zstd', [Buffer.from('not a zstd frame at all')]],
    ['empty input', [Buffer.alloc(0)]],
    ['not tar', [zstdFrame([Buffer.alloc(1024, 0x41)])]],
    ['trailing garbage', [Buffer.concat([valid, Buffer.from('trailing garbage')])]],
    ['trailing garbage in its own chunk', [valid, Buffer.from('trailing garbage')]],
    ['many trailing chunks', [Buffer.concat([valid, noise]), noise, noise]],
    ['input cut inside an entry', [zstdFrame([manifestEntry, tarFiller('a', MiB)].flat()).subarray(0, -20)]],
    ['a frame cut before any output', [valid.subarray(0, 8)]],
    ['an archive cut inside an entry', [zstdFrame([tarHeader('a', 4096), Buffer.alloc(100)])]],
  ])('%s', async (_name, chunks) => {
    await expect(inspect(chunks)).rejects.toBeInstanceOf(BundleArchiveError);
  });

  // Node 22 leaves a second frame unread; Node 26 reads it. Neither may let it through.
  it.each([
    ['in the same chunk', (a: Buffer, b: Buffer) => [Buffer.concat([a, b])]],
    ['in its own chunk', (a: Buffer, b: Buffer) => [a, b]],
  ])('does not let a second frame hide a bomb %s', async (_name, split) => {
    const bomb = bundle(tarFiller('bomb', 600 * MiB));
    const error = await inspect(split(valid, bomb)).catch((e) => e);
    expect([BundleArchiveError, BundleLimitError].some((type) => error instanceof type)).toBe(true);
  });

  it.each([
    ['absolute path', tarEntry('/etc/passwd')],
    ['parent segment', tarEntry('a/../../b')],
    ['backslash', tarEntry('a\\b')],
    ['NUL from a PAX path', withPax('path', 'a\0b')],
    ['parent segment from a PAX path', withPax('path', '../b')],
  ])('unsafe path: %s', async (_name, entry) => {
    await expect(inspect(bundle(manifestEntry, entry))).rejects.toThrow('unsafe entry path');
  });

  it.each(['abc', '-5', '99999999999999999999'])('PAX size %s', async (size) => {
    await expect(inspect(bundle(withPax('size', size, 'x')))).rejects.toThrow('invalid entry size');
  });
});

describe('inspectBundle failures outside the archive', () => {
  afterEach(() => {
    vi.doUnmock('node:zlib');
    vi.resetModules();
  });

  it('rethrows an error from the source unchanged', async () => {
    const failure = new Error('connection reset');
    const source = Readable.from((function* () {
      yield bundle(manifestEntry).subarray(0, 10);
      throw failure;
    })());
    await expect(inspectBundle(source)).rejects.toBe(failure);
  });

  it('fails closed when the runtime has no zstd', async () => {
    vi.resetModules();
    vi.doMock('node:zlib', () => ({ constants: {}, createZstdDecompress: undefined }));
    const fresh = await import('../../lib/extensions/bundles/inspect-bundle');
    const source = sourceOf(bundle(manifestEntry));
    await expect(fresh.inspectBundle(source)).rejects.toMatchObject({ name: 'BundleInspectionUnavailableError' });
    expect(source.destroyed).toBe(true);
  });
});
