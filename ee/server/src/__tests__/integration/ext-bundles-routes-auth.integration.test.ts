import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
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
import { POST as abort } from '../../app/api/ext-bundles/abort/route';
import { POST as finalize } from '../../app/api/ext-bundles/finalize/route';
import { POST as upload } from '../../app/api/ext-bundles/upload-proxy/route';
import { POST as install } from '../../app/api/v1/extensions/install/route';
import { POST as update } from '../../app/api/v1/extensions/update/route';
import {
  bootExtensionAuth, bucket, foreignKeys, manifest, registryCounts, seedEntry, signOut, stagingKey,
  type ExtensionAuthHarness, type TestUser,
} from './helpers/extensionAuthHarness';
import { makeBundle } from '../helpers/extensionBundleFixtures';
import { bundle, MANIFEST, tarEntry } from '../unit/helpers/bundleFixtures';

type RequestHeaders = Record<string, string>;

let h: ExtensionAuthHarness;
let publisherKey: string;
let staffKey: string;
let otherKey: string;

const issueKey = async (user: TestUser) => (await createTestApiKey(h.db, user.userId, user.tenant)).api_key;

const url = (route: string, query = '') => `http://localhost/api/ext-bundles/${route}${query}`;
// The per-address limiter is not under test; give each request its own address.
const withAddress = (headers: RequestHeaders) => ({ 'x-forwarded-for': randomUUID(), ...headers });

const uploadBundle = (headers: RequestHeaders, bytes: Uint8Array = Buffer.from('bundle')) =>
  upload(new NextRequest(url('upload-proxy', `?filename=bundle.tar.zst&size=${bytes.length}`), {
    method: 'POST',
    headers: withAddress({ 'content-type': 'application/octet-stream', ...headers }),
    // Several chunks, so a body consumed or truncated on the way shows up as missing bytes.
    body: new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 1024) controller.enqueue(bytes.slice(i, i + 1024));
        controller.close();
      },
    }),
    duplex: 'half',
  } as any));

const postJson = (post: typeof finalize, route: string, headers: RequestHeaders, body: unknown) =>
  post(new NextRequest(url(route), {
    method: 'POST',
    headers: withAddress({ 'content-type': 'application/json', ...headers }),
    body: JSON.stringify(body),
  }));

const finalizeBundle = (headers: RequestHeaders, key: string, manifestJson = manifest()) =>
  postJson(finalize, 'finalize', headers, { key, manifestJson });
const abortBundle = (headers: RequestHeaders, key: string) => postJson(abort, 'abort', headers, { key });

const routes: Array<[string, (headers: RequestHeaders) => Promise<Response>]> = [
  ['upload-proxy', (headers) => uploadBundle(headers)],
  ['finalize', (headers) => finalizeBundle(headers, stagingKey(h.tenant))],
  ['abort', (headers) => abortBundle(headers, stagingKey(h.tenant))],
];

