import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

vi.mock('next/headers', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('next/headers.js', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('../../../../../packages/auth/src/lib/getSession', async () =>
  (await import('./helpers/extensionAuthHarness')).getSessionMock());
vi.mock('../../lib/storage/s3-client', async () => (await import('./helpers/extensionAuthHarness')).s3ClientMock());
vi.mock('../../lib/storage/bundles/s3-bundle-store', async () =>
  (await import('./helpers/extensionAuthHarness')).bundleStoreMock());
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
// The plan of the seeded tenant is not under test.
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: async () => undefined }));
// Only schedule clean-up uses the job runner, and importing it loads every job handler.
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ getJobRunnerInstance: vi.fn(), initializeJobRunner: vi.fn() }));

import { createTestApiKey } from '../../../../../server/src/test/e2e/utils/apiTestHelpers';
import { POST as installRoute } from '../../app/api/v1/extensions/install/route';
import { POST as updateRoute } from '../../app/api/v1/extensions/update/route';
import {
  fetchInstalledExtensionsV2, installExtensionForCurrentTenantV2, toggleExtensionV2, uninstallExtensionV2,
  updateExtensionForCurrentTenantV2,
} from '../../lib/actions/extRegistryV2Actions';
import { fetchExtensionVersions } from '../../lib/actions/extensionVersionActions';
import {
  bootExtensionAuth, bucket, packageKey, seedEntry, seedVersion, signIn, signOut,
  type ExtensionAuthHarness, type TestUser,
} from './helpers/extensionAuthHarness';

const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);

let h: ExtensionAuthHarness;
let publisherKey: string;
let otherKey: string;

beforeAll(async () => {
  h = await bootExtensionAuth();
  const issueKey = async (user: TestUser) => (await createTestApiKey(h.db, user.userId, user.tenant)).api_key;
  publisherKey = await issueKey(h.publisher);
  otherKey = await issueKey(h.otherPublisher);
});
beforeEach(() => {
  bucket.reset();
  signOut();
});
afterAll(async () => { await h?.db.destroy(); });

const post = async (route: typeof installRoute, apiKey: string, registryId: string, version: string) => {
  const response = await route(new NextRequest('http://localhost/api/v1/extensions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ registryId, version }),
  }));
  return { status: response.status, body: await response.json() };
};
/** Error bodies carry a request id or timestamp; what matters is that two refusals read the same. */
const outcome = ({ status, body }: { status: number; body: any }) =>
  ({ status, code: body.code ?? body.error?.code, message: body.message ?? body.error?.message ?? body.data?.message });

const stored = async () => ({
  installs: await h.db('tenant_extension_install').orderBy('id'),
  configs: await h.db('tenant_extension_install_config').orderBy('install_id'),
  endpoints: await h.db('extension_api_endpoint').orderBy('id'),
  entries: await h.db('extension_registry').orderBy('id'),
});

async function expectNothingWritten(run: () => Promise<void>) {
  const before = await stored();
  await run();
  expect(await stored()).toEqual(before);
}

const installOf = (tenant: string, registryId: string) =>
  h.db('tenant_extension_install').where({ tenant_id: tenant, registry_id: registryId }).first();

/** The caller's entry at 1.0.0, installed, plus a 2.0.0 whose package is only where `holder` keeps it. */
async function entryWithSecondVersion(holder: string | null) {
  const entry = await seedEntry(h.db, { owner: h.tenant, hash: HASH_1, installers: [h.tenant] });
  bucket.objects.set(packageKey(h.tenant, entry.registryId, HASH_1), Buffer.from('v1'));
  const secondVersionId = await seedVersion(h.db, entry.registryId, '2.0.0', HASH_2);
  if (holder) bucket.objects.set(packageKey(holder, entry.registryId, HASH_2), Buffer.from('v2'));
  return { ...entry, secondVersionId };
}

