import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { NextRequest } from 'next/server';
import { Header } from 'tar';
import * as zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootExtensionAuth, bucket, manifest, registryCounts, signIn, signOut, type ExtensionAuthHarness,
} from './helpers/extensionAuthHarness';

vi.mock('next/headers', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('next/headers.js', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('../../../../../packages/auth/src/lib/getSession', async () =>
  (await import('./helpers/extensionAuthHarness')).getSessionMock());
vi.mock('../../lib/storage/s3-client', async () => (await import('./helpers/extensionAuthHarness')).s3ClientMock());
vi.mock('../../lib/storage/bundles/s3-bundle-store', async () => (await import('./helpers/extensionAuthHarness')).bundleStoreMock());
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));

import { POST as upload } from '@ee/app/api/ext-bundles/upload-proxy/route';
import { POST as finalize } from '@ee/app/api/ext-bundles/finalize/route';
import { POST as abort } from '@ee/app/api/ext-bundles/abort/route';
import { POST as executionAuthority } from '@ee/app/api/internal/ext-runner/install-config/route';
import { extUploadProxy, extAbortUpload, extFinalizeUpload } from '@ee/lib/actions/extBundleActions';
import { DUPLICATE_EXTENSION_VERSION_CODE } from '@ee/lib/extensions/registry-v2';
import { createTestApiKey } from '../../../../../server/src/test/e2e/utils/apiTestHelpers';
import { createClient, createContact } from '@main-test-utils/testDataFactory';

let fixture: ExtensionAuthHarness;

const compress = (zlib as typeof zlib & { zstdCompressSync: (data: Buffer) => Buffer }).zstdCompressSync;

function bundle(json: string) {
  const data = Buffer.from(json);
  const block = Buffer.alloc(512);
  new Header({ path: 'manifest.json', type: 'File', mode: 0o644, size: data.length }).encode(block);
  return compress(Buffer.concat([block, data, Buffer.alloc((512 - data.length % 512) % 512 + 1024)]));
}

function request(path: string, body: BodyInit, headers?: HeadersInit) {
  return new NextRequest(`http://localhost/api/ext-bundles/${path}`, { method: 'POST', body, headers });
}

function form(data: Buffer) {
  const result = new FormData();
  result.set('filename', 'bundle.tar.zst');
  result.set('size', String(data.length));
  result.set('file', new File([new Uint8Array(data)], 'bundle.tar.zst'));
  return result;
}

function uploadRequest(data: Buffer, headers?: HeadersInit) {
  return request(`upload-proxy?filename=bundle.tar.zst&size=${data.length}&tenantId=${fixture.otherTenant}`,
    new Uint8Array(data), headers);
}

async function stage(data: Buffer, headers?: HeadersInit): Promise<string> {
  const response = await upload(uploadRequest(data, headers));
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result.upload.stagingId;
}

