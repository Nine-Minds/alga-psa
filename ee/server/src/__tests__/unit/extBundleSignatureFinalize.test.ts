/**
 * Publish-time signature policy, driven through the real extFinalizeUpload with
 * real .tar.zst bundles and generated Ed25519 keys.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createMemoryS3,
  makeBundle,
  makeKey,
  manifestText,
  signBundleBytes,
  trustEntry,
  writeTrustFile,
} from '../helpers/extensionBundleFixtures';

const state = vi.hoisted(() => ({ s3: null as any }));

vi.mock('../../lib/storage/s3-client', async () => {
  const { createMemoryS3 } = await import('../helpers/extensionBundleFixtures');
  state.s3 = createMemoryS3();
  return state.s3.module;
});
vi.mock('@alga-psa/auth', () => {
  const user = { user_id: 'user-1', user_type: 'internal' };
  return {
    withAuth: (action: any) => async (...args: any[]) => action(user, { tenant: 't1' }, ...args),
    hasPermission: vi.fn(async () => true),
  };
});
vi.mock('@/lib/db/index', () => ({ createTenantKnex: vi.fn(async () => ({ tenant: 't1', knex: {} })) }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('../../lib/extensions/registry-v2-repo-knex', () => ({ ensureRegistryV2KnexRepo: vi.fn(async () => undefined) }));

import { extFinalizeUpload, type FinalizeParams } from '../../lib/actions/extBundleActions';
import { setRegistryV2Repository } from '../../lib/extensions/registry-v2';

const s3 = () => state.s3 as ReturnType<typeof createMemoryS3>;
const STAGING = 'tenants/t1/_staging/00000000-0000-4000-8000-000000000001/bundle.tar.zst';

let writes: Array<{ kind: string; input: any }>;

function recordingRepo() {
  const extension = { id: 'ext-1', name: 'signed-ext', publisher: 'acme', createdAt: new Date() };
  setRegistryV2Repository({
    extensions: {
      findOwned: async () => null,
      listOwnedByName: async () => [],
      listUnownedInstalledBy: async () => [],
      listInstallingTenants: async () => [],
      claimUnowned: async () => null,
      create: async (input) => {
        writes.push({ kind: 'extension', input });
        return extension;
      },
    },
    versions: {
      create: async (input) => {
        writes.push({ kind: 'version', input });
        return { ...input, id: 'ver-1', createdAt: new Date() };
      },
      findByExtensionAndVersion: async () => null,
      listVersionStringsForExtension: async () => [],
    },
  } as any);
}

const trusted = makeKey();
const untrusted = makeKey();
const otherPublisher = makeKey();
const trustContents = () => trustEntry('acme', trusted) + trustEntry('globex', otherPublisher);

async function stage(manifest = manifestText()) {
  const bytes = await makeBundle(manifest);
  s3().set(STAGING, bytes);
  return bytes;
}

const finalize = (params: Partial<FinalizeParams> = {}) =>
  extFinalizeUpload({ key: STAGING, ...params, responseMode: 'result' });

async function expectRefused(params: Partial<FinalizeParams>, code: string) {
  const result = await finalize(params);
  expect(result).toMatchObject({ success: false, error: { code } });
  expect(writes).toEqual([]);
  expect(s3().copies).toEqual([]);
  expect([...s3().objects.keys()]).toEqual([STAGING]);
}

beforeEach(() => {
  writes = [];
  s3().reset();
  recordingRepo();
  vi.stubEnv('SIGNING_TRUST_BUNDLE', writeTrustFile(trustContents()));
});
afterEach(() => vi.unstubAllEnvs());

describe('extFinalizeUpload with a signature policy', () => {
  it('1: refuses a garbage signature', async () => {
    await stage();
    await expectRefused({ signature: { text: 'not a signature' } }, 'SIGNATURE_INVALID');
  });

  it('2: refuses a valid signature from an untrusted key', async () => {
    const bytes = await stage();
    await expectRefused({ signature: { text: signBundleBytes(untrusted, bytes) } }, 'SIGNER_NOT_TRUSTED');
  });

  it('3: refuses a valid signature made for a different bundle', async () => {
    await stage();
    const other = await makeBundle(manifestText({ version: '9.0.0' }));
    await expectRefused({ signature: { text: signBundleBytes(trusted, other) } }, 'SIGNATURE_INVALID');
  });

  it('4: refuses a bundle with no signature', async () => {
    await stage();
    await expectRefused({}, 'SIGNATURE_REQUIRED');
  });

  it('5: refuses a trusted key that belongs to another publisher', async () => {
    const bytes = await stage();
    await expectRefused({ signature: { text: signBundleBytes(otherPublisher, bytes) } }, 'PUBLISHER_NOT_AUTHORIZED');
  });

  it('6a: refuses everything when the trust file is missing', async () => {
    const bytes = await stage();
    vi.stubEnv('SIGNING_TRUST_BUNDLE', '/nonexistent/alga-trust.pem');
    await expectRefused({ signature: { text: signBundleBytes(trusted, bytes) } }, 'SIGNATURE_POLICY_MISCONFIGURED');
  });

  it('6b: refuses everything when the trust file contains a certificate', async () => {
    const bytes = await stage();
    const keyFile = writeTrustFile(trusted.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const certificate = execFileSync('openssl', ['req', '-new', '-x509', '-key', keyFile, '-subj', '/CN=acme', '-days', '1']).toString();
    writeFileSync(keyFile, `Publisher: acme\n${certificate}`);
    vi.stubEnv('SIGNING_TRUST_BUNDLE', keyFile);
    await expectRefused({ signature: { text: signBundleBytes(trusted, bytes) } }, 'SIGNATURE_POLICY_MISCONFIGURED');
  });

  it('7a: refuses a manifestJson that differs from the bundled manifest', async () => {
    const bytes = await stage();
    await expectRefused(
      { manifestJson: manifestText({ capabilities: ['cap:context.read', 'cap:invoice.manual.create'] }), signature: { text: signBundleBytes(trusted, bytes) } },
      'MANIFEST_MISMATCH',
    );
  });

  it('7b: refuses a differing manifestJson when no policy is set', async () => {
    vi.stubEnv('SIGNING_TRUST_BUNDLE', '');
    await stage();
    await expectRefused({ manifestJson: manifestText({ publisher: 'globex' }) }, 'MANIFEST_MISMATCH');
  });

  it.each([
    ['without manifestJson', false],
    ['with an identical manifestJson', true],
  ])('8: publishes a validly signed bundle %s and stores the signature', async (_label, sendManifest) => {
    const bytes = await stage();
    const text = signBundleBytes(trusted, bytes);
    const result = await finalize({ signature: { text }, ...(sendManifest ? { manifestJson: manifestText() } : {}) });

    expect(result).toMatchObject({ success: true });
    expect(s3().copies).toHaveLength(1);
    const version = writes.find((w) => w.kind === 'version')!.input;
    expect(version.signature).toMatchObject({ required: true, verified: true, text });
  });

  it('lets an operator key (Publisher: *) publish for any publisher', async () => {
    const bytes = await stage();
    vi.stubEnv('SIGNING_TRUST_BUNDLE', writeTrustFile(trustEntry('*', otherPublisher)));
    await expect(finalize({ signature: { text: signBundleBytes(otherPublisher, bytes) } })).resolves.toMatchObject({ success: true });
  });

  it('accepts the trust bundle as inline PEM', async () => {
    const bytes = await stage();
    vi.stubEnv('SIGNING_TRUST_BUNDLE', trustContents());
    await expect(finalize({ signature: { text: signBundleBytes(trusted, bytes) } })).resolves.toMatchObject({ success: true });
  });

  it('refuses a manifest without a publisher, even for an operator key', async () => {
    const bytes = await stage(manifestText({ publisher: undefined }));
    vi.stubEnv('SIGNING_TRUST_BUNDLE', writeTrustFile(trustEntry('*', trusted)));
    await expectRefused({ signature: { text: signBundleBytes(trusted, bytes) } }, 'PUBLISHER_NOT_AUTHORIZED');
  });

  it('refuses a wildcard version', async () => {
    const bytes = await stage(manifestText({ version: '1.0.*' }));
    await expectRefused({ signature: { text: signBundleBytes(trusted, bytes) } }, 'WILDCARD_VERSION_NOT_ALLOWED');
  });

  it('never takes the verifier from the caller-supplied algorithm', async () => {
    await stage();
    await expectRefused({ signature: { text: '-----BEGIN PGP SIGNATURE-----\nabc', algorithm: 'pgp' } }, 'SIGNATURE_INVALID');
  });
});

describe('extFinalizeUpload with no signature policy', () => {
  beforeEach(() => vi.stubEnv('SIGNING_TRUST_BUNDLE', ''));

  it('9: publishes an unsigned bundle as before', async () => {
    await stage();
    await expect(finalize()).resolves.toMatchObject({ success: true });
    expect(s3().copies).toHaveLength(1);
    expect(writes.find((w) => w.kind === 'version')!.input.signature).toMatchObject({ required: false, verified: false });
  });

  it('stores a supplied signature but reports it unverified', async () => {
    await stage();
    await expect(finalize({ signature: { text: 'anything' } })).resolves.toMatchObject({ success: true });
    expect(writes.find((w) => w.kind === 'version')!.input.signature).toMatchObject({ required: false, verified: false, text: 'anything' });
  });

  it('still publishes a wildcard version', async () => {
    await stage(manifestText({ version: '1.0.*' }));
    await expect(finalize()).resolves.toMatchObject({ success: true });
  });
});

describe('10: the staged object changes while it is being finalized', () => {
  async function prepare() {
    const bytes = await stage();
    const replacement = await makeBundle(manifestText({ capabilities: ['cap:invoice.manual.create'] }));
    return { text: signBundleBytes(trusted, bytes), swap: () => void s3().set(STAGING, replacement) };
  }
  const once = (fn: () => void) => {
    let done = false;
    return () => {
      if (!done) { done = true; fn(); }
    };
  };

  it('between hashing and manifest extraction: nothing is written or copied', async () => {
    const { text, swap } = await prepare();
    s3().hooks.afterGet = once(swap);
    await expectRefused({ signature: { text } }, 'STAGING_OBJECT_CHANGED');
  });

  it('swapped for extraction and swapped back: the extraction read is still refused', async () => {
    const bytes = await stage();
    const replacement = await makeBundle(manifestText({ capabilities: ['cap:invoice.manual.create'] }));
    let reads = 0;
    s3().hooks.afterGet = () => {
      reads += 1;
      if (reads === 1) s3().set(STAGING, replacement);
      if (reads === 2) s3().set(STAGING, bytes);
    };
    await expectRefused({ signature: { text: signBundleBytes(trusted, bytes) } }, 'STAGING_OBJECT_CHANGED');
  });

  it('after extraction, before the registry write: nothing is written or copied', async () => {
    const { text, swap } = await prepare();
    let reads = 0;
    let swapped = false;
    s3().hooks.afterGet = () => { reads += 1; };
    s3().hooks.beforeHead = () => {
      if (reads === 2 && !swapped) { swapped = true; swap(); }
    };
    await expectRefused({ signature: { text } }, 'STAGING_OBJECT_CHANGED');
  });

  it('after the registry write: the changed object is not copied', async () => {
    const { text, swap } = await prepare();
    s3().hooks.beforeCopy = once(swap);
    await expect(finalize({ signature: { text } })).resolves.toMatchObject({ success: false, error: { code: 'STAGING_OBJECT_CHANGED' } });
    expect(s3().copies).toEqual([]);
    expect([...s3().objects.keys()]).toEqual([STAGING]);
  });
});