describe('another tenant\'s entry', () => {
  it.each([true, false])('is refused like an unknown id, without asking storage (owner known: %s)', async (owned) => {
    // An entry without an owner is just as closed to a tenant that does not have it installed.
    const { registryId, version } = await seedEntry(h.db, { owner: owned ? h.tenant : null, installers: [h.tenant] });
    await expectNothingWritten(async () => {
      signIn(h.otherPublisher);
      const unknown = randomUUID();

      for (const id of [registryId, unknown, 'not-a-uuid']) {
        await expect(installExtensionForCurrentTenantV2({ registryId: id, version }), id).rejects.toThrow('Version not found');
        expect(await updateExtensionForCurrentTenantV2({ registryId: id, version }), id)
          .toEqual({ success: false, message: 'Install not found' });
        expect(await fetchExtensionVersions(id), id).toEqual([]);
      }

      signOut();
      for (const route of [installRoute, updateRoute]) {
        const foreign = outcome(await post(route, otherKey, registryId, version));
        expect(foreign).toEqual(outcome(await post(route, otherKey, unknown, version)));
        expect(foreign.message).toBeTruthy();
      }
      expect(bucket.calls).not.toHaveBeenCalled();
    });
  });

  it('lists its versions to the owner', async () => {
    const { registryId } = await entryWithSecondVersion(null);
    signIn(h.publisher);
    expect(await fetchExtensionVersions(registryId)).toMatchObject([
      { version: '2.0.0', installed: false }, { version: '1.0.0', installed: true },
    ]);
  });
});

describe('a version whose package the tenant does not hold', () => {
  it.each(['another tenant holds it', 'nobody holds it'])('is refused on install and update (%s)', async (who) => {
    const { registryId, versionId } = await entryWithSecondVersion(who.startsWith('another') ? h.otherTenant : null);
    await expectNothingWritten(async () => {
      const refusal = { success: false, code: 'EXTENSION_BUNDLE_NOT_AVAILABLE', message: expect.stringContaining('no copy') };
      signIn(h.publisher);
      expect(await installExtensionForCurrentTenantV2({ registryId, version: '2.0.0' })).toEqual(refusal);
      expect(await updateExtensionForCurrentTenantV2({ registryId, version: '2.0.0' })).toEqual(refusal);

      signOut();
      for (const route of [installRoute, updateRoute]) {
        expect(await post(route, publisherKey, registryId, '2.0.0')).toEqual({ status: 409, body: refusal });
      }
    });
    expect((await installOf(h.tenant, registryId)).version_id).toBe(versionId);
  });

  it('is refused when the version has no package recorded', async () => {
    const { registryId, secondVersionId } = await entryWithSecondVersion(h.tenant);
    await h.db('extension_bundle').where({ version_id: secondVersionId }).del();
    signIn(h.publisher);
    expect(await updateExtensionForCurrentTenantV2({ registryId, version: '2.0.0' }))
      .toMatchObject({ success: false, code: 'EXTENSION_BUNDLE_NOT_AVAILABLE' });
  });
});

it('reports a storage failure as a failure, not as a missing package', async () => {
  const { registryId } = await entryWithSecondVersion(h.tenant);
  bucket.headFails = true;
  await expectNothingWritten(async () => {
    const refusal = { success: false, code: 'EXTENSION_BUNDLE_CHECK_FAILED', message: expect.stringContaining('could not be checked') };
    signIn(h.publisher);
    expect(await installExtensionForCurrentTenantV2({ registryId, version: '2.0.0' })).toEqual(refusal);
    expect(await updateExtensionForCurrentTenantV2({ registryId, version: '2.0.0' })).toEqual(refusal);

    signOut();
    for (const route of [installRoute, updateRoute]) {
      expect(await post(route, publisherKey, registryId, '2.0.0')).toEqual({ status: 503, body: refusal });
    }
  });
});

it('updates to a version whose package the tenant holds', async () => {
  const { registryId, secondVersionId } = await entryWithSecondVersion(h.tenant);
  signIn(h.publisher);
  expect(await updateExtensionForCurrentTenantV2({ registryId, version: '2.0.0' })).toEqual({ success: true, message: 'Updated' });
  expect((await installOf(h.tenant, registryId)).version_id).toBe(secondVersionId);
});

it('leaves installs of a shared entry without an owner working', async () => {
  const { registryId } = await seedEntry(h.db, { owner: null, hash: HASH_1, installers: [h.tenant, h.otherTenant] });
  bucket.objects.set(packageKey(h.tenant, registryId, HASH_1), Buffer.from('v1'));
  signIn(h.publisher);

  expect(await fetchInstalledExtensionsV2()).toContainEqual(expect.objectContaining({ id: registryId, is_enabled: true }));
  expect(await fetchExtensionVersions(registryId)).toMatchObject([{ version: '1.0.0', installed: true }]);
  expect(await toggleExtensionV2(registryId)).toMatchObject({ success: true, is_enabled: false });
  expect(await toggleExtensionV2(registryId)).toMatchObject({ success: true, is_enabled: true });
  expect(await uninstallExtensionV2(registryId)).toMatchObject({ success: true });
  expect(await installOf(h.tenant, registryId)).toBeUndefined();
  expect(await installOf(h.otherTenant, registryId)).toMatchObject({ is_enabled: true });
});