beforeAll(async () => {
  h = await bootExtensionAuth();
  publisherKey = await issueKey(h.publisher);
  staffKey = await issueKey(h.staff);
  otherKey = await issueKey(h.otherPublisher);
});
beforeEach(() => {
  bucket.reset();
  signOut();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => { await h?.db.destroy(); });

describe.each(routes)('ext-bundles/%s authentication', (_route, call) => {
  async function expectRefused(status: number, headers: RequestHeaders) {
    const before = await registryCounts(h.db);
    const response = await call(headers);
    expect(response.status).toBe(status);
    expect(bucket.calls).not.toHaveBeenCalled();
    expect(await registryCounts(h.db)).toEqual(before);
  }

  it('refuses a request without an API key', () => expectRefused(401, { 'x-alga-admin': 'true' }));

  it.each(['', 'true'])('refuses an unknown key with the admin header (insecure switch "%s")', async (insecure) => {
    vi.stubEnv('EXT_BUNDLES_ALLOW_INSECURE', insecure);
    await expectRefused(401, { 'x-api-key': 'made-up', 'x-alga-admin': 'true' });
    await expectRefused(401, { 'x-api-key': 'made-up', 'x-alga-admin': 'true', 'x-tenant-id': h.tenant });
  });

  it('refuses a valid key whose user lacks extension:write', () =>
    expectRefused(403, { 'x-api-key': staffKey, 'x-tenant-id': h.tenant, 'x-alga-admin': 'true' }));

  it('refuses a valid key presented for another tenant', () =>
    expectRefused(401, { 'x-api-key': publisherKey, 'x-tenant-id': h.otherTenant }));
});

describe('ext-bundles tenant isolation', () => {
  it.each([
    ['finalize', (key: string) => finalizeBundle({ 'x-api-key': publisherKey }, key)],
    ['abort', (key: string) => abortBundle({ 'x-api-key': publisherKey }, key)],
  ])('%s refuses keys outside the caller\'s own areas without touching storage', async (_name, call) => {
    const before = await registryCounts(h.db);
    for (const key of foreignKeys(h.tenant, h.otherTenant)) {
      bucket.objects.set(key, Buffer.from('theirs'));
      const response = await call(key);
      expect(response.status, key).toBe(400);
      expect(bucket.objects.has(key), key).toBe(true);
    }
    expect(bucket.calls).not.toHaveBeenCalled();
    expect(await registryCounts(h.db)).toEqual(before);
  });
});

describe('ext-bundles with an authorized key', () => {
  // The SDK always sends the tenant header; the key alone must work too.
  it.each([true, false])('uploads and finalizes under the key\'s tenant (tenant header: %s)', async (withTenant) => {
    const headers: RequestHeaders = {
      'x-api-key': publisherKey, 'x-alga-admin': 'true', ...(withTenant ? { 'x-tenant-id': h.tenant } : {}),
    };
    const manifestJson = manifest();
    const bytes = await makeBundle(manifestJson, { 'asset.txt': 'abcdefg'.repeat(30_000) });

    const uploaded = await uploadBundle(headers, bytes);
    expect(uploaded.status).toBe(200);
    expect(uploaded.headers.get('x-request-id')).toBeTruthy();
    const { upload: staged } = await uploaded.json();
    expect(staged.key).toMatch(new RegExp(`^tenants/${h.tenant}/_staging/[0-9a-f-]{36}/bundle\\.tar\\.zst$`));
    expect(bucket.objects.get(staged.key)!.equals(bytes)).toBe(true);

    const finalized = await finalizeBundle(headers, staged.key, manifestJson);
    expect(finalized.status).toBe(200);
    const result = await finalized.json();
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(result).toMatchObject({
      contentHash: hash,
      canonicalKey: `tenants/${h.tenant}/extensions/${result.extension.id}/sha256/${hash}/bundle.tar.zst`,
    });
    expect([...bucket.objects.keys()].every((key) => key.startsWith(`tenants/${h.tenant}/`))).toBe(true);
    expect(await h.db('extension_version').where({ id: result.version.id }).first()).toMatchObject({ version: '1.0.0' });
  });

  const publish = async (apiKey: string, name: string, version: string) => {
    const headers = { 'x-api-key': apiKey };
    const manifestJson = manifest(name, { version });
    const bytes = await makeBundle(manifestJson, { nonce: randomUUID() });
    const { upload: staged } = await (await uploadBundle(headers, bytes)).json();
    const response = await finalizeBundle(headers, staged.key, manifestJson);
    return { status: response.status, body: await response.json() };
  };

  it('publishes, installs, publishes again and updates, as the SDK does', async () => {
    const headers = { 'x-api-key': publisherKey };
    const name = `ext-${randomUUID()}`;
    const { body: first } = await publish(publisherKey, name, '1.0.0');
    const registryId = first.extension.id;
    expect((await postJson(install, 'install', headers, { registryId, version: '1.0.0' })).status).toBe(202);

    const { body: second } = await publish(publisherKey, name, '1.1.0');
    expect(second.extension.id).toBe(registryId);
    expect((await postJson(update, 'update', headers, { registryId, version: '1.1.0' })).status).toBe(200);
    expect(await h.db('tenant_extension_install').where({ registry_id: registryId }).first())
      .toMatchObject({ tenant_id: h.tenant, version_id: second.version.id });
  });

  it('keeps two tenants\' entries of one name apart', async () => {
    const name = `ext-${randomUUID()}`;
    const { body: mine } = await publish(publisherKey, name, '1.0.0');
    const theirs = await publish(otherKey, name, '1.0.0');
    expect(theirs.status).toBe(200);
    expect(theirs.body.extension.id).not.toBe(mine.extension.id);
    expect((await publish(publisherKey, name, '1.0.0')).body.error.code).toBe('EXTENSION_VERSION_ALREADY_EXISTS');
  });

  it('answers 409 with a code and advice for an entry that is not assigned to the tenant', async () => {
    const { name } = await seedEntry(h.db, { owner: null, installers: [h.tenant, h.otherTenant] });
    expect(await publish(publisherKey, name, '2.0.0')).toEqual({
      status: 409,
      body: { code: 'EXTENSION_ENTRY_UNASSIGNED', error: expect.stringContaining('Contact support') },
    });
  });

  it('answers 413 with the limit for an over-limit bundle and publishes nothing', async () => {
    const headers = { 'x-api-key': publisherKey };
    const oversized = bundle(tarEntry('manifest.json', MANIFEST.padEnd(1024 * 1024 + 1)));
    const { upload: staged } = await (await uploadBundle(headers, oversized)).json();
    const before = await registryCounts(h.db);

    const response = await postJson(finalize, 'finalize', headers, { key: staged.key });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      code: 'BUNDLE_LIMIT_EXCEEDED',
      details: { limit: 'manifestBytes', max: 1024 * 1024 },
    });
    expect(await registryCounts(h.db)).toEqual(before);
    expect([...bucket.objects.keys()]).toEqual([staged.key]);
  });

  it('aborts its own staged upload and leaves its own published bundle alone', async () => {
    const headers = { 'x-api-key': publisherKey };
    const staged = stagingKey(h.tenant);
    const published = `tenants/${h.tenant}/extensions/${randomUUID()}/sha256/${'a'.repeat(64)}/bundle.tar.zst`;
    bucket.objects.set(staged, Buffer.from('staged'));
    bucket.objects.set(published, Buffer.from('published'));

    expect(await (await abortBundle(headers, staged)).json()).toEqual({ status: 'deleted', key: staged, area: 'staging' });
    expect(await (await abortBundle(headers, published)).json()).toEqual({ status: 'noop', key: published, area: 'canonical' });
    expect([...bucket.objects.keys()]).toEqual([published]);
  });
});
