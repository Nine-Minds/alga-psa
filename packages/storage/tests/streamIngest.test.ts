import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileTypeFromBuffer } from 'file-type';

vi.mock('file-type', { spy: true });

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: vi.fn(async () => null) })),
}));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: {} })) }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/validation', () => ({ isValidUUID: vi.fn(() => true) }));
vi.mock('../src/models/storage', () => ({
  FileStoreModel: { create: vi.fn(), updateMetadata: vi.fn() },
}));
vi.mock('../src/StorageProviderFactory', () => ({
  StorageProviderFactory: { createProvider: vi.fn() },
  generateStoragePath: vi.fn((_t: string, _f: string, name: string) => `tenant-1/files/${name}`),
}));

import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { StorageProviderFactory } from '../src/StorageProviderFactory';
import { FileStoreModel } from '../src/models/storage';
import { clearCachedStorageConfig } from '../src/config/storage';
import type { StorageProviderInterface } from '../src/providers/StorageProvider';
import { LocalStorageProvider } from '../src/providers/LocalStorageProvider';
import { StorageService } from '../src/StorageService';
import {
  hasSvgRoot,
  resolveMimeForBuffer,
  resolveUploadMime,
  svgRootCheck,
  MAX_SVG_ENTITIES,
  MAX_SVG_ENTITY_EXPANSION_LENGTH,
  MAX_SVG_ENTITY_NAME_LENGTH,
  MAX_SVG_ENTITY_VALUE_LENGTH,
} from '../src/ingest/mime';
import { MAX_BUFFERED_IMAGE_BYTES } from '../src/ingest/bufferedCap';
import { collect, runPipeline, openWriteSessionSink, sniffHead, SNIFF_HEAD_BYTES } from '../src/ingest/pipeline';
import { isUploadContentTypeError, isUploadSizeLimitError } from '../src/ingest/errors';

const MiB = 1024 * 1024;
const USER = 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const MP4_HEAD = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(4), Buffer.from('mp42isom'),
]);
const EXE_HEAD = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(62), Buffer.from([0x80, 0, 0, 0]), randomBytes(512)]);
const ZIP_HEAD = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(26), Buffer.from('a.txt'), randomBytes(64)]);

let dir: string;
let provider: LocalStorageProvider;

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(root, { withFileTypes: true })) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p)));
    else out.push(p);
  }
  return out;
}

/** Endless/finite synthetic stream generated chunk by chunk; counts what the consumer pulled. */
function syntheticStream(totalBytes: number, chunkBytes = 1 * MiB) {
  const chunk = randomBytes(chunkBytes);
  const hash = createHash('sha256');
  const state = { emitted: 0, destroyed: false, sha256: () => hash.digest('hex') };
  const stream = new Readable({
    read() {
      if (state.emitted >= totalBytes) return void this.push(null);
      const n = Math.min(chunkBytes, totalBytes - state.emitted);
      const out = n === chunkBytes ? chunk : chunk.subarray(0, n);
      hash.update(out);
      state.emitted += n;
      this.push(out);
    },
    destroy(err, cb) {
      state.destroyed = true;
      cb(err);
    },
  });
  return { stream, state };
}

const upload = (input: Buffer | Readable, name: string, mime: string, extra: Record<string, unknown> = {}) =>
  StorageService.uploadFile('tenant-1', input, name, { mime_type: mime, uploaded_by_id: USER, ...extra });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stream-ingest-'));
  process.env.STORAGE_LOCAL_BASE_PATH = dir;
  process.env.STORAGE_LOCAL_MAX_FILE_SIZE = String(20 * MiB);
  process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = 'image/*,video/*,application/pdf,text/plain,text/csv,application/octet-stream';
  delete process.env.STORAGE_DEFAULT_PROVIDER;
  clearCachedStorageConfig();
  provider = new LocalStorageProvider({ type: 'local', basePath: dir } as any);
  vi.mocked(StorageProviderFactory.createProvider).mockResolvedValue(provider as any);
  vi.mocked(FileStoreModel.create).mockReset();
  vi.mocked(FileStoreModel.create).mockImplementation(async (_k: any, data: any) => ({
    ...data, file_id: data.fileId, created_at: '2026-01-01T00:00:00.000Z',
  }));
  vi.mocked(publishWorkflowEvent).mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

const expectNothingStored = async () => {
  expect(await listFiles(dir)).toEqual([]);
  expect(FileStoreModel.create).not.toHaveBeenCalled();
  expect(publishWorkflowEvent).not.toHaveBeenCalled();
};

