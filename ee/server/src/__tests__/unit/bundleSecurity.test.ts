import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { Header } from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifySignature } from '../../lib/extensions/bundles/verify';

const compress = (zlib as typeof zlib & { zstdCompressSync: (data: Buffer) => Buffer }).zstdCompressSync;
const entry = (path: string, body: Buffer = Buffer.alloc(0)) => {
  const header = Buffer.alloc(512);
  new Header({ path, size: body.length, type: 'File', mode: 0o644 }).encode(header);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
};
const archive = (...entries: Buffer[]) => compress(Buffer.concat([...entries, Buffer.alloc(1024)]));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function extract(data: Buffer) {
  const { extractBundleManifest } = await import('../../lib/extensions/bundles/extractManifest');
  return extractBundleManifest(Readable.from([data]), data.length);
}

describe('bounded extension manifest extraction', () => {
  it.each(['manifest.json', 'nested/manifest.json'])('extracts %s before decoding the trailing payload', async (path) => {
    vi.stubEnv('EXT_BUNDLES_MAX_EXPANDED_BYTES', '65536');
    const data = archive(entry(path, Buffer.from('{}')), entry('large', Buffer.alloc(1024 * 1024)));
    await expect(extract(data)).resolves.toBe('{}');
  });

  it.each(['../manifest.json', '/manifest.json', 'a/../../manifest.json'])('rejects unsafe tar entry %s', async (path) => {
    await expect(extract(archive(entry(path, Buffer.from('{}'))))).rejects.toThrow('Unsafe tar path');
  });

  it('stops compressed reads at the configured cap', async () => {
    vi.stubEnv('EXT_BUNDLES_MAX_COMPRESSED_BYTES', '100');
    const reader = vi.fn();
    const stream = Readable.from((async function* () { reader(); yield Buffer.alloc(256); })());
    const { extractBundleManifest } = await import('../../lib/extensions/bundles/extractManifest');
    await expect(extractBundleManifest(stream, 256)).rejects.toThrow('Compressed bundle limit exceeded');
    expect(reader).not.toHaveBeenCalled();
  });

  it.each([
    ['EXT_BUNDLES_MAX_EXPANDED_BYTES', '65536', entry('large', Buffer.alloc(100_000)), 'Invalid tar entry size'],
    ['EXT_BUNDLES_MAX_EXPANSION_RATIO', '2', entry('large', Buffer.alloc(100_000)), 'Expanded bundle limit exceeded'],
    ['EXT_BUNDLES_MAX_TAR_ENTRIES', '1', entry('first'), 'Too many tar entries'],
    ['EXT_BUNDLES_MAX_MANIFEST_BYTES', '1', Buffer.alloc(0), 'Invalid manifest entry'],
  ] as const)('applies %s', async (setting, value, first, reason) => {
    vi.stubEnv(setting, value);
    await expect(extract(archive(first, entry('manifest.json', Buffer.from('{}'))))).rejects.toThrow(reason);
  });

  it.each(['0', '-1', 'not-a-number', '1e9'])('fails closed for an invalid compressed limit %s', async (value) => {
    vi.stubEnv('EXT_BUNDLES_MAX_COMPRESSED_BYTES', value);
    await expect(import('../../lib/extensions/bundles/limits')).rejects.toThrow('must be a positive integer');
  });
});

describe('detached Ed25519 bundle signature', () => {
  it('verifies only the signed digest with a configured trust anchor', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const trustBundle = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const digestHex = createHash('sha256').update('fixture data').digest('hex');
    const signatureText = sign(null, Buffer.from(digestHex, 'hex'), privateKey).toString('base64');
    const input = { digestHex, signatureText, trustBundle, algorithm: 'ed25519' };
    await expect(verifySignature(input)).resolves.toMatchObject({ required: true, verified: true });
    await expect(verifySignature({ ...input, signatureText: undefined })).resolves.toMatchObject({ required: true, verified: false });
    await expect(verifySignature({ ...input, signatureText: 'garbage' })).resolves.toMatchObject({ required: true, verified: false });
    await expect(verifySignature({ ...input, digestHex: '0'.repeat(64) })).resolves.toMatchObject({ verified: false });
    await expect(verifySignature({ ...input, algorithm: 'pgp' })).resolves.toMatchObject({ reason: 'unsupported signature algorithm' });
    await expect(verifySignature({ digestHex })).resolves.toMatchObject({ required: false, verified: false });
  });
});
