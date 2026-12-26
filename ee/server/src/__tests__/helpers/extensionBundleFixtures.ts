/**
 * Fixtures for extension bundle signature tests: runtime-generated Ed25519 keys,
 * real .tar.zst bundles, trust files, and an in-memory stand-in for the S3 client
 * module (so the real bundle store adapter runs on top of it).
 *
 * The signature message is spelled out here on purpose rather than imported from
 * the verifier, so a drifting verifier fails these tests.
 */
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar-stream';

export const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export interface TestKey {
  privateKey: KeyObject;
  publicPem: string;
  keyId: string;
}

export function makeKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    keyId: sha256Hex(publicKey.export({ type: 'spki', format: 'der' }) as Buffer),
  };
}

export function signHash(key: TestKey, hashHex: string): string {
  const message = Buffer.from(`alga-extension-bundle:v1\nsha256:${hashHex}\n`, 'utf8');
  return JSON.stringify({
    v: 1,
    alg: 'ed25519',
    keyId: key.keyId,
    sig: cryptoSign(null, message, key.privateKey).toString('base64'),
  });
}

export const signBundleBytes = (key: TestKey, bytes: Buffer) => signHash(key, sha256Hex(bytes));

export const trustEntry = (publisher: string, key: TestKey) => `Publisher: ${publisher}\n${key.publicPem}`;

export function writeTrustFile(contents: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'alga-trust-')), 'trust.pem');
  writeFileSync(file, contents);
  return file;
}

export function manifestText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      name: 'signed-ext',
      publisher: 'acme',
      version: '1.0.0',
      runtime: 'wasm-js@1',
      api: { endpoints: [{ method: 'GET', path: '/things', handler: 'dist/things' }] },
      ui: { type: 'iframe', entry: 'ui/index.html' },
      capabilities: ['cap:context.read'],
      ...overrides,
    },
    null,
    2,
  );
}

/**
 * A standard zstd frame made of raw (stored) blocks. `zlib.zstdCompressSync` is missing on
 * Node 20, which some CI jobs still run, and the repo's zstd library only decompresses.
 */
function zstdFrame(data: Buffer): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(0xfd2fb528, 0);
  header.writeUInt8(0xa0, 4); // single segment, 4-byte content size
  header.writeUInt32LE(data.length, 5);
  const parts: Buffer[] = [header];
  const maxBlock = 128 * 1024;
  for (let offset = 0; offset < data.length; offset += maxBlock) {
    const block = data.subarray(offset, offset + maxBlock);
    const last = offset + maxBlock >= data.length ? 1 : 0;
    const blockHeader = Buffer.alloc(3);
    blockHeader.writeUIntLE((block.length << 3) | last, 0, 3);
    parts.push(blockHeader, block);
  }
  return Buffer.concat(parts);
}

export async function makeBundle(manifest: string, extra: Record<string, string> = {}): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    pack.on('data', (chunk: Buffer) => chunks.push(chunk));
    pack.on('end', () => resolve());
    pack.on('error', reject);
  });
  for (const [name, body] of Object.entries({ 'manifest.json': manifest, ...extra })) {
    pack.entry({ name }, body);
  }
  pack.finalize();
  await done;
  return zstdFrame(Buffer.concat(chunks));
}

type Stored = { body: Buffer; eTag: string };

export function createMemoryS3() {
  const objects = new Map<string, Stored>();
  const copies: string[] = [];
  const hooks: {
    afterGet?: (key: string) => void;
    beforeHead?: (key: string) => void;
    beforeCopy?: (sourceKey: string) => void;
  } = {};

  const set = (key: string, body: Buffer) => {
    const eTag = createHash('md5').update(body).digest('hex');
    objects.set(key, { body, eTag });
    return eTag;
  };
  const must = (key: string) => {
    const found = objects.get(key);
    if (!found) throw Object.assign(new Error(`NoSuchKey ${key}`), { httpStatusCode: 404 });
    return found;
  };

  const module = {
    getBundleBucket: () => 'test-bucket',
    getS3Client: () => ({
      middlewareStack: { addRelativeTo: () => undefined, remove: () => undefined },
      send: async (command: any) => {
        const { CopySource, Key, CopySourceIfMatch } = command.input;
        if (!CopySource) return {};
        const sourceKey = String(CopySource).replace(/^test-bucket\//, '');
        hooks.beforeCopy?.(sourceKey);
        const source = must(sourceKey);
        if (CopySourceIfMatch && String(CopySourceIfMatch).replace(/"/g, '') !== source.eTag) {
          throw Object.assign(new Error('PreconditionFailed'), { $metadata: { httpStatusCode: 412 } });
        }
        set(Key, source.body);
        copies.push(Key);
        return {};
      },
    }),
    headObject: async (key: string) => {
      hooks.beforeHead?.(key);
      const found = objects.get(key);
      return found ? { exists: true, eTag: found.eTag, contentLength: found.body.length } : { exists: false };
    },
    getObjectStream: async (key: string) => {
      const found = must(key);
      const result = { stream: Readable.from([found.body]), eTag: found.eTag, contentLength: found.body.length };
      hooks.afterGet?.(key);
      return result;
    },
    putObject: async (key: string, body: Buffer) => ({ eTag: set(key, Buffer.from(body)) }),
  };

  return {
    module,
    objects,
    copies,
    hooks,
    set,
    reset() {
      objects.clear();
      copies.length = 0;
      delete hooks.afterGet;
      delete hooks.beforeHead;
      delete hooks.beforeCopy;
    },
  };
}
