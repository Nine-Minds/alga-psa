import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootExtensionAuth, bucket, bundleArchive as bundle, manifest, registryCounts, seedEntry, signIn, signOut,
  type ExtensionAuthHarness,
} from './helpers/extensionAuthHarness';

// These cases publish many times as one principal; the publisher budget has its own tests.
vi.hoisted(() => { process.env.EXT_BUNDLES_RATELIMIT_MAX = '1000'; });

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
import {
  createExtensionIfMissing, DUPLICATE_EXTENSION_VERSION_CODE, DuplicateExtensionVersionError,
} from '@ee/lib/extensions/registry-v2';
import { createRegistryV2KnexRepo } from '@ee/lib/extensions/registry-v2-repo-knex';
import * as publication from '@ee/lib/extensions/bundles/publication';
import { CoManagedLifecycleError } from '@alga-psa/licensing/lifecycle-error';
import { createTestApiKey } from '../../../../../server/src/test/e2e/utils/apiTestHelpers';
import { createClient, createContact } from '@main-test-utils/testDataFactory';

let fixture: ExtensionAuthHarness;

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

/** Stage and finalize as the signed-in user. */
async function publish(json: string, extra?: string) {
  const stagingId = await stage(bundle(json, extra));
  const response = await finalize(request('finalize', JSON.stringify({ stagingId })));
  return { status: response.status, body: await response.json() };
}

