import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundle, MANIFEST, tarEntry, tarFiller } from './helpers/bundleFixtures';

const storage = vi.hoisted(() => ({
  contentLength: undefined as number | undefined,
  chunks: (() => []) as () => Iterable<Buffer>,
  getObjectStream: vi.fn(),
  putObject: vi.fn(),
  send: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock('@/lib/db/index', () => ({ createTenantKnex: vi.fn(async () => ({ tenant: 't1', knex: {} })) }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('../../lib/storage/s3-client', () => ({
  getS3Client: () => ({ send: storage.send, middlewareStack: { addRelativeTo: vi.fn(), remove: vi.fn() } }),
  getBundleBucket: () => 'bucket',
}));
vi.mock('../../lib/storage/bundles/s3-bundle-store', () => ({
  createS3BundleStore: () => ({
    headObject: async () => ({ exists: true, contentLength: storage.contentLength }),
    getObjectStream: storage.getObjectStream,
    putObject: storage.putObject,
  }),
}));
vi.mock('../../lib/extensions/registry-v2', () => ({
  upsertVersionFromManifest: storage.upsert,
  DUPLICATE_EXTENSION_VERSION_CODE: 'DUPLICATE_EXTENSION_VERSION',
}));
vi.mock('../../lib/extensions/registry-v2-repo-knex', () => ({ ensureRegistryV2KnexRepo: vi.fn(async () => {}) }));

import { extFinalizeUpload } from '../../lib/actions/extBundleActions';
import { POST } from '../../app/api/ext-bundles/finalize/route';

const MiB = 1024 * 1024;
const KEY = 'tenants/t1/_staging/upload-1/bundle.tar.zst';
/**
 * Peak RSS allowed for one finalize in a fresh process. Measured locally on Node
 * 22.24 and 26.15: 97-166 MB with the bounded reader, 907-1871 MB when these
 * fixtures were read into memory.
 */
const RSS_CEILING_MB = 300;
const CHILD_TIMEOUT_MS = 60_000;

let workDir: string;
beforeAll(async () => { workDir = await mkdtemp(path.join(tmpdir(), 'ext-bundle-finalize-')); });
afterAll(async () => { await rm(workDir, { recursive: true, force: true }); });

function stage(bytes: Buffer) {
  storage.contentLength = bytes.length;
  storage.chunks = () => [bytes];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  storage.getObjectStream.mockImplementation(async () => ({
    contentLength: storage.contentLength,
    stream: Readable.from(storage.chunks()),
  }));
  storage.upsert.mockResolvedValue({
    extension: { id: 'ext-1', name: 'fixture-ext', publisher: 'acme' },
    version: { id: 'ver-1', version: '1.0.0' },
  });
});

const finalize = (params: Record<string, unknown> = {}) =>
  extFinalizeUpload({ key: KEY, ...params, responseMode: 'result' });

function expectNothingPublished() {
  expect(storage.upsert).not.toHaveBeenCalled();
  expect(storage.send).not.toHaveBeenCalled();
  expect(storage.putObject).not.toHaveBeenCalled();
}

const limitExceeded = (limit: string) => ({
  success: false,
  error: { code: 'BUNDLE_LIMIT_EXCEEDED', details: { limit } },
});

async function finalizeInChild(bytes: Buffer, params: Record<string, unknown> = {}) {
  const file = path.join(workDir, `${createHash('sha256').update(bytes).digest('hex')}.tar.zst`);
  await writeFile(file, bytes);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', path.join(__dirname, 'helpers/finalizeChild.cjs'), file, JSON.stringify({ key: KEY, ...params })],
    // cwd is ee/server, where `tsx` and its tsconfig resolve from.
    { cwd: path.resolve(__dirname, '../../..'), timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );
  const result = JSON.parse(stdout) as { response: any; calls: string[]; peakRssMb: number };
  process.stdout.write(`finalize child: ${bytes.length} bytes in, peak RSS ${result.peakRssMb} MB\n`);
  return result;
}

describe('finalize refuses bundles that expand past the limits, in bounded memory', () => {
  const bomb = tarFiller('ui/bomb.bin', 600 * MiB);
  const afterManifest = bundle(tarEntry('manifest.json', MANIFEST), bomb);

  it.each([
    ['a high-ratio bomb without manifestJson', bundle(bomb), {}, 'expandedBytes'],
    ['a bomb after a valid manifest', afterManifest, {}, 'expandedBytes'],
    ['a bomb with manifestJson supplied', afterManifest, { manifestJson: MANIFEST }, 'expandedBytes'],
    ['a 200 MiB manifest entry, without buffering it', bundle(tarFiller('manifest.json', 200 * MiB, 0x20)), {}, 'manifestBytes'],
  ])('%s', async (_name, bytes, params, limit) => {
    expect(bytes.length).toBeLessThan(64 * 1024);
    const { response, calls, peakRssMb } = await finalizeInChild(bytes, params);
    expect(response).toMatchObject(limitExceeded(limit));
    expect(calls).toEqual([]);
    expect(peakRssMb).toBeLessThan(RSS_CEILING_MB);
  }, CHILD_TIMEOUT_MS + 10_000);
});

describe('finalize limits', () => {
  it('refuses a manifest entry over 1 MiB', async () => {
    stage(bundle(tarEntry('manifest.json', MANIFEST.padEnd(MiB + 1))));
    expect(await finalize()).toMatchObject(limitExceeded('manifestBytes'));
    expectNothingPublished();
  });

  it('refuses a supplied manifestJson over 1 MiB', async () => {
    stage(bundle(tarEntry('manifest.json', MANIFEST)));
    expect(await finalize({ manifestJson: MANIFEST.padEnd(MiB + 1) })).toMatchObject(limitExceeded('manifestBytes'));
    expectNothingPublished();
  });

  it('refuses 10,001 tar entries', async () => {
    const files = Array.from({ length: 10_000 }, (_, i) => tarEntry(`ui/${i}`));
    stage(bundle(tarEntry('manifest.json', MANIFEST), files));
    expect(await finalize()).toMatchObject(limitExceeded('entries'));
    expectNothingPublished();
  });

  it('answers 413 for a stored object over the compressed cap, without reading it', async () => {
    storage.contentLength = 200 * MiB + 1;
    expect(await finalize()).toMatchObject(limitExceeded('compressedBytes'));
    expect(storage.getObjectStream).not.toHaveBeenCalled();
    expectNothingPublished();
  });

  it('answers 413 when the stream runs past the compressed cap although HEAD gave no length', async () => {
    const chunk = Buffer.alloc(MiB);
    storage.contentLength = undefined;
    storage.chunks = function* () { for (let i = 0; i <= 200; i++) yield chunk; };
    expect(await finalize()).toMatchObject(limitExceeded('compressedBytes'));
    expectNothingPublished();
  });
});

describe('finalize archive errors', () => {
  it.each([
    ['not zstd', Buffer.from('definitely not a zstd frame')],
    ['an unsafe entry path', bundle(tarEntry('manifest.json', MANIFEST), tarEntry('../escape', 'x'))],
  ])('answers 400 INVALID_BUNDLE_ARCHIVE for %s, even with manifestJson', async (_name, bytes) => {
    stage(bytes);
    expect(await finalize({ manifestJson: MANIFEST })).toMatchObject({ success: false, error: { code: 'INVALID_BUNDLE_ARCHIVE' } });
    expectNothingPublished();
  });

  it('keeps MANIFEST_NOT_FOUND for a bundle without a manifest', async () => {
    stage(bundle(tarEntry('ui/index.html', '<p>')));
    expect(await finalize()).toMatchObject({ success: false, error: { code: 'MANIFEST_NOT_FOUND' } });
    expectNothingPublished();
  });

  it('keeps MANIFEST_EXTRACTION_FAILED when storage fails during inspection', async () => {
    const bytes = bundle(tarEntry('manifest.json', MANIFEST));
    stage(bytes);
    let reads = 0;
    storage.chunks = function* () {
      yield bytes.subarray(0, 100);
      if (++reads > 1) throw new Error('connection reset');
      yield bytes.subarray(100);
    };
    expect(await finalize()).toMatchObject({ success: false, error: { code: 'MANIFEST_EXTRACTION_FAILED' } });
    expectNothingPublished();
  });
});

describe('REST finalize route', () => {
  const post = (body: unknown) => POST(new Request('http://test/api/ext-bundles/finalize', {
    method: 'POST',
    headers: { 'x-alga-admin': 'true', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  it('passes the status, code and details of a limit through', async () => {
    stage(bundle(tarEntry('manifest.json', MANIFEST.padEnd(MiB + 1))));
    const response = await post({ key: 'sha256/_staging/upload-1/bundle.tar.zst' });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      code: 'BUNDLE_LIMIT_EXCEEDED',
      details: { limit: 'manifestBytes', max: MiB },
    });
  });
});

describe('finalize publishes a valid bundle', () => {
  it.each([
    ['extracting the manifest', {}],
    ['with manifestJson supplied', { manifestJson: MANIFEST }],
  ])('%s', async (_name, params) => {
    const bytes = bundle(tarEntry('manifest.json', MANIFEST), tarEntry('dist/main.wasm', Buffer.alloc(5000, 1)));
    stage(bytes);
    const contentHash = createHash('sha256').update(bytes).digest('hex');
    const canonicalKey = `tenants/t1/extensions/ext-1/sha256/${contentHash}/bundle.tar.zst`;

    expect(await finalize({ declaredHash: contentHash, ...params })).toMatchObject({
      success: true,
      data: { contentHash, canonicalKey },
    });
    expect(storage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      contentHash,
      manifest: expect.objectContaining({ name: 'fixture-ext', version: '1.0.0' }),
    }));
    expect(storage.send.mock.calls[0][0].input).toMatchObject({ Key: canonicalKey });
    expect(storage.putObject.mock.calls[0][1].toString()).toBe(MANIFEST);
  });
});