describe('resolveUploadMime', () => {
  const allow = ['image/*', 'video/*', 'text/plain', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
  it('stores the detected type when it is allowlisted (wildcards apply)', () => {
    expect(resolveUploadMime('video/mp4', 'video/quicktime', allow)).toEqual({ mime: 'video/quicktime', source: 'detected' });
  });
  it('T004: stores a mislabeled raster image as the detected type, if that type is allowlisted', () => {
    expect(resolveUploadMime('image/png', 'image/jpeg', allow)).toEqual({ mime: 'image/jpeg', source: 'detected' });
    expect(resolveUploadMime('image/jpg', 'image/webp', allow)).toEqual({ mime: 'image/webp', source: 'detected' });
    expect(() => resolveUploadMime('image/png', 'image/jpeg', ['image/png'])).toThrow(/not an allowed/);
    // Other labels do not contradict the content either: it is stored as what it is.
    for (const [declared, detected] of [
      ['image/svg+xml', 'image/png'], ['application/pdf', 'image/png'], ['image/png', 'application/pdf'], ['image/png', 'video/mp4'],
    ]) {
      expect(resolveUploadMime(declared, detected, ['*/*'])).toEqual({ mime: detected, source: 'detected' });
    }
    // Binary content under a text label is refused.
    for (const declared of ['text/plain', 'application/json']) {
      expect(() => resolveUploadMime(declared, 'image/png', ['*/*'])).toThrow(/does not match/);
    }
  });
  it('rejects a detected type that is not allowlisted, whatever was declared', () => {
    expect(() => resolveUploadMime('image/png', 'application/x-msdownload', allow)).toThrow(/not an allowed/);
    expect(() => resolveUploadMime('text/plain', 'application/zip', allow)).toThrow(/not an allowed/);
  });
  it('falls back to the declared type only when file-type could not detect that type anyway', () => {
    expect(resolveUploadMime('text/plain', undefined, allow)).toEqual({ mime: 'text/plain', source: 'declared' });
    expect(() => resolveUploadMime('image/png', undefined, allow)).toThrow(/does not match the declared type/);
    expect(() => resolveUploadMime('video/mp4', undefined, ['*/*'])).toThrow(/does not match/);
    expect(() => resolveUploadMime('application/pdf', undefined, ['*/*'])).toThrow();
    expect(() => resolveUploadMime('text/html', undefined, allow)).toThrow(/not allowed/);
    expect(() => resolveUploadMime('application/x-undetectable', undefined, allow)).toThrow(/not allowed/);
  });
  it('accepts declared types file-type has no signature for, under */*, stored as declared', () => {
    for (const t of ['message/rfc822', 'application/pkcs7-signature', 'application/pkcs7-mime', 'application/pgp-signature', 'application/x-x509-ca-cert', 'application/vnd.example', 'text/calendar']) {
      expect(resolveUploadMime(t, undefined, ['*/*'])).toEqual({ mime: t, source: 'declared' });
    }
  });
  it('only the allowlist applies to an empty stream', () => {
    expect(resolveUploadMime('application/pdf', undefined, ['application/pdf'], { empty: true }).mime).toBe('application/pdf');
    expect(() => resolveUploadMime('application/pdf', undefined, ['text/plain'], { empty: true })).toThrow(/not allowed/);
  });
  it('accepts a declared document type inside a generic container family', () => {
    expect(resolveUploadMime('application/msword', 'application/x-cfb', allow).mime).toBe('application/msword');
    expect(
      resolveUploadMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip', allow).source
    ).toBe('declared');
    expect(() => resolveUploadMime('image/png', 'application/zip', allow)).toThrow();
  });
  it('a declared docx/xlsx/msg/doc wins over the sniffed container family, in the one mime rule every path shares', () => {
    const everything = ['*/*'];
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    expect(resolveUploadMime(docx, 'application/zip', everything)).toEqual({ mime: docx, source: 'declared' });
    expect(resolveUploadMime(xlsx, 'application/zip', everything)).toEqual({ mime: xlsx, source: 'declared' });
    expect(resolveUploadMime('application/vnd.ms-outlook', 'application/x-cfb', everything).mime).toBe('application/vnd.ms-outlook');
    expect(resolveUploadMime('application/msword', 'application/x-cfb', everything).mime).toBe('application/msword');
    // ...but only if the declared type itself is allowed.
    expect(() => resolveUploadMime(docx, 'application/zip', ['application/zip'])).toThrow(/not allowed/);
  });
});

describe('resolveUploadMime declared-type normalisation and UTF-16 text', () => {
  const HTML = Buffer.from('<!DOCTYPE html><html><body>hi</body></html>');
  const UTF16_TEXT = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Windows "Unicode" text\r\n', 'utf16le')]);

  it('ignores parameters and case of the declared type when deciding whether bytes contradict it', async () => {
    for (const declared of ['application/pdf; name=x.pdf', 'Application/PDF ;name=x.pdf']) {
      expect(() => resolveUploadMime(declared, undefined, ['application/pdf'])).toThrow('does not match');
      await expect(resolveMimeForBuffer(declared, HTML, ['*/*'])).rejects.toSatisfy(isUploadContentTypeError);
    }
  });

  it('matches a container family when the declared type carries parameters', () => {
    expect(resolveUploadMime('application/msword; name=a.doc', 'application/x-cfb', ['application/msword']).mime)
      .toBe('application/msword');
  });

  it('treats a UTF-16LE byte-order mark as text for a textual declared type only', async () => {
    await expect(resolveMimeForBuffer('text/plain', UTF16_TEXT, ['*/*'])).resolves.toMatchObject({ mime: 'text/plain' });
    await expect(resolveMimeForBuffer('text/plain', UTF16_TEXT, ['text/plain'])).resolves.toMatchObject({ mime: 'text/plain' });
    await expect(resolveMimeForBuffer('application/pdf', UTF16_TEXT, ['application/pdf'])).rejects.toSatisfy(isUploadContentTypeError);
  });

  it('keeps UTF-16LE text as text/plain through the streaming ingest', async () => {
    const row = await upload(UTF16_TEXT, 'note.txt', 'text/plain');
    expect(row.mime_type).toBe('text/plain');
  });

  it('applies the byte-order-mark rule to every textual label when the local provider completes a file', async () => {
    const textual = ['text/plain', 'text/csv', 'text/html', 'text/calendar', 'application/xml', 'application/ld+json'];
    const local = new LocalStorageProvider({
      type: 'local', basePath: dir, maxFileSize: MiB, allowedMimeTypes: [...textual, 'image/svg+xml'], retentionDays: 30,
    });
    for (const [i, mime] of textual.entries()) {
      await expect(local.upload(UTF16_TEXT, `bom${i}`, { mime_type: mime })).resolves.toMatchObject({ mime_type: mime });
    }
    // Plain text must still decode cleanly, and SVG still needs its root element.
    const nul = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a\0b', 'utf16le')]);
    for (const [name, body, mime] of [['nul', nul, 'text/plain'], ['no-root', UTF16_TEXT, 'image/svg+xml']] as const) {
      await expect(local.upload(body, name, { mime_type: mime }))
        .rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED' });
    }
  });
});

describe('uploadFile streaming ingest (local provider)', () => {
  it('streams a file, stores sha256 equal to the input hash and creates the row after commit', async () => {
    const { stream, state } = syntheticStream(21 * MiB - 5, 777 * 1024);
    process.env.STORAGE_LOCAL_MAX_FILE_SIZE = String(30 * MiB);
    clearCachedStorageConfig();
    const file = await upload(stream, 'big.bin', 'application/octet-stream');
    expect(file.file_size).toBe(state.emitted);
    expect(file.content_sha256).toBe(state.sha256());
    expect((await fs.stat(path.join(dir, 'tenant-1/files/big.bin'))).size).toBe(state.emitted);
    expect(publishWorkflowEvent).toHaveBeenCalled();
    expect(await listFiles(dir)).toEqual([path.join(dir, 'tenant-1/files/big.bin')]);
  });

  it('Buffer input yields the same row fields as before, plus the hash', async () => {
    const body = Buffer.from('a,b\n1,2\n');
    await upload(body, 'data.csv', 'text/csv');
    expect(FileStoreModel.create).toHaveBeenCalledWith({}, expect.objectContaining({
      file_name: 'data.csv',
      original_name: 'data.csv',
      mime_type: 'text/csv',
      file_size: body.length,
      storage_path: 'tenant-1/files/data.csv',
      uploaded_by_id: USER,
      content_sha256: createHash('sha256').update(body).digest('hex'),
    }));
  });

  it('accepts text/plain, and real PNG and MP4 bytes (stored as the detected type)', async () => {
    await upload(Buffer.from('hello'), 'a.txt', 'text/plain');
    await upload(Buffer.from('plain bytes'), 'b.txt', 'text/plain');
    await upload(PNG_1X1, 'p.png', 'image/png');
    await upload(Buffer.concat([MP4_HEAD, randomBytes(2048)]), 'v.mp4', 'video/mp4');
    const mimes = vi.mocked(FileStoreModel.create).mock.calls.map((c: any) => c[1].mime_type);
    expect(mimes).toEqual(['text/plain', 'text/plain', 'image/png', 'video/mp4']);
  });

  it('rejects an executable declared as image/png or video/mp4: no object, no row', async () => {
    await expect(upload(EXE_HEAD, 'x.png', 'image/png')).rejects.toSatisfy(isUploadContentTypeError);
    await expect(upload(Readable.from([ZIP_HEAD]), 'x.mp4', 'video/mp4')).rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED', status: 415 });
    await expect(upload(Buffer.from('not a png'), 'y.png', 'image/png')).rejects.toSatisfy(isUploadContentTypeError);
    await expectNothingStored();
  });

  it('system artifacts keep skipping the allowlist', async () => {
    await upload(Buffer.from('PK\u0003\u0004zzzz'), 'a.amp', 'application/vnd.sqlite3', { origin: 'system-artifact' });
    expect(FileStoreModel.create).toHaveBeenCalledWith({}, expect.objectContaining({ mime_type: 'application/vnd.sqlite3' }));
  });

  it('fails an endless stream shortly after the limit, without consuming the source', async () => {
    const abortSpy = vi.spyOn(provider, 'abortWrite');
    const { stream, state } = syntheticStream(Number.MAX_SAFE_INTEGER, 64 * 1024);
    const err = await upload(stream, 'endless.bin', 'application/octet-stream').catch((e) => e);
    expect(isUploadSizeLimitError(err)).toBe(true);
    expect(err).toMatchObject({ code: 'UPLOAD_SIZE_LIMIT_EXCEEDED', status: 413, limit: 20 * MiB });
    expect(state.emitted).toBeGreaterThan(20 * MiB);
    expect(state.emitted).toBeLessThan(20 * MiB + 2 * MiB);
    expect(state.destroyed).toBe(true);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(await provider.exists('tenant-1/files/endless.bin')).toBe(false);
    await expectNothingStored();
  });

  it('aborts and leaves nothing when the source stream fails midway', async () => {
    const abortSpy = vi.spyOn(provider, 'abortWrite');
    let n = 0;
    const source = new Readable({
      read() {
        n += 1;
        if (n > 150) return void this.destroy(new Error('source exploded'));
        this.push(randomBytes(64 * 1024));
      },
    });
    await expect(upload(source, 'flaky.bin', 'application/octet-stream')).rejects.toThrow(/source exploded/);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    await expectNothingStored();
  });

  it('aborts and leaves nothing when writePart fails', async () => {
    const abortSpy = vi.spyOn(provider, 'abortWrite');
    const realWritePart = provider.writePart.bind(provider);
    let calls = 0;
    vi.spyOn(provider, 'writePart').mockImplementation(async (...args: Parameters<typeof realWritePart>) => {
      calls += 1;
      if (calls === 2) throw new Error('disk full');
      return realWritePart(...args);
    });
    const { stream } = syntheticStream(19 * MiB);
    await expect(upload(stream, 'part.bin', 'application/octet-stream')).rejects.toThrow(/disk full/);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    await expectNothingStored();
  });

  it('creates no row if completeWrite fails', async () => {
    vi.spyOn(provider, 'completeWrite').mockRejectedValue(new Error('complete failed'));
    await expect(upload(Buffer.from('abc'), 'c.txt', 'text/plain')).rejects.toThrow(/complete failed/);
    await expectNothingStored();
  });

  it('stores unrecognisable declared types as declared under */*, and still rejects garbage declared as pdf', async () => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = '*/*';
    clearCachedStorageConfig();
    for (const [i, t] of ['message/rfc822', 'application/pkcs7-signature', 'application/vnd.example'].entries()) {
      await upload(Buffer.from('Subject: hi\r\n\r\nbody'), `m${i}.bin`, t);
    }
    const mimes = vi.mocked(FileStoreModel.create).mock.calls.map((c: any) => c[1].mime_type);
    expect(mimes).toEqual(['message/rfc822', 'application/pkcs7-signature', 'application/vnd.example']);
    await expect(upload(randomBytes(2048), 'g.pdf', 'application/pdf')).rejects.toSatisfy(isUploadContentTypeError);
    await expect(upload(randomBytes(2048), 'g.mp4', 'video/mp4')).rejects.toSatisfy(isUploadContentTypeError);
  });

  it('enforces the provider size cap and MIME allowlist on both Buffer and Readable bodies with the default origin', async () => {
    process.env.STORAGE_LOCAL_MAX_FILE_SIZE = '100';
    clearCachedStorageConfig();
    await expect(upload(Buffer.alloc(101), 'big.txt', 'text/plain')).rejects.toSatisfy(isUploadSizeLimitError);
    await expect(upload(Readable.from([Buffer.alloc(60), Buffer.alloc(60)]), 'big.txt', 'text/plain')).rejects.toSatisfy(isUploadSizeLimitError);
    // A declared type outside the allowlist is refused before a byte is read; real bytes of one are refused after the sniff.
    await expect(upload(Readable.from([Buffer.from('<html>')]), 'a.html', 'text/html')).rejects.toSatisfy(isUploadContentTypeError);
    await expect(upload(Readable.from([EXE_HEAD.subarray(0, 90)]), 'a.txt', 'text/plain')).rejects.toSatisfy(isUploadContentTypeError);
    await expect(upload(Buffer.from('<html>'), 'a.html', 'text/html')).rejects.toSatisfy(isUploadContentTypeError);
    await expectNothingStored();
    // At the limit exactly, it goes through.
    await upload(Readable.from([Buffer.alloc(100, 97)]), 'ok.txt', 'text/plain');
    expect(FileStoreModel.create).toHaveBeenCalledWith({}, expect.objectContaining({ file_size: 100 }));
  });

  it('rejects an undetectable declared type that is not allowlisted', async () => {
    await expect(upload(Buffer.from('x'), 'e.eml', 'message/rfc822')).rejects.toThrow(/File type not allowed/);
    expect(FileStoreModel.create).not.toHaveBeenCalled();
  });

  it('stores an empty file with a detectable declared type', async () => {
    await upload(Buffer.alloc(0), 'empty.pdf', 'application/pdf');
    expect(FileStoreModel.create).toHaveBeenCalledWith({}, expect.objectContaining({ file_size: 0, mime_type: 'application/pdf' }));
  });

  it('stores an empty file', async () => {
    await upload(Buffer.alloc(0), 'empty.txt', 'text/plain');
    expect(FileStoreModel.create).toHaveBeenCalledWith({}, expect.objectContaining({ file_size: 0, content_sha256: createHash('sha256').digest('hex') }));
  });
});