const canonicalObjects = () => [...bucket.objects.keys()].filter(key => key.includes('/extensions/')).sort();
const entriesNamed = (name: string) => fixture.db('extension_registry').where({ name }).orderBy('owner_tenant_id');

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

  it('compensates both registry and canonical storage, then gives a second tenant its own entry', async () => {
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
    const theirs = await publish(json);
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(200);
    expect(theirs.body.extension.id).not.toBe(published.extension.id);
    expect(theirs.body.canonicalKey).toContain(`tenants/${fixture.otherTenant}/extensions/${theirs.body.extension.id}/`);
    expect((await entriesNamed(JSON.parse(json).name)).map(entry => entry.owner_tenant_id).sort())
      .toEqual([fixture.tenant, fixture.otherTenant].sort());
    expect(await fixture.db('extension_version').where({ registry_id: published.extension.id })).toHaveLength(1);
  });

  it('refuses an unassigned shared entry without writing, and rolls a claim back with a storage failure', async () => {
    const shared = await seedEntry(fixture.db, { owner: null, installers: [fixture.tenant, fixture.otherTenant] });
    const sole = await seedEntry(fixture.db, { owner: null, installers: [fixture.tenant] });
    signIn(fixture.publisher);
    const original = await registryCounts(fixture.db);
    const refused = await publish(manifest(shared.name, { version: '2.0.0' }));
    expect(refused).toMatchObject({ status: 409, body: { code: 'EXTENSION_ENTRY_UNASSIGNED' } });
    expect(await registryCounts(fixture.db)).toEqual(original);
    expect(canonicalObjects()).toEqual([]);

    bucket.failManifest = true;
    expect((await publish(manifest(sole.name, { version: '2.0.0' }))).status).toBe(500);
    expect(await registryCounts(fixture.db)).toEqual(original);
    expect(await entriesNamed(sole.name)).toMatchObject([{ owner_tenant_id: null }]);
    expect(canonicalObjects()).toEqual([]);

    bucket.failManifest = false;
    const claimed = await publish(manifest(sole.name, { version: '2.0.0' }));
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body.extension.id).toBe(sole.registryId);
    expect(await entriesNamed(sole.name)).toMatchObject([{ owner_tenant_id: fixture.tenant }]);
  });

  it('resolves concurrent first publishes by one tenant to one entry', async () => {
    signIn(fixture.publisher);
    const name = `ext-${randomUUID()}`;
    const versions = await Promise.all(['1.0.0', '1.0.1', '1.0.2'].map(version => publish(manifest(name, { version }))));
    expect(versions.map(result => result.status), JSON.stringify(versions)).toEqual([200, 200, 200]);
    expect(new Set(versions.map(result => result.body.extension.id)).size).toBe(1);
    expect(await entriesNamed(name)).toHaveLength(1);

    const same = `ext-${randomUUID()}`;
    const repeated = await Promise.all([1, 2].map(() => publish(manifest(same))));
    expect(repeated.map(result => result.status).sort(), JSON.stringify(repeated)).toEqual([200, 409]);
    expect(repeated.find(result => result.status === 409)!.body.error.code).toBe(DUPLICATE_EXTENSION_VERSION_CODE);
    expect(await entriesNamed(same)).toHaveLength(1);
    expect(canonicalObjects().filter(key => key.includes(repeated.find(r => r.status === 200)!.body.extension.id)))
      .toHaveLength(2);
  });

  it('keeps the objects a concurrent publisher commits when another attempt is compensated', async () => {
    signIn(fixture.publisher);
    const data = bundle(manifest());
    const ids = [await stage(data), await stage(data)];
    let failed = false;
    bucket.calls.mockImplementation((operation: string) => {
      if (operation === 'CopyObjectCommand' && !failed) {
        failed = true;
        throw new Error('Fixture copy failure');
      }
    });
    try {
      const responses = await Promise.all(ids.map(stagingId => finalize(request('finalize', JSON.stringify({ stagingId })))));
      expect(responses.map(response => response.status).sort()).toEqual([200, 500]);
      const winner = await responses.find(response => response.status === 200)!.json();
      expect(bucket.objects.has(winner.canonicalKey)).toBe(true);
      expect(bucket.objects.has(winner.canonicalKey.replace('bundle.tar.zst', 'manifest.json'))).toBe(true);
    } finally {
      bucket.calls.mockReset();
    }
  });

  // Publication holds an advisory lock, so these call the registry directly to reach the unique indexes.
  it.each(['create', 'claim'] as const)('keeps the transaction usable after losing a %s race', async (race) => {
    const name = `ext-${randomUUID()}`;
    if (race === 'claim') await seedEntry(fixture.db, { owner: null, name, installers: [fixture.tenant] });
    const input = { tenantId: fixture.tenant, name, publisher: 'Acme' };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let created!: (id: string) => void;
    const winnerCreated = new Promise<string>(resolve => { created = resolve; });
    const winner = fixture.db.transaction(async trx => {
      const repo = createRegistryV2KnexRepo(trx);
      const entry = await repo.extensions.create({ ownerTenantId: fixture.tenant, name, publisher: 'Acme' });
      created(entry.id);
      await held;
    });
    const winnerId = await winnerCreated;
    const loser = fixture.db.transaction(async trx => {
      const entry = await createExtensionIfMissing(input, createRegistryV2KnexRepo(trx));
      // Postgres would reject this if the unique violation had aborted the transaction.
      await trx.raw('select 1');
      return entry.id;
    });
    await vi.waitFor(async () => {
      const waiting = await fixture.db.raw("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
      expect(waiting.rows[0].n).toBeGreaterThan(0);
    }, { timeout: 5000 });
    release();
    await winner;
    expect(await loser).toBe(winnerId);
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
    const headers = { 'x-api-key': key, 'x-tenant-id': fixture.tenant };
    const foreign = { 'x-api-key': key, 'x-tenant-id': fixture.otherTenant };
    const data = bundle(manifest());
    expect((await upload(uploadRequest(data, { 'x-api-key': readerKey }))).status).toBe(403);
    expect((await upload(uploadRequest(data, foreign))).status).toBe(401);
    expect(bucket.calls).not.toHaveBeenCalled();
    // Without the header the tenant is the key's own.
    const firstId = await stage(data, { 'x-api-key': key });
    expect((await finalize(request('finalize', JSON.stringify({ stagingId: firstId }), foreign))).status).toBe(401);
    expect((await finalize(request('finalize', JSON.stringify({ stagingId: firstId }), headers))).status).toBe(200);
    const secondId = await stage(data, headers);
    const duplicate = await finalize(request('finalize', JSON.stringify({ stagingId: secondId }), headers));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ success: false, error: { code: DUPLICATE_EXTENSION_VERSION_CODE } });
  });

  describe('finalize route envelopes', () => {
    afterEach(() => vi.restoreAllMocks());
    const send = () => {
      signIn(fixture.publisher);
      return finalize(request('finalize', JSON.stringify({ stagingId: randomUUID() })));
    };

    it.each(['1.2.3', '9.9.9', '3.0.0'])('returns the stable duplicate-version payload for %s', async (version) => {
      vi.spyOn(publication, 'finalizeBundle').mockRejectedValue(
        new DuplicateExtensionVersionError({ extensionId: 'ext-1', version }));
      const response = await send();
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        success: false,
        error: {
          message: `Version "${version}" already exists for this extension. Publish a new version and try again.`,
          code: DUPLICATE_EXTENSION_VERSION_CODE,
        },
      });
    });

    it('does not report a read-only workspace refusal as a published bundle', async () => {
      const finalizeSpy = vi.spyOn(publication, 'finalizeBundle').mockRejectedValue(
        new CoManagedLifecycleError({ state: 'read_only', canWrite: false, graceEndsAt: null }));
      const response = await send();
      expect(finalizeSpy).toHaveBeenCalled();
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'FORBIDDEN' });
    });
  });
});
