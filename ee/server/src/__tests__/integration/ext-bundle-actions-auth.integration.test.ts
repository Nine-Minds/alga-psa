import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('next/headers', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('next/headers.js', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('../../../../../packages/auth/src/lib/getSession', async () =>
  (await import('./helpers/extensionAuthHarness')).getSessionMock());
vi.mock('../../lib/storage/s3-client', async () => (await import('./helpers/extensionAuthHarness')).s3ClientMock());
vi.mock('../../lib/storage/bundles/s3-bundle-store', async () =>
  (await import('./helpers/extensionAuthHarness')).bundleStoreMock());
// Only schedule clean-up uses the job runner, and importing it loads every job handler.
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ getJobRunnerInstance: vi.fn(), initializeJobRunner: vi.fn() }));

import { CoManagedLifecycleError } from '@alga-psa/licensing/lifecycle-error';
import { extAbortUpload, extFinalizeUpload, extUploadProxy } from '../../lib/actions/extBundleActions';
import * as registry from '../../lib/extensions/registry-v2';
import { installExtensionForCurrentTenantV2, updateExtensionForCurrentTenantV2 } from '../../lib/actions/extRegistryV2Actions';
import {
  bootExtensionAuth, bucket, foreignKeys, manifest, registryCounts, seedEntry, signIn, signOut, stagingKey,
  type ExtensionAuthHarness,
} from './helpers/extensionAuthHarness';
import { makeBundle } from '../helpers/extensionBundleFixtures';
import { bundle, tarFiller } from '../unit/helpers/bundleFixtures';

let h: ExtensionAuthHarness;

const form = (content: string | Buffer = 'bundle') => {
  const bytes = new Uint8Array(Buffer.from(content));
  const data = new FormData();
  data.set('filename', 'bundle.tar.zst');
  data.set('size', String(bytes.length));
  data.set('file', new File([bytes], 'bundle.tar.zst'));
  return data;
};

const actions: Array<[string, () => Promise<unknown>]> = [
  ['extUploadProxy', () => extUploadProxy(form())],
  ['extFinalizeUpload', () => extFinalizeUpload({ key: stagingKey(h.tenant), manifestJson: manifest() })],
  ['extAbortUpload', () => extAbortUpload({ key: stagingKey(h.tenant) })],
];

async function expectNoSideEffect(run: () => Promise<void>) {
  const before = await registryCounts(h.db);
  await run();
  expect(bucket.calls).not.toHaveBeenCalled();
  expect(await registryCounts(h.db)).toEqual(before);
}

beforeAll(async () => { h = await bootExtensionAuth(); });
beforeEach(() => {
  bucket.reset();
  signOut();
});
afterAll(async () => { await h?.db.destroy(); });