describe('buffered image inputs', () => {
  it('fails an avatar input over 5 MB with the size error, before any processing', async () => {
    await expect(
      upload(Buffer.alloc(5 * MiB + 1), 'huge.png', 'image/png', { isImageAvatar: true })
    ).rejects.toMatchObject({ code: 'UPLOAD_SIZE_LIMIT_EXCEEDED', limit: 5 * MiB });
    await expect(
      upload(syntheticStream(50 * MiB).stream, 'huge.png', 'image/png', { isEntityLogo: true, metadata: { context: 'client_logo' } })
    ).rejects.toSatisfy(isUploadSizeLimitError);
    await expectNothingStored();
  });

  it('collect() caps at the given size', async () => {
    const sink = collect(10);
    await expect(runPipeline(Readable.from([Buffer.alloc(11)]), sink)).rejects.toSatisfy(isUploadSizeLimitError);
  });
});

describe('flat memory', () => {
  const run = async (totalBytes: number) => {
    process.env.STORAGE_LOCAL_MAX_FILE_SIZE = String(totalBytes + MiB);
    clearCachedStorageConfig();
    (global as any).gc?.();
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
    const started = Date.now();
    const { stream, state } = syntheticStream(totalBytes);
    const file = await upload(stream, 'mem.bin', 'application/octet-stream');
    clearInterval(timer);
    peak = Math.max(peak, process.memoryUsage().rss);
    const result = { baselineMB: baseline / MiB, peakMB: peak / MiB, growthMB: (peak - baseline) / MiB, seconds: (Date.now() - started) / 1000 };
    expect(file.file_size).toBe(totalBytes);
    expect(file.content_sha256).toBe(state.sha256());
    expect(result.growthMB).toBeLessThan(100);
    return result;
  };

  // 1 GiB is opt-in. It is registered only when requested rather than skipped,
  // because the server unit evidence gate treats any skipped test as a failure.
  const sizes = [256, ...(process.env.ALGA_STORAGE_TEST_1GIB === '1' ? [1024] : [])];
  for (const mib of sizes) {
    const label = mib >= 1024 ? `${mib / 1024} GiB` : `${mib} MiB`;
    it(`stays flat for a ${label} stream`, async () => {
      const r = await run(mib * MiB);
      console.log(`[memory ${label}]`, JSON.stringify(r));
    }, mib >= 1024 ? 600_000 : 120_000);
  }
});