describe('extension bundle publication with migrated registry and staging tables', () => {
  beforeAll(async () => { fixture = await bootExtensionAuth(); });
  afterAll(async () => { await fixture?.db.destroy(); });
  beforeEach(() => { signOut(); bucket.reset(); });
  afterEach(() => vi.unstubAllEnvs());

  it('rejects header-only, client and unprivileged users before touching storage or the registry', async () => {
    const original = await registryCounts(fixture.db);
    const stageId = randomUUID();
    const payload = JSON.stringify({ stagingId: stageId });
    const bundleData = bundle(manifest());
    const headers = { 'x-api-key': 'invalid', 'x-alga-admin': 'true', 'x-tenant-id': fixture.otherTenant };
    expect((await upload(uploadRequest(bundleData, headers))).status).toBe(401);
    expect((await finalize(request('finalize', payload, headers))).status).toBe(401);
    expect((await abort(request('abort', payload, headers))).status).toBe(401);
    for (const user of [fixture.client, fixture.reader]) {
      signIn(user);
      expect((await upload(uploadRequest(bundleData))).status).toBe(403);
      expect((await finalize(request('finalize', payload))).status).toBe(403);
      expect((await abort(request('abort', payload))).status).toBe(403);
      await expect(extUploadProxy(form(bundleData))).rejects.toMatchObject({ status: 403 });
      await expect(extFinalizeUpload({ stagingId: stageId })).rejects.toMatchObject({ status: 403 });
      await expect(extAbortUpload({ stagingId: stageId })).rejects.toMatchObject({ status: 403 });
    }
    expect(bucket.calls).not.toHaveBeenCalled();
    expect(await registryCounts(fixture.db)).toEqual(original);
  });

  it('binds the staging ID to both tenant and principal and prunes expired records', async () => {
    signIn(fixture.publisher);
    const data = bundle(manifest());
    const id = await stage(data, { 'x-tenant-id': fixture.otherTenant });
    const storageKey = `tenants/${fixture.tenant}/_staging/${id}/bundle.tar.zst`;
    expect(bucket.objects.has(storageKey)).toBe(true);
    const action = await extUploadProxy(form(data));
    expect(bucket.objects.has(`tenants/${fixture.tenant}/_staging/${action.upload.stagingId}/bundle.tar.zst`)).toBe(true);

    const original = await registryCounts(fixture.db);
    signIn(fixture.otherPublisher);
    const payload = JSON.stringify({ stagingId: id, tenantId: fixture.tenant });
    expect((await finalize(request('finalize', payload))).status).toBe(404);
    expect((await abort(request('abort', payload))).status).toBe(404);
    signIn(fixture.peer);
    expect((await finalize(request('finalize', payload))).status).toBe(404);
    expect((await abort(request('abort', payload))).status).toBe(404);
    expect(bucket.objects.has(storageKey)).toBe(true);
    expect(await registryCounts(fixture.db)).toEqual(original);

    signIn(fixture.publisher);
    await fixture.db('extension_bundle_staging').where({ tenant: fixture.tenant, id }).update({ expires_at: new Date(0) });
    expect((await finalize(request('finalize', payload))).status).toBe(404);
    expect((await abort(request('abort', payload))).status).toBe(404);
    await stage(data);
    expect(bucket.objects.has(storageKey)).toBe(false);
    expect(await fixture.db('extension_bundle_staging').where({ tenant: fixture.tenant, id }).first()).toBeUndefined();
    expect(await registryCounts(fixture.db)).toEqual(original);
    expect((await abort(request('abort', JSON.stringify({ stagingId: action.upload.stagingId })))).status).toBe(200);
  });

  it('binds the runner portal actor to the client on their tenant contact', async () => {
    signIn(fixture.publisher);
    const stagingId = await stage(bundle(manifest()));
    const published = await finalize(request('finalize', JSON.stringify({ stagingId })));
    expect(published.status).toBe(200);
    const { extension, version } = await published.json();
    const installId = randomUUID();
    await fixture.db('tenant_extension_install').insert({
      id: installId, tenant_id: fixture.tenant, registry_id: extension.id, version_id: version.id, status: 'enabled',
    });
    const clientId = await createClient(fixture.db, fixture.tenant, 'Authorized client');
    const otherClientId = await createClient(fixture.db, fixture.tenant, 'Separate client');
    const contactId = await createContact(fixture.db, fixture.tenant, clientId);
    await fixture.db('users').where({ tenant: fixture.tenant, user_id: fixture.client.userId })
      .update({ contact_id: contactId });
    const token = randomUUID();
    vi.stubEnv('RUNNER_SERVICE_TOKEN', token);
    const resolve = (claimedClient?: string) => executionAuthority(new NextRequest('http://localhost/api/internal/ext-runner/install-config', {
      method: 'POST',
      headers: { 'x-runner-service-token': token },
      body: JSON.stringify({
        tenantId: fixture.tenant, extensionId: extension.id, installId,
        actor: { id: fixture.client.userId, type: 'client', clientId: claimedClient },
      }),
    }));
    expect((await resolve(clientId)).status).toBe(200);
    expect((await resolve(otherClientId)).status).toBe(404);
    expect((await resolve()).status).toBe(404);
  });

  it('compensates both registry and canonical storage and refuses a cross-tenant namespace', async () => {
    signIn(fixture.publisher);
    const json = manifest();
    const id = await stage(bundle(json));
    const original = await registryCounts(fixture.db);
    bucket.failCopy = true;
    expect((await finalize(request('finalize', JSON.stringify({ stagingId: id })))).status).toBe(500);
    expect(await registryCounts(fixture.db)).toEqual(original);
    expect([...bucket.objects.keys()].filter(key => key.includes('/extensions/'))).toEqual([]);
    bucket.failCopy = false;
    bucket.failManifest = true;
    expect((await finalize(request('finalize', JSON.stringify({ stagingId: id })))).status).toBe(500);
    expect(await registryCounts(fixture.db)).toEqual(original);
    expect([...bucket.objects.keys()].filter(key => key.includes('/extensions/'))).toEqual([]);

    bucket.failManifest = false;
    const result = await finalize(request('finalize', JSON.stringify({ stagingId: id, tenantId: fixture.otherTenant })));
    expect(result.status).toBe(200);
    const published = await result.json();
    expect(published.version.signatureStatus).toBe('unverified');
    expect(await fixture.db('extension_bundle').where({ version_id: published.version.id }).first('signature_status'))
      .toMatchObject({ signature_status: 'unverified' });

    signIn(fixture.otherPublisher);
    const version = await stage(bundle(JSON.stringify({ ...JSON.parse(json), version: '1.0.1' })));
    expect((await finalize(request('finalize', JSON.stringify({ stagingId: version })))).status).toBe(409);
    expect((await registryCounts(fixture.db)).versions).toBe(original.versions + 1);
  });

  it('rejects unsafe archives before applying signature policy and publishes only verified signatures when required', async () => {
    signIn(fixture.publisher);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    vi.stubEnv('SIGNING_TRUST_BUNDLE', publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const original = await registryCounts(fixture.db);
    const badArchive = await stage(Buffer.from('unreadable fixture archive'));
    const malformed = await finalize(request('finalize', JSON.stringify({
      stagingId: badArchive, signature: { algorithm: 'pgp', text: 'placeholder' },
    })));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: 'MANIFEST_EXTRACTION_FAILED' });

    const data = bundle(manifest());
    const stagingId = await stage(data);
    const digest = createHash('sha256').update(data).digest();
    const send = (signature?: { algorithm: string; text: string }) =>
      finalize(request('finalize', JSON.stringify({ stagingId, signature })));
    for (const invalid of [undefined, { algorithm: 'pgp', text: 'placeholder' },
      { algorithm: 'ed25519', text: sign(null, Buffer.alloc(32), privateKey).toString('base64') },
    ]) {
      const response = await send(invalid);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'INVALID_SIGNATURE' });
    }
    expect(await registryCounts(fixture.db)).toEqual(original);
    expect([...bucket.objects.keys()].some(key => key.includes('/extensions/'))).toBe(false);
    const result = await send({ algorithm: 'ed25519', text: sign(null, digest, privateKey).toString('base64') });
    expect(result.status).toBe(200);
    const published = await result.json();
    expect(published.version.signatureStatus).toBe('verified');
    expect(await fixture.db('extension_bundle').where({ version_id: published.version.id }).first('signature_status'))
      .toMatchObject({ signature_status: 'verified' });
  });

  it('keeps the duplicate 409 envelope for a verified API-key principal', async () => {
    const { api_key: key } = await createTestApiKey(fixture.db, fixture.publisher.userId, fixture.tenant);
    const { api_key: readerKey } = await createTestApiKey(fixture.db, fixture.reader.userId, fixture.tenant);
    const headers = { 'x-api-key': key, 'x-tenant-id': fixture.otherTenant };
    const data = bundle(manifest());
    expect((await upload(uploadRequest(data, { 'x-api-key': readerKey }))).status).toBe(403);
    const firstId = await stage(data, headers);
    expect((await finalize(request('finalize', JSON.stringify({ stagingId: firstId }), headers))).status).toBe(200);
    const secondId = await stage(data, headers);
    const duplicate = await finalize(request('finalize', JSON.stringify({ stagingId: secondId }), headers));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ success: false, error: { code: DUPLICATE_EXTENSION_VERSION_CODE } });
  });
});
