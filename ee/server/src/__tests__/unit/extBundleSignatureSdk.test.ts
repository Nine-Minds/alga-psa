/**
 * The SDK signer and publisher against the server verifier, so the two message
 * builders cannot drift.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { publishExtension } from '../../../../../sdk/alga-client-sdk/src/lib/publish';
import { sign } from '../../../../../sdk/alga-client-sdk/src/lib/sign';
import { POST as finalizeRoute } from '../../app/api/ext-bundles/finalize/route';
import { POST as uploadRoute } from '../../app/api/ext-bundles/upload-proxy/route';
import { setRegistryV2Repository } from '../../lib/extensions/registry-v2';
import { parseTrustBundle, verifyBundleSignature } from '../../lib/extensions/bundles/verify';
import { makeBundle, makeKey, manifestText, sha256Hex, trustEntry } from '../helpers/extensionBundleFixtures';

const state = vi.hoisted(() => ({ s3: null as any }));

vi.mock('../../lib/storage/s3-client', async () => {
  const { createMemoryS3 } = await import('../helpers/extensionBundleFixtures');
  state.s3 = createMemoryS3();
  const put = state.s3.module.putObject;
  // The upload proxy streams the request body into storage.
  state.s3.module.putObject = async (key: string, body: any) => {
    if (Buffer.isBuffer(body)) return put(key, body);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return put(key, Buffer.concat(chunks));
  };
  return state.s3.module;
});
vi.mock('@alga-psa/auth', () => {
  const user = { user_id: 'user-1', user_type: 'internal' };
  return {
    withAuth: (action: any) => async (...args: any[]) => action(user, { tenant: 't1' }, ...args),
    hasPermission: vi.fn(async () => true),
  };
});
// API-key authentication is covered by ext-bundles-routes-auth; here the routes get a signed-in publisher.
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  withApiKeyAuth: async (handler: any) => async (req: any) =>
    handler(Object.assign(req, { context: { tenant: 't1', userId: 'user-1' } })),
}));
vi.mock('@/lib/api/middleware/apiMiddleware', () => ({
  withPermission: () => (handler: any) => handler,
  handleApiError: (error: unknown) => {
    throw error;
  },
}));
vi.mock('@/lib/db/index', () => ({ createTenantKnex: vi.fn(async () => ({ tenant: 't1', knex: {} })) }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('../../lib/extensions/registry-v2-repo-knex', () => ({ ensureRegistryV2KnexRepo: vi.fn(async () => undefined) }));

async function project() {
  const dir = mkdtempSync(join(tmpdir(), 'alga-sign-'));
  const key = makeKey();
  const bytes = await makeBundle(manifestText());
  const bundlePath = join(dir, 'bundle.tar.zst');
  const keyPath = join(dir, 'publisher.key.pem');
  writeFileSync(bundlePath, bytes);
  writeFileSync(keyPath, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return { dir, key, bytes, bundlePath, keyPath };
}

describe('alga sign', () => {
  it('writes a signature the server verifier accepts', async () => {
    const { key, bytes, bundlePath, keyPath } = await project();

    const { signaturePath, keyId } = await sign({ bundlePath, keyPath });

    expect(signaturePath).toBe(`${bundlePath}.SIGNATURE`);
    expect(keyId).toBe(key.keyId);
    const { readFileSync } = await import('node:fs');
    const signer = verifyBundleSignature(
      parseTrustBundle(trustEntry('acme', key)),
      sha256Hex(bytes),
      readFileSync(signaturePath, 'utf8'),
    );
    expect(signer).toEqual({ keyId: key.keyId, publishers: ['acme'] });
  });

  it.each(['cosign', 'x509', 'pgp'])('refuses the %s placeholder algorithm and writes nothing', async (algorithm) => {
    const { bundlePath, keyPath } = await project();

    await expect(sign({ bundlePath, keyPath, algorithm: algorithm as any })).rejects.toThrow(/only ed25519/);
    expect(existsSync(`${bundlePath}.SIGNATURE`)).toBe(false);
  });

  it('refuses a key that is not Ed25519', async () => {
    const { bundlePath, keyPath } = await project();
    const { generateKeyPairSync } = await import('node:crypto');
    writeFileSync(keyPath, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));

    await expect(sign({ bundlePath, keyPath })).rejects.toThrow(/not an Ed25519 key/);
  });
});

describe('alga publish --signature', () => {
  const quiet = { info: () => undefined, warn: () => undefined };
  const respond = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it('sends the signature in the finalize body', async () => {
    const { bundlePath, keyPath } = await project();
    const { signaturePath } = await sign({ bundlePath, keyPath });
    const fetchImpl = vi.fn(async (url: any) =>
      String(url).includes('upload-proxy')
        ? respond({ upload: { key: 'staging-key' } })
        : respond({ extension: { id: 'r1' }, version: { id: 'v1', version: '1.0.0' }, contentHash: 'h' }),
    );

    const result = await publishExtension({
      projectPath: bundlePath, signaturePath, apiKey: 'k', tenantId: 't', install: false,
      fetchImpl: fetchImpl as any, logger: quiet,
    });

    expect(result).toMatchObject({ success: true });
    const { readFileSync } = await import('node:fs');
    const body = JSON.parse((fetchImpl.mock.calls[1] as any)[1].body);
    expect(body.signature).toEqual({ text: readFileSync(signaturePath, 'utf8') });
    expect(body.key).toBe('staging-key');
  });

  it('publishes a signed bundle through the real upload and finalize routes under a policy', async () => {
    const { dir, key, bundlePath, keyPath } = await project();
    const { signaturePath } = await sign({ bundlePath, keyPath });
    writeFileSync(join(dir, 'trust.pem'), trustEntry('acme', key));
    vi.stubEnv('SIGNING_TRUST_BUNDLE', join(dir, 'trust.pem'));
    const stored: string[] = [];
    setRegistryV2Repository({
      extensions: {
        findOwned: async () => null,
        listOwnedByName: async () => [],
        listUnownedInstalledBy: async () => [],
        listInstallingTenants: async () => [],
        claimUnowned: async () => null,
        create: async (input: any) => ({ id: 'r1', ...input }),
      },
      versions: {
        create: async (input: any) => {
          stored.push(input.signature.text);
          return { id: 'v1', ...input };
        },
        findByExtensionAndVersion: async () => null,
        listVersionStringsForExtension: async () => [],
      },
    } as any);
    const fetchImpl = async (url: any, init: any) =>
      (String(url).includes('upload-proxy') ? uploadRoute : finalizeRoute)(
        new Request(url, { ...init, duplex: 'half' } as RequestInit) as any,
      );

    const result = await publishExtension({
      projectPath: bundlePath, signaturePath, apiKey: 'k', tenantId: 't1', install: false,
      fetchImpl: fetchImpl as any, logger: quiet,
    });
    vi.unstubAllEnvs();

    expect(result).toMatchObject({ success: true, registryId: 'r1' });
    const { readFileSync } = await import('node:fs');
    expect(stored).toEqual([readFileSync(signaturePath, 'utf8')]);
    expect(state.s3.copies).toHaveLength(1);
  });

  it('refuses to repack a project for an existing signature', async () => {
    const { dir } = await project();
    const fetchImpl = vi.fn();

    const result = await publishExtension({
      projectPath: dir, signaturePath: join(dir, 'x.SIGNATURE'), apiKey: 'k', tenantId: 't',
      fetchImpl: fetchImpl as any, logger: quiet,
    });

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('pack, then sign') });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