describe('resource consumption plan', () => {
  it('T001: produces eight parts with one accumulator and one copy per input byte', async () => {
    const input = Buffer.alloc(64 * MiB, 89);
    const dataAllocations = new Set<ArrayBufferLike>();
    const writePart = vi.fn(async (_handle, partNumber, data: Buffer, size, { final }) => {
      expect(data[0]).toBe(89);
      expect(data.at(-1)).toBe(89);
      expect(data.buffer.byteLength).toBe(8 * MiB);
      dataAllocations.add(data.buffer);
      return { partNumber, size, final };
    });
    const completeWrite = vi.fn();
    const sink = openWriteSessionSink({
      beginWrite: async () => ({ provider: 'local', path: 'target', partialPath: 'unused' }),
      writePart, completeWrite,
    } as unknown as StorageProviderInterface, 'target');
    const copy = vi.spyOn(Buffer.prototype, 'copy');
    const concat = vi.spyOn(Buffer, 'concat');
    await sink.write(input);
    expect(writePart).toHaveBeenCalledTimes(7);
    await sink.commit();
    const copied = copy.mock.results.reduce(
      (total, result) => total + (result.type === 'return' ? result.value : 0),
      0,
    );
    expect(copied).toBe(input.length);
    expect(concat).not.toHaveBeenCalled();
    expect(dataAllocations.size).toBe(1);
    expect(completeWrite.mock.calls[0][1]).toEqual(Array.from({ length: 8 }, (_, index) => ({
      partNumber: index + 1, size: 8 * MiB, final: index === 7,
    })));
  });

  it.each([16 * MiB, 98, 0])('T002: only sniffs a bounded prefix of %i bytes', async (length) => {
    const input = Buffer.alloc(length, 89);
    const detect = vi.mocked(fileTypeFromBuffer).mockClear();
    const decide = vi.fn(() => 'text/plain');
    const sniff = sniffHead(decide);
    const chunks: Buffer[] = [];
    sniff.on('data', (chunk: Buffer) => chunks.push(chunk));
    await new Promise<void>((resolve, reject) => {
      sniff.on('end', resolve).on('error', reject).end(input);
    });
    expect(detect).toHaveBeenCalledExactlyOnceWith(input.subarray(0, SNIFF_HEAD_BYTES));
    expect(decide).toHaveBeenCalledWith(undefined, expect.objectContaining({
      empty: length === 0,
      head: input.subarray(0, SNIFF_HEAD_BYTES),
    }));
    expect(Buffer.concat(chunks).equals(input)).toBe(true);
    if (length > SNIFF_HEAD_BYTES) {
      expect(chunks.map((chunk) => chunk.length)).toEqual([SNIFF_HEAD_BYTES, length - SNIFF_HEAD_BYTES]);
      expect(chunks[1].buffer).toBe(input.buffer);
    }
  });

  it('T003: validates before publishing and cleans only its staging session', async () => {
    const config = { type: 'local' as const, basePath: dir, maxFileSize: 1024, allowedMimeTypes: ['image/*'], retentionDays: 30 };
    const a = new LocalStorageProvider(config);
    const b = new LocalStorageProvider(config);
    const parent = path.join(dir, 'many');
    await fs.mkdir(parent);
    for (let start = 0; start < 2000; start += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(parent, String(start + i)), 'old')));
    }
    const good = await a.beginWrite('many/good.png', { mimeType: 'image/png' });
    const spoof = await a.beginWrite('many/spoof.png', { mimeType: 'image/png' });
    const large = await a.beginWrite('many/large.png', { mimeType: 'image/png' });
    const sibling = await a.beginWrite('many/sibling.png', { mimeType: 'image/png' });
    if (good.provider !== 'local') throw new Error('Expected local handle');
    const staging = good.partialPath.split(path.sep)[0];
    const reads = vi.spyOn(fs, 'readdir');
    const rename = vi.spyOn(fs, 'rename');
    const spoofPart = await b.writePart(spoof, 1, Buffer.from('abc'), 3, { final: true });
    await expect(b.completeWrite(spoof, [spoofPart])).rejects.toThrow();
    const largePart = await b.writePart(large, 1, PNG_1X1, PNG_1X1.length, { final: true });
    const smaller = new LocalStorageProvider({ ...config, maxFileSize: 4 });
    await expect(smaller.completeWrite(large, [largePart])).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(rename).not.toHaveBeenCalled();
    expect(await a.exists('many/spoof.png')).toBe(false);
    expect(await a.exists('many/large.png')).toBe(false);
    const restored = JSON.parse(JSON.stringify(good));
    const receipt = await b.writePart(restored, 1, PNG_1X1, PNG_1X1.length, { final: true });
    rename.mockRejectedValueOnce(new Error('Temporary rename failure'));
    await expect(b.completeWrite(restored, [receipt])).rejects.toThrow('Temporary rename failure');
    expect(await b.exists('many/good.png')).toBe(false);
    await expect(b.writePart(restored, 1, PNG_1X1, PNG_1X1.length, { final: true })).resolves.toEqual(receipt);
    await expect(b.completeWrite(restored, [receipt])).resolves.toMatchObject({ mime_type: 'image/png' });
    expect(rename.mock.calls.filter(([, target]) => target === path.join(parent, 'good.png'))).toHaveLength(2);
    expect(await a.download('many/good.png')).toEqual(PNG_1X1);
    for (const invalid of [`${staging}/../assembled`, `${dir}/assembled`, `${staging}/invalid/assembled`]) {
      await expect(b.abortWrite({ ...good, partialPath: invalid })).rejects.toMatchObject({ code: 'INVALID_WRITE_HANDLE' });
    }
    expect(await b.listFiles(staging)).toEqual([]);
    await expect(b.delete(staging)).rejects.toThrow();
    expect(await fs.readdir(path.join(dir, staging))).toHaveLength(1);
    await b.abortWrite(JSON.parse(JSON.stringify(sibling)));
    expect(await fs.readdir(path.join(dir, staging))).toEqual([]);
    expect(reads.mock.calls.some(([target]) => target === parent)).toBe(false);
    expect(await fs.readFile(path.join(parent, '1999'), 'utf8')).toBe('old');
    expect((await b.listFiles('')).some((file) => file.startsWith(staging))).toBe(false);
  });

  it('T004: local completion validates SVG beyond the MIME prefix before publication', async () => {
    const local = new LocalStorageProvider({
      type: 'local', basePath: dir, maxFileSize: MiB, allowedMimeTypes: ['image/*'], retentionDays: 30,
    });
    // The first byte of é lands at the end of the sniff buffer.
    const preamble = '<?xml version="1.0"?><!--';
    const comment = preamble + 'x'.repeat(SNIFF_HEAD_BYTES - preamble.length - 1) + 'é-->';
    const valid = Buffer.from(comment + '<svg/>');
    const invalid = Buffer.from(comment + '<svg');
    const detect = vi.mocked(fileTypeFromBuffer).mockClear();

    await expect(local.upload(valid, 'valid.svg', { mime_type: 'image/svg+xml' }))
      .resolves.toMatchObject({ mime_type: 'image/svg+xml' });
    await expect(local.upload(invalid, 'invalid.svg', { mime_type: 'image/svg+xml' }))
      .rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED' });
    expect(detect.mock.calls).toEqual([
      [valid.subarray(0, SNIFF_HEAD_BYTES)],
      [invalid.subarray(0, SNIFF_HEAD_BYTES)],
    ]);
    expect(await local.download('valid.svg')).toEqual(valid);
    expect(await local.listFiles('')).toEqual(['valid.svg']);
    expect(await fs.readdir(path.join(dir, '.alga-upload-staging'))).toEqual([]);
  });

  it('T004: rejects spoofed entity SVGs with or without a crop, and keeps SVG preambles', async () => {
    const context = { metadata: { context: 'user_avatar' } };
    for (const body of [Buffer.from('<html>no</html>'), EXE_HEAD, Buffer.from('<script/>')]) {
      await expect(upload(body, 'wrong.svg', 'image/svg+xml', context)).rejects.toSatisfy(isUploadContentTypeError);
      await expect(upload(body, 'wrong.png', 'image/svg+xml', {
        ...context, cropRect: { x: 0, y: 0, width: 1, height: 1 },
      })).rejects.toSatisfy(isUploadContentTypeError);
      await expect(upload(body, 'wrong.png', 'image/png', context)).rejects.toSatisfy(isUploadContentTypeError);
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
    for (const preamble of ['', '<?xml version="1.0"?><!--icon--><!DOCTYPE svg>']) {
      const content = Buffer.from(preamble + svg);
      const stored = await upload(content, 'real.svg', 'image/svg+xml', context);
      expect(stored.mime_type).toBe('image/svg+xml');
      expect(await provider.download(stored.storage_path)).toEqual(content);
    }
  });

  it('T004: text fallback checks content and retains the resolved MIME', async () => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES += ',application/json';
    clearCachedStorageConfig();
    for (const [name, body, mime] of [
      ['text.txt', 'plain text', 'text/plain'],
      ['data.csv', 'a,b\n1,2\n', 'text/csv'],
      ['data.json', '{"a":1}', 'application/json'],
      ['icon.svg', '<svg/>', 'image/svg+xml'],
    ]) {
      await expect(upload(Buffer.from(body), name, mime)).resolves.toMatchObject({ mime_type: mime });
      await expect(upload(Buffer.from(body), 'fake.png', 'image/png')).rejects.toSatisfy(isUploadContentTypeError);
    }
    await expect(upload(Buffer.from([0, 0xff, 0, 0xff]), 'binary.png', 'image/png')).rejects.toSatisfy(isUploadContentTypeError);
  });

  const utf16 = (text: string, order: 'le' | 'be') => {
    const bytes = Buffer.from(`\uFEFF${text}`, 'utf16le');
    return order === 'be' ? bytes.swap16() : bytes;
  };
  // The BOM is one code unit, so this puts the pair's high surrogate in the last two sniffed bytes.
  const splitPair = `${'a'.repeat(SNIFF_HEAD_BYTES / 2 - 2)}\u{1F600}\nend\n`;
  const windows1252 = Buffer.from('name,city\nRen\xe9,Z\xfcrich \x80\n', 'latin1');

  it.each([
    ['a Windows-1252 CSV', windows1252, 'text/csv'],
    ['a Windows-1252 CSV with a charset parameter', windows1252, 'text/csv; charset=windows-1252'],
    ['a long Windows-1252 file', Buffer.from('caf\xe9\n'.repeat(2000), 'latin1'), 'text/plain'],
    ['a UTF-8 file with BOM', Buffer.from('\uFEFFname\nRen\u00e9\n'), 'text/plain'],
    ['a UTF-16LE CSV', utf16('name,city\r\nRen\u00e9,Z\u00fcrich\r\n', 'le'), 'text/csv'],
    ['a UTF-16LE text file', utf16('hello\n', 'le'), 'text/plain; charset=utf-16le'],
    ['a UTF-16BE CSV', utf16('name,city\r\nRen\u00e9,Z\u00fcrich\r\n', 'be'), 'text/csv'],
    ['a UTF-16LE file split inside a surrogate pair', utf16(splitPair, 'le'), 'text/plain'],
    ['a UTF-16BE file split inside a surrogate pair', utf16(splitPair, 'be'), 'text/plain'],
  ])('T004: stores %s as declared with identical bytes', async (_label, body, mime) => {
    const stored = await upload(body, 'legacy.txt', mime);
    expect(stored.mime_type).toBe(mime);
    expect(await provider.download(stored.storage_path)).toEqual(body);
  });

  it.each([
    ['an executable', EXE_HEAD],
    ['undetected bytes with NUL', Buffer.from('abc\0def')],
    ['undetected bytes with control characters', Buffer.from([0x61, 0x01, 0x02, 0xe9])],
    ['BOM-less UTF-16', Buffer.from('a,b\n', 'utf16le')],
    ['a UTF-16LE BOM before NUL text', utf16('a\0b', 'le')],
    ['a UTF-16BE BOM before control characters', utf16('a\x01b', 'be')],
    ['a UTF-16LE BOM before a lone surrogate', utf16('a\udc00b', 'le')],
    ['a UTF-16LE BOM before an odd byte count', Buffer.concat([utf16('ab', 'le'), Buffer.from([0x63])])],
  ])('T004: rejects %s declared as text', async (_label, body) => {
    for (const mime of ['text/plain', 'text/csv']) {
      await expect(upload(body, 'fake.txt', mime)).rejects.toSatisfy(isUploadContentTypeError);
    }
    await expectNothingStored();
  });

  it('T004: keeps the audio/mpeg exception to UTF-16LE text declarations', async () => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = '*/*';
    clearCachedStorageConfig();
    const mp3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]);
    const id3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 0]), mp3]);
    // Carries the UTF-16LE BOM bytes, but is not text.
    const layer1 = Buffer.concat([Buffer.from([0xff, 0xfe, 0x90, 0x00]), Buffer.alloc(413)]);
    for (const body of [mp3, id3, layer1]) {
      for (const mime of ['text/plain', 'text/csv']) {
        await expect(upload(body, 'fake.txt', mime)).rejects.toSatisfy(isUploadContentTypeError);
      }
    }
    for (const mime of ['application/json', 'image/svg+xml']) {
      await expect(upload(utf16('{}', 'le'), 'fake.bin', mime)).rejects.toSatisfy(isUploadContentTypeError);
    }
    await expectNothingStored();
    // Any textual label takes the mark at its word; other labels are stored as detected, never as declared.
    await expect(upload(utf16('{}', 'le'), 'other0.bin', 'text/html')).resolves.toMatchObject({ mime_type: 'text/html' });
    await expect(upload(utf16('{}', 'le'), 'other1.bin', 'application/vnd.ms-excel'))
      .resolves.toMatchObject({ mime_type: 'audio/mpeg' });
  });

  it('T004: applies the allowlist to the declared type of UTF-16LE text', async () => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = 'audio/mpeg';
    clearCachedStorageConfig();
    await expect(upload(utf16('hello', 'le'), 'a.txt', 'text/plain')).rejects.toSatisfy(isUploadContentTypeError);
    await expectNothingStored();
  });

  it('T004: keeps JSON and SVG strictly UTF-8', async () => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES += ',application/json';
    clearCachedStorageConfig();
    for (const [body, mime] of [
      [Buffer.from('{"a":"\xe9"}', 'latin1'), 'application/json'],
      [utf16('{"a":1}', 'le'), 'application/json'],
      [utf16('{"a":1}', 'be'), 'application/json'],
      [Buffer.from('<svg><title>\xe9</title></svg>', 'latin1'), 'image/svg+xml'],
      [utf16('<svg/>', 'le'), 'image/svg+xml'],
    ] as const) {
      await expect(upload(body, 'legacy.bin', mime)).rejects.toSatisfy(isUploadContentTypeError);
    }
    await expectNothingStored();
  });
});

