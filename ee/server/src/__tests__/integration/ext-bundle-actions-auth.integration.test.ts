import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('next/headers', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('next/headers.js', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('../../../../../packages/auth/src/lib/getSession', async () =>
  (await import('./helpers/extensionAuthHarness')).getSessionMock());
vi.mock('../../lib/storage/s3-client', async () => (await import('./helpers/extensionAuthHarness')).s3ClientMock());
vi.mock('../../lib/storage/bundles/s3-bundle-store', async () =>
  (await import('./helpers/extensionAuthHarness')).bundleStoreMock());
// The per-principal publisher budget has its own tests; these cases publish many times as one user.
vi.hoisted(() => { process.env.EXT_BUNDLES_RATELIMIT_MAX = '1000'; });
// Only schedule clean-up uses the job runner, and importing it loads every job handler.
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ getJobRunnerInstance: vi.fn(), initializeJobRunner: vi.fn() }));

import { CoManagedLifecycleError } from '@alga-psa/licensing/lifecycle-error';
import { extAbortUpload, extFinalizeUpload, extUploadProxy } from '../../lib/actions/extBundleActions';
import * as registry from '../../lib/extensions/registry-v2';
import { installExtensionForCurrentTenantV2, updateExtensionForCurrentTenantV2 } from '../../lib/actions/extRegistryV2Actions';
import {
  bootExtensionAuth, bucket, bundleArchive, foreignKeys, manifest, registryCounts, seedEntry, signIn, signOut,
  type ExtensionAuthHarness,
} from './helpers/extensionAuthHarness';

let h: ExtensionAuthHarness;

const form = (content: Buffer = bundleArchive()) => {
  const data = new FormData();
  data.set('filename', 'bundle.tar.zst');
  data.set('size', String(content.length));
  data.set('file', new File([new Uint8Array(content)], 'bundle.tar.zst'));
  return data;
};
const stagingObject = (tenant: string, stagingId: string) => `tenants/${tenant}/_staging/${stagingId}/bundle.tar.zst`;
/** A staged upload of a real archive; the second file keeps bundles of one manifest apart. */
const stage = (json = manifest()) => extUploadProxy(form(bundleArchive(json, randomUUID())));

const actions: Array<[string, () => Promise<unknown>]> = [
  ['extUploadProxy', () => extUploadProxy(form())],
  ['extFinalizeUpload', () => extFinalizeUpload({ stagingId: randomUUID() })],
  ['extAbortUpload', () => extAbortUpload({ stagingId: randomUUID() })],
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
    expect(await extFinalizeUpload({ stagingId: randomUUID(), responseMode: 'result' })).toEqual({
      success: false,
      error: { message: 'Insufficient permissions', code: 'FORBIDDEN' },
    });
  }));

  it('reports failure for a caller without a session', () => expectNoSideEffect(async () => {
    expect(await extFinalizeUpload({ stagingId: randomUUID(), responseMode: 'result' })).toMatchObject({ success: false });
  }));

  // withAuth turns this refusal into a returned value, which must not read as a published bundle.
  it.each(['result', 'throw'] as const)('reports a read-only co-managed workspace as a failure (%s)', async (responseMode) => {
    signIn(h.publisher);
    const { upload } = await stage();
    const upsert = vi.spyOn(registry, 'upsertVersionFromManifest').mockRejectedValue(
      new CoManagedLifecycleError({ state: 'read_only', canWrite: false, graceEndsAt: null }));
    try {
      const params = { stagingId: upload.stagingId };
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
      // A storage key is not accepted, neither under its old field nor as a staging ID.
      for (const params of [{ key } as any, { stagingId: key }]) {
        await expect(extFinalizeUpload(params), key).rejects.toMatchObject({ status: 400 });
      }
      await expect(extAbortUpload({ key } as any), key).rejects.toMatchObject({ status: 400 });
      await expect(extAbortUpload({ stagingId: key }), key).rejects.toMatchObject({ status: 400 });
      expect(bucket.objects.has(key), key).toBe(true);
    }
  }));

  it('refuses to finalize or abort another tenant\'s staged upload', async () => {
    signIn(h.otherPublisher);
    const { upload } = await stage();
    signIn(h.publisher);
    bucket.calls.mockClear();
    await expectNoSideEffect(async () => {
      await expect(extFinalizeUpload({ stagingId: upload.stagingId })).rejects.toMatchObject({ status: 404 });
      await expect(extAbortUpload({ stagingId: upload.stagingId })).rejects.toMatchObject({ status: 404 });
    });
    expect(bucket.objects.has(stagingObject(h.otherTenant, upload.stagingId))).toBe(true);
  });
});

describe('in-app installer as an authorized user', () => {
  it('uploads, finalizes and installs under the caller\'s tenant', async () => {
    signIn(h.publisher);
    const content = bundleArchive();
    const { upload } = await extUploadProxy(form(content));
    expect(upload.stagingId).toMatch(/^[0-9a-f-]{36}$/);
    expect(bucket.objects.get(stagingObject(h.tenant, upload.stagingId))?.equals(content)).toBe(true);

    const finalized = await extFinalizeUpload({ stagingId: upload.stagingId, responseMode: 'result' });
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
      const { upload } = await stage(manifest(name, { version }));
      return extFinalizeUpload({ stagingId: upload.stagingId });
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

  it('aborts a staged upload', async () => {
    signIn(h.publisher);
    const { upload } = await extUploadProxy(form());
    expect(await extAbortUpload({ stagingId: upload.stagingId })).toEqual({ status: 'deleted', stagingId: upload.stagingId });
    expect(bucket.objects.size).toBe(0);
  });
});

describe('publishing a name that is already in use', () => {
  const finalize = async (name: string, overrides?: { version?: string; publisher?: string }) => {
    const { upload } = await stage(manifest(name, overrides));
    return extFinalizeUpload({ stagingId: upload.stagingId, responseMode: 'result' });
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