describe.each(actions)('%s authorization', (_name, call) => {
  it('refuses a caller without a session', () => expectNoSideEffect(async () => {
    await expect(call()).rejects.toMatchObject({ name: 'AuthenticationError' });
  }));

  it('refuses a caller without a session who names a tenant in x-tenant-id', () => expectNoSideEffect(async () => {
    signOut(h.tenant);
    await expect(call()).rejects.toMatchObject({ name: 'AuthenticationError' });
  }));

  it.each(['client', 'staff', 'reader'] as const)('refuses a %s user without publishing rights', (who) =>
    expectNoSideEffect(async () => {
      signIn(h[who]);
      await expect(call()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }));
});

describe('extFinalizeUpload result mode', () => {
  it('returns a permission failure instead of throwing it', () => expectNoSideEffect(async () => {
    signIn(h.staff);
    expect(await extFinalizeUpload({ key: stagingKey(h.tenant), responseMode: 'result' })).toEqual({
      success: false,
      error: { message: 'Insufficient permissions', code: 'FORBIDDEN' },
    });
  }));

  it('reports failure for a caller without a session', () => expectNoSideEffect(async () => {
    expect(await extFinalizeUpload({ key: stagingKey(h.tenant), responseMode: 'result' })).toMatchObject({ success: false });
  }));

  // withAuth turns this refusal into a returned value, which must not read as a published bundle.
  it.each(['result', 'throw'] as const)('reports a read-only co-managed workspace as a failure (%s)', async (responseMode) => {
    signIn(h.publisher);
    const key = stagingKey(h.tenant);
    const manifestJson = manifest();
    bucket.objects.set(key, await makeBundle(manifestJson));
    const upsert = vi.spyOn(registry, 'upsertVersionFromManifest').mockRejectedValue(
      new CoManagedLifecycleError({ state: 'read_only', canWrite: false, graceEndsAt: null }));
    try {
      const params = { key, manifestJson };
      if (responseMode === 'result') {
        expect(await extFinalizeUpload({ ...params, responseMode })).toMatchObject({ success: false, error: { code: 'FORBIDDEN' } });
      } else {
        await expect(extFinalizeUpload({ ...params, responseMode })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      expect(upsert).toHaveBeenCalled();
    } finally {
      upsert.mockRestore();
    }
  });
});

describe('bundle actions tenant isolation', () => {
  it('refuses to finalize or abort keys outside the caller\'s own areas', () => expectNoSideEffect(async () => {
    signIn(h.publisher);
    for (const key of foreignKeys(h.tenant, h.otherTenant)) {
      bucket.objects.set(key, Buffer.from('theirs'));
      await expect(extFinalizeUpload({ key, manifestJson: manifest() }), key).rejects.toMatchObject({ status: 400 });
      await expect(extAbortUpload({ key }), key).rejects.toMatchObject({ status: 400 });
      expect(bucket.objects.has(key), key).toBe(true);
    }
  }));
});

describe('in-app installer as an authorized user', () => {
  it('uploads, finalizes and installs under the caller\'s tenant', async () => {
    signIn(h.publisher);
    const manifestJson = manifest();
    const content = await makeBundle(manifestJson);
    const { upload } = await extUploadProxy(form(content));
    expect(upload.key).toMatch(new RegExp(`^tenants/${h.tenant}/_staging/[0-9a-f-]{36}/bundle\\.tar\\.zst$`));
    expect(bucket.objects.get(upload.key)?.equals(content)).toBe(true);

    const finalized = await extFinalizeUpload({ key: upload.key, manifestJson, responseMode: 'result' });
    if (!finalized.success) throw new Error(JSON.stringify(finalized));
    expect(finalized.data.canonicalKey.startsWith(`tenants/${h.tenant}/extensions/${finalized.data.extension.id}/`)).toBe(true);

    const installed = await installExtensionForCurrentTenantV2({
      registryId: finalized.data.extension.id, version: finalized.data.version.version,
    });
    expect(installed.success).toBe(true);
    expect(await h.db('tenant_extension_install').where({ id: installed.installId }).first())
      .toMatchObject({ tenant_id: h.tenant, registry_id: finalized.data.extension.id });
  });

  it('updates to a new version it uploaded', async () => {
    signIn(h.publisher);
    const name = `ext-${randomUUID()}`;
    const publish = async (version: string) => {
      const manifestJson = manifest(name, { version });
      const { upload } = await extUploadProxy(form(await makeBundle(manifestJson)));
      return extFinalizeUpload({ key: upload.key, manifestJson });
    };
    const first = await publish('1.0.0');
    await installExtensionForCurrentTenantV2({ registryId: first.extension.id, version: '1.0.0' });
    const second = await publish('1.1.0');
    expect(second.extension.id).toBe(first.extension.id);

    expect(await updateExtensionForCurrentTenantV2({ registryId: first.extension.id, version: '1.1.0' }))
      .toEqual({ success: true, message: 'Updated' });
    expect(await h.db('tenant_extension_install').where({ registry_id: first.extension.id }).first())
      .toMatchObject({ tenant_id: h.tenant, version_id: second.version.id });
  });

  it('is refused a bundle that expands past the limit, and nothing is published', async () => {
    signIn(h.publisher);
    const { upload } = await extUploadProxy(form(bundle(tarFiller('ui/bomb.bin', 600 * 1024 * 1024))));
    const before = await registryCounts(h.db);

    expect(await extFinalizeUpload({ key: upload.key, manifestJson: manifest(), responseMode: 'result' }))
      .toMatchObject({ success: false, error: { code: 'BUNDLE_LIMIT_EXCEEDED', details: { limit: 'expandedBytes' } } });
    expect(await registryCounts(h.db)).toEqual(before);
    expect([...bucket.objects.keys()]).toEqual([upload.key]);
  });

  it('aborts a staged upload', async () => {
    signIn(h.publisher);
    const { upload } = await extUploadProxy(form());
    expect(await extAbortUpload({ key: upload.key })).toEqual({ status: 'deleted', key: upload.key, area: 'staging' });
    expect(bucket.objects.size).toBe(0);
  });
});

describe('publishing a name that is already in use', () => {
  const finalize = async (name: string, overrides?: { version?: string; publisher?: string }) => {
    const manifestJson = manifest(name, overrides);
    // A distinct file per upload, so two publishes of one manifest differ in content.
    const { upload } = await extUploadProxy(form(await makeBundle(manifestJson, { nonce: randomUUID() })));
    return extFinalizeUpload({ key: upload.key, manifestJson, responseMode: 'result' });
  };

  it('gives two tenants their own entry for the same publisher, name and version', async () => {
    const name = `ext-${randomUUID()}`;
    signIn(h.publisher);
    const mine = await finalize(name);
    signIn(h.otherPublisher);
    const theirs = await finalize(name);
    if (!mine.success || !theirs.success) throw new Error(JSON.stringify({ mine, theirs }));

    expect(theirs.data.extension.id).not.toBe(mine.data.extension.id);
    expect(theirs.data.canonicalKey.startsWith(`tenants/${h.otherTenant}/extensions/${theirs.data.extension.id}/`)).toBe(true);
    expect(await h.db('extension_version').where({ registry_id: mine.data.extension.id })).toHaveLength(1);
  });

  it('names the version when the tenant already published it', async () => {
    signIn(h.publisher);
    const name = `ext-${randomUUID()}`;
    await finalize(name, { version: '1.2.3' });
    expect(await finalize(name, { version: '1.2.3' })).toEqual({
      success: false,
      error: {
        code: 'EXTENSION_VERSION_ALREADY_EXISTS',
        message: 'Version "1.2.3" already exists for this extension. Publish a new version and try again.',
        details: { version: '1.2.3' },
      },
    });
  });

  it.each([
    ['EXTENSION_ENTRY_UNASSIGNED', 'Contact support', async (name: string) => {
      await seedEntry(h.db, { owner: null, name, installers: [h.tenant, h.otherTenant] });
    }],
    ['EXTENSION_PUBLISHER_REQUIRED', 'Add a publisher', async (name: string) => {
      for (const publisher of ['Acme', 'Globex']) await seedEntry(h.db, { owner: h.tenant, name, publisher });
    }],
  ])('refuses with %s and publishes nothing', async (code, advice, seed) => {
    const name = `ext-${randomUUID()}`;
    await seed(name);
    signIn(h.publisher);
    const before = await registryCounts(h.db);
    expect(await finalize(name, { version: '2.0.0', publisher: undefined }))
      .toEqual({ success: false, error: { code, message: expect.stringContaining(advice) } });
    expect(await registryCounts(h.db)).toEqual(before);
    expect([...bucket.objects.keys()].filter((key) => key.includes('/extensions/'))).toEqual([]);
  });
});