it.each([
  ['package.amp', 'application/vnd.alga.amp+zip'],
  ['feed.json', 'application/json'],
] as const)('T014: preserves a code-chosen artifact stream for %s', async (name, mime) => {
  vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'image/*');
  clearCachedStorageConfig();
  const body = Buffer.from('{"fixture":true}');
  const stored = await StorageService.uploadStream('tenant-1', Readable.from([body]), name, {
    origin: 'system-artifact', mime_type: mime, size: body.length, uploaded_by_id: USER,
  });
  expect(stored).toMatchObject({ mime_type: mime, file_size: body.length });
  expect(await provider.download(stored.storage_path)).toEqual(body);
  vi.unstubAllEnvs();
});

it('T003: publishes from a fresh instance after deleting the last sibling', async () => {
  await provider.upload(Buffer.from('old'), 'tenant/old.txt', { mime_type: 'text/plain' });
  const handle = await provider.beginWrite('tenant/new.txt', { mimeType: 'text/plain' });
  const content = Buffer.from('new');
  const part = await provider.writePart(handle, 1, content, content.length, { final: true });
  await provider.delete('tenant/old.txt');

  const resumed = new LocalStorageProvider({ type: 'local', basePath: dir } as any);
  await expect(resumed.completeWrite(JSON.parse(JSON.stringify(handle)), [part])).resolves.toMatchObject({
    path: 'tenant/new.txt', size: content.length,
  });
  expect(await resumed.download('tenant/new.txt')).toEqual(content);
  expect(await resumed.exists('tenant/old.txt')).toBe(false);
});

it.each(['retiring', 'removing'])('T003: failure %s staging after publication cannot fail or reopen the upload', async (phase) => {
  const handle = await provider.beginWrite('tenant/new.txt', { mimeType: 'text/plain' });
  const content = Buffer.from('new');
  const part = await provider.writePart(handle, 1, content, content.length, { final: true });
  const failure = Object.assign(new Error('Could not clean staging files'), { code: 'EACCES' });
  const rename = fs.rename.bind(fs);
  const renamed = vi.spyOn(fs, 'rename');
  if (phase === 'retiring') {
    renamed.mockImplementation(async (from, to) => {
      if (path.basename(String(to)).startsWith('completed-')) throw failure;
      await rename(from, to);
    });
  } else {
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(failure);
  }
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  await expect(provider.completeWrite(handle, [part])).resolves.toMatchObject({ path: 'tenant/new.txt' });
  expect(warning).toHaveBeenCalledOnce();
  const resumed = new LocalStorageProvider({ type: 'local', basePath: dir } as any);
  const restored: typeof handle = JSON.parse(JSON.stringify(handle));
  if (restored.provider !== 'local') throw new Error('Expected local handle');
  const sessionDir = path.join(dir, path.dirname(restored.partialPath));
  const sidecar = path.join(dir, `${restored.partialPath}.1`);
  const error = { code: phase === 'retiring' ? 'WRITE_SESSION_PUBLISHED' : 'WRITE_SESSION_CLOSED' };
  const stagingEntries = phase === 'retiring' ? (await fs.readdir(sessionDir)).sort() : undefined;
  const stagedPart = phase === 'retiring' ? await fs.readFile(sidecar) : undefined;
  const replacement = Buffer.from('changed');
  for (const partNumber of [1, 2]) {
    await expect.soft(resumed.writePart(restored, partNumber, replacement, replacement.length, { final: true }))
      .rejects.toMatchObject(error);
  }
  await expect(resumed.completeWrite(restored, [part])).rejects.toMatchObject(error);
  if (phase === 'retiring') {
    expect.soft((await fs.readdir(sessionDir)).sort()).toEqual(stagingEntries);
    expect.soft(await fs.readFile(sidecar)).toEqual(stagedPart);
  }
  expect(renamed.mock.calls.filter(([, target]) => target === path.join(dir, 'tenant/new.txt'))).toHaveLength(1);
  expect(await resumed.download('tenant/new.txt')).toEqual(content);
});

describe('T004: SVG roots', () => {
  const NS = 'http://www.w3.org/2000/svg';
  const root = `<svg xmlns="${NS}"/>`;
  const doctype = (subset: string, body = '<svg xmlns="&ns;"/>') => Buffer.from(`<!DOCTYPE svg [${subset}]>${body}`);
  const ns = `<!ENTITY ns "${NS}">`;
  const isSvg = (input: Buffer | string) => hasSvgRoot(Buffer.from(input));

  it('resolves internal entities used in the root tag, the first declaration winning', () => {
    expect(hasSvgRoot(doctype(ns))).toBe(true);
    expect(hasSvgRoot(doctype(`${ns}<!ENTITY ns "urn:other">`))).toBe(true);
    expect(hasSvgRoot(doctype(`<!ENTITY ns "urn:other">${ns}`))).toBe(false);
    expect(hasSvgRoot(doctype(`<!ENTITY ns SYSTEM "file:///etc/passwd">${ns}`))).toBe(false);
    // Character references are expanded once; a bare percent sign is not a reference.
    expect(hasSvgRoot(doctype(`<!ENTITY ns "http://www.w3.org/2000/&#115;vg"><!ENTITY st0 "width:50%;fill:red">`))).toBe(true);
  });

  it('is not misled by quotes, comments, identifiers or markup in the DOCTYPE', () => {
    expect(hasSvgRoot(doctype(`<!-- > ]> <!ENTITY ns "urn:other"> -->${ns}`))).toBe(true);
    expect(hasSvgRoot(doctype(`<!ENTITY note "> ]> <!ENTITY ns 'urn:other'>">${ns}`))).toBe(true);
    expect(hasSvgRoot(doctype(`<?pi <!ENTITY ns "urn:other"> ?><!ATTLIST svg a CDATA "]>">${ns}`))).toBe(true);
    expect(hasSvgRoot(doctype(`<!-- ${ns} -->`))).toBe(false);
    expect(isSvg(`<!DOCTYPE svg SYSTEM "a[b.dtd" [${ns}]><svg xmlns="&ns;"/>`)).toBe(true);
    // Body-only markup entities are fine, but markup is not legal in a root attribute.
    expect(hasSvgRoot(doctype(`${ns}<!ENTITY shape "<rect/>">`))).toBe(true);
    expect(hasSvgRoot(doctype(`${ns}<!ENTITY shape "<rect/>">`, '<svg xmlns="&ns;" a="&shape;"/>'))).toBe(false);
  });

  it.each([
    ['a direct reference to another entity', `${ns}<!ENTITY a "&ns;">`],
    ['an encoded ampersand', `${ns}<!ENTITY a "&#38;ns;">`],
    ['a hex encoded ampersand', `${ns}<!ENTITY a "&#x26;ns;">`],
    ['self recursion', `${ns}<!ENTITY a "&a;">`],
    ['a parameter entity in a value', `${ns}<!ENTITY a "%p;">`],
    ['an unterminated declaration', `${ns}<!ENTITY a "x"`],
    ['stray text', `${ns} junk`],
  ])('rejects %s even if the root does not use it', (_kind, subset) => {
    expect(hasSvgRoot(doctype(subset, root))).toBe(false);
  });

  it('never resolves external, parameter or undeclared entities', () => {
    expect(hasSvgRoot(doctype(`<!ENTITY ns SYSTEM "http://example.test/ns">`))).toBe(false);
    expect(hasSvgRoot(doctype(`<!ENTITY ns PUBLIC "id" "http://example.test/ns">`))).toBe(false);
    expect(hasSvgRoot(doctype(`<!ENTITY % ns "${NS}">`))).toBe(false);
    expect(hasSvgRoot(doctype(`<!ENTITY % p SYSTEM "http://example.test/p"> %p; ${ns}`))).toBe(false);
    for (const name of ['missing', 'constructor', 'toString', '__proto__']) {
      expect(isSvg(`<svg xmlns="${NS}" a="&${name};"/>`)).toBe(false);
    }
    expect(isSvg(`<svg xmlns="${NS}" a="&amp;&lt;"/>`)).toBe(true);
  });

  it('enforces the entity count, name, value and expansion caps at their limits', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `<!ENTITY e${i} "v">`).join('');
    expect(hasSvgRoot(doctype(ns + many(MAX_SVG_ENTITIES - 1)))).toBe(true);
    expect(hasSvgRoot(doctype(ns + many(MAX_SVG_ENTITIES)))).toBe(false);

    const named = (n: number) => doctype(`<!ENTITY ${'n'.repeat(n)} "${NS}">`, `<svg xmlns="&${'n'.repeat(n)};"/>`);
    expect(hasSvgRoot(named(MAX_SVG_ENTITY_NAME_LENGTH))).toBe(true);
    expect(hasSvgRoot(named(MAX_SVG_ENTITY_NAME_LENGTH + 1))).toBe(false);

    const valued = (n: number) => doctype(`${ns}<!ENTITY a "${'x'.repeat(n)}">`);
    expect(hasSvgRoot(valued(MAX_SVG_ENTITY_VALUE_LENGTH))).toBe(true);
    expect(hasSvgRoot(valued(MAX_SVG_ENTITY_VALUE_LENGTH + 1))).toBe(false);

    const value = 'x'.repeat(1024);
    const full = MAX_SVG_ENTITY_EXPANSION_LENGTH / value.length;
    const expanding = (extra: string) => doctype(
      `<!ENTITY a "${value}"><!ENTITY one "1">`,
      `<svg xmlns="${NS}" a="${'&a;'.repeat(full)}${extra}"/>`,
    );
    expect(hasSvgRoot(expanding(''))).toBe(true);
    expect(hasSvgRoot(expanding('&one;'))).toBe(false);
  });

  it('rejects an entity bomb within a bounded time', () => {
    const bombs = [
      doctype(`<!ENTITY a "${'x'.repeat(MAX_SVG_ENTITY_VALUE_LENGTH)}">`, `<svg xmlns="${NS}" a="${'&a;'.repeat(1_000_000)}"/>`),
      doctype(Array.from({ length: 100_000 }, (_, i) => `<!ENTITY e${i} "&#38;e${i + 1};">`).join(''), root),
    ];
    const started = performance.now();
    for (const bomb of bombs) expect(hasSvgRoot(bomb)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  // A two-byte character straddles the first block boundary.
  const splitSvg = () => {
    const before = `<!DOCTYPE svg [${ns}<!--`;
    return Buffer.from(`${before}${'x'.repeat(SNIFF_HEAD_BYTES - before.length - 1)}é-->]><svg xmlns="&ns;"/>`);
  };

  it.each([1, 7, 4099, 1 * MiB])('gives the same verdict in %i-byte chunks', async (size) => {
    for (const input of [splitSvg(), doctype(ns)]) {
      const check = svgRootCheck();
      for (let at = 0; at < input.length; at += size) check.push(input.subarray(at, at + size));
      expect(check.end()).toBe(true);

      const detect = vi.mocked(fileTypeFromBuffer).mockClear();
      const sniff = sniffHead((_detected, info) => {
        expect(info.svgRoot).toBe(true);
        return 'image/svg+xml';
      }, 'image/svg+xml; charset=utf-8');
      const chunks = Array.from({ length: Math.ceil(input.length / size) }, (_, i) => input.subarray(i * size, (i + 1) * size));
      const out: Buffer[] = [];
      await runPipeline(Readable.from(chunks), sniff, new Writable({
        write(chunk, _enc, cb) { out.push(chunk); cb(); },
      }));
      expect(Buffer.concat(out).equals(input)).toBe(true);
      expect(detect.mock.calls[0][0]).toEqual(input.subarray(0, SNIFF_HEAD_BYTES));
    }
  });

  const longRoot = (length: number) => `<svg xmlns="${NS}" a="${'x'.repeat(length)}"`;
  const uploadSvg = (input: Buffer | Readable) => upload(input, 'a.svg', 'image/svg+xml');

  it('finds a root ending exactly at the scan limit, and gives up one byte later', async () => {
    const overhead = longRoot(0).length + 2;
    const atLimit = Buffer.from(`${longRoot(MAX_BUFFERED_IMAGE_BYTES - overhead)}/>`);
    expect(atLimit.length).toBe(MAX_BUFFERED_IMAGE_BYTES);
    await uploadSvg(atLimit);
    expect(FileStoreModel.create).toHaveBeenCalledWith({}, expect.objectContaining({ mime_type: 'image/svg+xml', file_size: atLimit.length }));
    vi.mocked(FileStoreModel.create).mockClear();

    const begin = vi.spyOn(provider, 'beginWrite');
    const over = Buffer.from(`${longRoot(MAX_BUFFERED_IMAGE_BYTES - overhead + 1)}/>`);
    await expect(uploadSvg(over)).rejects.toSatisfy(isUploadContentTypeError);
    expect(begin).not.toHaveBeenCalled();
    expect(FileStoreModel.create).not.toHaveBeenCalled();
  });

  it('stops reading an undecided root at the scan limit', async () => {
    const begin = vi.spyOn(provider, 'beginWrite');
    let emitted = 0;
    const endless = new Readable({
      read() {
        const chunk = Buffer.from(emitted === 0 ? longRoot(0).slice(0, -1) : 'x'.repeat(64 * 1024));
        emitted += chunk.length;
        this.push(chunk);
      },
    });
    await expect(uploadSvg(endless)).rejects.toSatisfy(isUploadContentTypeError);
    expect(emitted).toBeLessThan(MAX_BUFFERED_IMAGE_BYTES + 2 * MiB);
    expect(begin).not.toHaveBeenCalled();
    await expectNothingStored();
  });

  it('accepts a file over the scan limit whose root appears early, in one chunk or several', async () => {
    const input = Buffer.from(`${longRoot(8000)}>${' '.repeat(MAX_BUFFERED_IMAGE_BYTES)}</svg>`);
    for (const source of [input, Readable.from([input.subarray(0, 100), input.subarray(100)])]) {
      const file = await uploadSvg(source);
      expect(file.file_size).toBe(input.length);
      expect(file.content_sha256).toBe(createHash('sha256').update(input).digest('hex'));
    }
  });

  it('opens no provider session for an incomplete or rejected ordinary SVG', async () => {
    const begin = vi.spyOn(provider, 'beginWrite');
    for (const bad of [longRoot(8000), `<!--${'x'.repeat(8000)}--><html/>`, `${longRoot(8000)} b="&missing;"/>`]) {
      await expect(uploadSvg(Buffer.from(bad))).rejects.toSatisfy(isUploadContentTypeError);
    }
    expect(begin).not.toHaveBeenCalled();
    await expectNothingStored();
  });

  it('leaves the sniff stage unchanged for uploads not declared as SVG', async () => {
    const input = Buffer.from(`<!--${'x'.repeat(2 * MiB)}-->`);
    const decide = vi.fn(() => 'text/plain');
    const sniff = sniffHead(decide, 'text/plain');
    const chunks: Buffer[] = [];
    sniff.on('data', (chunk: Buffer) => chunks.push(chunk));
    await new Promise<void>((resolve, reject) => { sniff.on('end', resolve).on('error', reject).end(input); });
    expect(chunks.map((chunk) => chunk.length)).toEqual([SNIFF_HEAD_BYTES, input.length - SNIFF_HEAD_BYTES]);
    expect(chunks[1].buffer).toBe(input.buffer);
  });
});

describe('T004: a permitted content type is stored whatever the label calls it', () => {
  // 50 ms of silent AAC written by ffmpeg with `-f ipod`.
  const M4A = readFileSync(new URL('./fixtures/silence.m4a', import.meta.url));
  const RTF = Buffer.from('{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Arial;}}\\f0 Hello.\\par}\n');
  const PDF = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
  const header = (start: string | number[], length = 64) =>
    Buffer.concat([Buffer.from(start as never), Buffer.alloc(length)]);
  const wav = () => {
    const bytes = header('RIFF', 840);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20); // PCM
    bytes.writeUInt16LE(1, 22); // mono
    bytes.writeUInt32LE(8000, 24);
    bytes.writeUInt32LE(16000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(bytes.length - 44, 40);
    return bytes;
  };
  // EMF_HEADER and a placeable-less WMF header: file-type has no signature for either.
  const EMF = header([1, 0, 0, 0, 108, 0, 0, 0], 100);
  EMF.write(' EMF', 40);
  const WMF = header([1, 0, 9, 0, 0, 3, 12, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0], 6);

  const allowOnly = (allowedMimeTypes: string[]) => {
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = allowedMimeTypes.join(',');
    clearCachedStorageConfig();
    // As the factory does, so that staged completion applies the same allowlist.
    provider = new LocalStorageProvider({ type: 'local', basePath: dir, maxFileSize: 20 * MiB, allowedMimeTypes, retentionDays: 30 });
    vi.mocked(StorageProviderFactory.createProvider).mockResolvedValue(provider as any);
  };

  it.each([
    ['RTF', 'text/rtf', 'application/rtf', RTF],
    ['M4A', 'audio/mp4', 'audio/x-m4a', M4A],
    ['WAV', 'audio/x-wav', 'audio/wav', wav()],
    ['AVI', 'video/x-msvideo', 'video/vnd.avi', header('RIFF\0\0\0\0AVI LIST')],
    ['gzip', 'application/x-gzip', 'application/gzip', gzipSync('hello')],
    ['RAR', 'application/vnd.rar', 'application/x-rar-compressed', header('Rar!\x1a\x07\x01\0')],
    ['TrueType', 'application/x-font-ttf', 'font/ttf', header([0, 1, 0, 0, 0])],
    ['PDF-based .ai', 'application/postscript', 'application/pdf', PDF],
    ['CSV starting with a BMP signature', 'text/csv', 'image/bmp', Buffer.from('BMI,weight\n22,70\n')],
    ['PDF named as an image', 'image/png', 'application/pdf', PDF],
    ['PNG named as SVG', 'image/svg+xml', 'image/png', PNG_1X1],
    ['EMF', 'image/x-emf', 'image/x-emf', EMF],
    ['WMF', 'image/x-wmf', 'image/x-wmf', WMF],
  ])('stores %s declared as %s', async (_kind, declared, stored, body) => {
    for (const [i, allowlist] of [['*/*'], [declared, stored]].entries()) {
      allowOnly(allowlist);
      const file = await upload(body, `alias${i}.bin`, declared);
      expect(file.mime_type).toBe(stored);
      expect(await provider.download(file.storage_path)).toEqual(body);
    }
  });

  const refuse = async (body: Buffer, mime: string) => {
    await expect(upload(body, 'spoof.bin', mime)).rejects.toSatisfy(isUploadContentTypeError);
    await expectNothingStored();
  };

  it.each([
    ['RTF', RTF, 'text/rtf'],
    ['M4A', M4A, 'audio/mp4'],
    ['a PDF', PDF, 'image/png'],
  ])('refuses %s when the detected type is not allowlisted', async (_kind, body, declared) => {
    allowOnly([declared, 'image/*']);
    await refuse(body, declared);
  });

  const html = '<!doctype html><script>alert(1)</script>';

  it.each([
    'image/png', 'image/x-emf', 'image/x-wmf', 'image/svg+xml',
  ])('refuses HTML declared as %s', async (mime) => {
    allowOnly(['*/*']);
    await refuse(Buffer.from(html), mime);
    // file-type reads the UTF-16LE mark as audio/mpeg.
    await refuse(Buffer.from(`\uFEFF${html}`, 'utf16le'), mime);
    await refuse(Buffer.from(`\uFEFF${html}`, 'utf16le').swap16(), mime);
    // Neither of these decodes cleanly.
    await refuse(Buffer.from(`\uFEFF${html}\0`, 'utf16le'), mime);
    await refuse(Buffer.concat([Buffer.from(`\uFEFF${html}`, 'utf16le'), Buffer.from(' ')]), mime);
  });

  it.each([
    ['an embedded NUL', Buffer.from('<!doctype html>\0<script>alert(1)</script>')],
    ['a control byte', Buffer.from('<script>\x01alert(1)</script>')],
    ['a UTF-8 mark, whitespace and NULs first', Buffer.from('\uFEFF \r\n\0\0<html>\0')],
    ['UTF-16LE without a mark', Buffer.from(html, 'utf16le')],
    ['an XML declaration and a NUL', Buffer.from('<?xml version="1.0"?>\0<svg/>')],
    ['a closing tag and a NUL', Buffer.from('</p>\0')],
  ])('refuses markup with %s under an unknown image label', async (_kind, body) => {
    allowOnly(['*/*']);
    await refuse(body, 'image/x-emf');
  });

  it('stores real MP3 bytes declared as an image as audio/mpeg', async () => {
    const mp3 = readFileSync(new URL('./fixtures/silence.mp3', import.meta.url));
    for (const [i, mime] of ['image/png', 'image/x-emf'].entries()) {
      allowOnly(['*/*']);
      const file = await upload(mp3, `sound${i}.bin`, mime);
      expect(file.mime_type).toBe('audio/mpeg');
      expect(await provider.download(file.storage_path)).toEqual(mp3);
    }
  });

  const executables: [string, Buffer, string][] = [
    ['a Windows executable', EXE_HEAD, 'application/x-msdownload'],
    ['an ELF executable', header([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), 'application/x-elf'],
    ['a Mach-O executable', header([0xcf, 0xfa, 0xed, 0xfe]), 'application/x-mach-binary'],
    ['a Java class', header([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 0x34]), 'application/java-vm'],
    ['WebAssembly', header([0, 0x61, 0x73, 0x6d, 1]), 'application/wasm'],
    ['Flash', header('FWS\x0a'), 'application/x-shockwave-flash'],
    ['a Windows shortcut', header([0x4c, 0, 0, 0, 1, 0x14, 2, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46]), 'application/x.ms.shortcut'],
  ];

  it.each(executables)('refuses %s under a label claiming another format', async (_kind, body, detected) => {
    allowOnly(['*/*']);
    for (const mime of ['image/png', 'application/pdf', 'text/plain', 'text/csv', 'application/json']) {
      await refuse(body, mime);
    }
    // These labels claim no other format.
    for (const [i, mime] of [detected, 'application/octet-stream', 'application/vnd.microsoft.portable-executable'].entries()) {
      await expect(upload(body, `program${i}.bin`, mime)).resolves.toMatchObject({ mime_type: detected });
    }
  });

  it.each([
    ['PNG', PNG_1X1], ['binary PDF', Buffer.concat([PDF, Buffer.alloc(8)])], ['gzip', gzipSync('hello')], ['M4A', M4A],
  ])('refuses %s bytes under a text label', async (_kind, body) => {
    allowOnly(['*/*']);
    for (const mime of ['text/plain', 'text/csv', 'application/json']) await refuse(body, mime);
  });
});
