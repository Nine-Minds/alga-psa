/**
 * Authorization of extension bundle publishing: the upload-proxy, finalize and abort routes and the
 * server actions behind the installer.
 *
 * Real: Postgres, the route handlers, API key validation, `withAuth`, RBAC, the service-principal
 * boundary and the server's database module.
 * Faked: the session lookup beneath `withAuth`, the request headers Next would supply, and object
 * storage (every call recorded). Stubbed as in T014: rate limiting, product lookup and tier.
 *
 * The publication core is deliberately not imported: these attack the network-reachable entry points.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pack } from 'tar-stream';
import { tenantDb } from '@alga-psa/db';

// No database module is mocked: the real connection pools are pointed at this file's disposable database.
const testDb = vi.hoisted(() => {
  const name = process.env.EXT_BUNDLES_TEST_DB ?? 'ext_bundles_authz_test';
  process.env.DB_NAME_SERVER = name;
  return name;
});

const world = vi.hoisted(() => ({
  session: null as null | { user: Record<string, unknown> },
  headers: {} as Record<string, string>,
  objects: new Map<string, Buffer>(),
  calls: [] as { op: string; key?: string }[],
  failNext: {} as Record<string, string>,
  tierError: null as Error | null,
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(world.headers), cookies: async () => ({ get: () => undefined, getAll: () => [] }) }));
vi.mock('next/headers.js', () => ({ headers: async () => new Headers(world.headers), cookies: async () => ({ get: () => undefined, getAll: () => [] }) }));
vi.mock('../../../../../packages/auth/src/lib/getSession', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getSession: vi.fn(async () => world.session),
  getSessionWithRevocationCheck: vi.fn(async () => world.session),
}));
vi.mock('@alga-psa/event-bus/publishers', async () => (await import('./helpers/spMocks')).publishersMock());
vi.mock('server/src/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: vi.fn(async () => undefined) }));
vi.mock('@/lib/productAccess', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getTenantProduct: vi.fn(async () => 'psa'),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTenantTierAccess: vi.fn(async () => {
    if (world.tierError) throw world.tierError;
  }),
}));
vi.mock('@alga-psa/licensing', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getLicenseStateRow: vi.fn(async () => null),
  verifyLicense: vi.fn(() => ({ valid: false })),
}));

vi.mock('../../lib/storage/s3-client', () => {
  const record = (op: string, key?: string) => {
    world.calls.push({ op, key });
    const failure = world.failNext[op];
    if (failure) {
      delete world.failNext[op];
      throw new Error(failure);
    }
  };
  const read = async (stream: any) => {
    if (Buffer.isBuffer(stream)) return stream;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  const unused = vi.fn();
  return {
    getBundleBucket: () => 'bundles',
    getBucket: () => 'bundles',
    getS3Client: () => ({
      send: async (command: any) => {
        const name = command.constructor.name;
        const { Key, CopySource } = command.input ?? {};
        record(name, Key);
        if (name === 'CopyObjectCommand') {
          const source = world.objects.get(String(CopySource).slice('bundles/'.length));
          if (!source) throw new Error('copy source missing');
          world.objects.set(Key, source);
        }
        if (name === 'DeleteObjectCommand') world.objects.delete(Key);
        return {};
      },
      middlewareStack: { addRelativeTo: () => {}, remove: () => {} },
    }),
    headObject: async (key: string) => {
      record('headObject', key);
      const body = world.objects.get(key);
      return body ? { exists: true, contentLength: body.length } : { exists: false };
    },
    getObjectStream: async (key: string) => {
      record('getObjectStream', key);
      const body = world.objects.get(key);
      if (!body) throw Object.assign(new Error('NoSuchKey'), { httpStatusCode: 404 });
      return { stream: Readable.from([body]), contentLength: body.length };
    },
    putObject: async (key: string, stream: unknown) => {
      record('putObject', key);
      world.objects.set(key, await read(stream));
      return { eTag: 'etag' };
    },
    getPresignedPutUrl: unused,
    getPresignedGetUrl: unused,
    initiateMultipartUpload: unused,
    completeMultipartUpload: unused,
    abortMultipartUpload: unused,
  };
});

import { boot, teardown, harness, createHuman, createPrincipal, sha256 } from './helpers/spHarness';
import * as actions from '../../lib/actions/extBundleActions';
import { POST as uploadRoute } from '../../app/api/ext-bundles/upload-proxy/route';
import { POST as finalizeRoute } from '../../app/api/ext-bundles/finalize/route';
import { POST as abortRoute } from '../../app/api/ext-bundles/abort/route';

const tenantB = crypto.randomUUID();
let adminId: string;
let noWriteId: string;
let clientId: string;
let adminKey: string;
let noWriteKey: string;
let clientKey: string;

async function issueKey(userId: string): Promise<string> {
  const { db, tenant } = harness();
  const plaintext = crypto.randomBytes(32).toString('hex');
  await tenantDb(db, tenant).table('api_keys').insert({
    api_key: sha256(plaintext),
    user_id: userId,
    tenant,
    description: 'ext bundle authz test',
    active: true,
  });
  return plaintext;
}

beforeAll(async () => {
  await boot(testDb);
  const { db } = harness();
  await tenantDb(db, tenantB).table('tenants').insert({
    tenant: tenantB,
    client_name: 'Tenant B',
    email: `b-${tenantB.slice(0, 8)}@example.com`,
  });
  adminId = await createHuman();
  noWriteId = await createHuman(harness().emptyRoleId);
  clientId = await createHuman(undefined, 'client');
  adminKey = await issueKey(adminId);
  noWriteKey = await issueKey(noWriteId);
  clientKey = await issueKey(clientId);
}, 600_000);
afterAll(teardown);

beforeEach(() => {
  world.session = null;
  world.headers = {};
  world.objects.clear();
  world.calls.length = 0;
  world.failNext = {};
  world.tierError = null;
});

// ── fixtures ────────────────────────────────────────────────────────────────

const manifestFor = (name: string, version = '1.0.0') =>
  JSON.stringify({ name, publisher: 'authz-tests', version, runtime: 'wasm-js@1' });

const uniqueName = () => `ext-${crypto.randomUUID().slice(0, 8)}`;

async function bundle(manifest: string): Promise<Buffer> {
  const tar = pack();
  tar.entry({ name: 'manifest.json' }, manifest);
  tar.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of tar) chunks.push(Buffer.from(chunk as Buffer));
  return (zlib as any).zstdCompressSync(Buffer.concat(chunks));
}

const stagingKey = (tenant: string) => `tenants/${tenant}/_staging/${crypto.randomUUID()}/bundle.tar.zst`;
const legacyKey = () => `sha256/_staging/${crypto.randomUUID()}/bundle.tar.zst`;

async function stage(key: string, manifest = manifestFor(uniqueName())): Promise<string> {
  world.objects.set(key, await bundle(manifest));
  return key;
}

async function registryCounts() {
  const { db } = harness();
  const registry = tenantDb(db, '__extension_registry_global__');
  const count = async (table: string) => Number(((await registry.table(table).count('* as n')) as unknown as { n: string }[])[0].n);
  return {
    registry: await count('extension_registry'),
    version: await count('extension_version'),
    bundle: await count('extension_bundle'),
  };
}

/** Runs an attack and asserts it left no trace: no registry rows and no storage calls. */
async function refused<T>(attack: () => Promise<T>, check: (outcome: { value?: T; error?: any }) => void | Promise<void>) {
  const before = await registryCounts();
  const objects = [...world.objects.keys()].sort();
  world.calls.length = 0;
  let outcome: { value?: T; error?: any };
  try {
    outcome = { value: await attack() };
  } catch (error) {
    outcome = { error };
  }
  expect(await registryCounts()).toEqual(before);
  expect(world.calls).toEqual([]);
  expect([...world.objects.keys()].sort()).toEqual(objects);
  await check(outcome);
}

const refusedAction = <T>(attack: () => Promise<T>, pattern: RegExp) =>
  refused(attack, ({ value, error }) => {
    const message = error?.message ?? (value as any)?.permissionError ?? (value as any)?.error?.message;
    expect(message ?? `not refused: ${JSON.stringify(value)}`).toMatch(pattern);
    expect((value as any)?.success).not.toBe(true);
  });

const refusedRoute = (attack: () => Promise<Response>, status: number) =>
  refused(attack, ({ value, error }) => {
    expect(error).toBeUndefined();
    expect(value!.status).toBe(status);
  });

// ── callers ─────────────────────────────────────────────────────────────────

type Headers_ = Record<string, string>;

function send(route: (req: any) => Promise<Response>, url: string, headers: Headers_, body: Buffer | string) {
  world.headers = headers;
  return route(new Request(url, { method: 'POST', headers, body, duplex: 'half' } as RequestInit));
}

const upload = (headers: Headers_, body: Buffer = Buffer.from('bundle-bytes')) =>
  send(uploadRoute, `http://localhost/api/ext-bundles/upload-proxy?filename=b.tar.zst&size=${body.length}`, { 'content-type': 'application/octet-stream', ...headers }, body);
const finalize = (headers: Headers_, body: Record<string, unknown>) =>
  send(finalizeRoute, 'http://localhost/api/ext-bundles/finalize', { 'content-type': 'application/json', ...headers }, JSON.stringify(body));
const abort = (headers: Headers_, key: string) =>
  send(abortRoute, 'http://localhost/api/ext-bundles/abort', { 'content-type': 'application/json', ...headers }, JSON.stringify({ key }));

const signIn = (userId: string, type: 'internal' | 'client' = 'internal') => {
  world.session = { user: { id: userId, tenant: harness().tenant, email: `${userId}@example.com`, user_type: type } };
};

const form = async (manifest = manifestFor(uniqueName())) => {
  const bytes = await bundle(manifest);
  const data = new FormData();
  data.set('filename', 'b.tar.zst');
  data.set('size', String(bytes.length));
  data.set('file', new File([new Uint8Array(bytes)], 'b.tar.zst'));
  return data;
};

/** Every action, with arguments that would do real work if the action ran. */
const actionAttacks = (tenant: string): [string, () => Promise<unknown>][] => [
  ['extUploadProxy', async () => actions.extUploadProxy(await form())],
  ['extFinalizeUpload', async () => {
    const key = await stage(stagingKey(tenant));
    world.calls.length = 0;
    return actions.extFinalizeUpload({ key });
  }],
  ['extFinalizeUpload (result mode)', async () => actions.extFinalizeUpload({ key: await stage(stagingKey(tenant)), responseMode: 'result' })],
  ['extAbortUpload', async () => actions.extAbortUpload({ key: await stage(stagingKey(tenant)) })],
  ['extGetUploadLimit', async () => actions.extGetUploadLimit()],
];

// ── tests ───────────────────────────────────────────────────────────────────

describe('HTTP routes refuse', () => {
  /** Each route aimed at a target the caller must not be able to touch. */
  const routes: [string, (headers: Headers_) => Promise<() => Promise<Response>>][] = [
    ['upload-proxy', async (headers) => () => upload(headers)],
    ['finalize', async (headers) => {
      const key = await stage(stagingKey(harness().tenant));
      return () => finalize(headers, { key });
    }],
    ['abort', async (headers) => {
      const key = await stage(stagingKey(harness().tenant));
      return () => abort(headers, key);
    }],
  ];

  const identities: [string, () => Headers_, number][] = [
    ['no credentials', () => ({}), 401],
    ['no key with x-alga-admin', () => ({ 'x-alga-admin': 'true' }), 401],
    ['a bogus key with x-alga-admin', () => ({ 'x-api-key': 'bogus', 'x-alga-admin': 'true' }), 401],
    ["a bogus key with x-alga-admin and B's x-tenant-id", () => ({ 'x-api-key': 'bogus', 'x-alga-admin': 'true', 'x-tenant-id': tenantB }), 401],
    ["A's valid key with B's x-tenant-id", () => ({ 'x-api-key': adminKey, 'x-tenant-id': tenantB }), 401],
    ['a key without extension:write', () => ({ 'x-api-key': noWriteKey }), 403],
    ['a key without extension:write plus x-alga-admin', () => ({ 'x-api-key': noWriteKey, 'x-alga-admin': 'true' }), 403],
    ["a client user's key", () => ({ 'x-api-key': clientKey, 'x-alga-admin': 'true' }), 401],
  ];

  for (const [route, target] of routes) {
    for (const [identity, headers, status] of identities) {
      it(`${route}: ${identity}`, async () => {
        const attack = await target(headers());
        world.calls.length = 0;
        await refused(attack, ({ value, error }) => {
          expect(error).toBeUndefined();
          if (identity.startsWith('a client')) expect([401, 403]).toContain(value!.status);
          else expect(value!.status).toBe(status);
        });
      });
    }

    it(`${route}: an admin session cookie with a bogus key`, async () => {
      signIn(adminId);
      const attack = await target({ cookie: 'authjs.session-token=x', 'x-api-key': 'bogus', 'x-alga-admin': 'true' });
      await refusedRoute(attack, 401);
    });

    it(`${route}: EXT_BUNDLES_ALLOW_INSECURE=true does not open it`, async () => {
      vi.stubEnv('EXT_BUNDLES_ALLOW_INSECURE', 'true');
      try {
        await refusedRoute(await target({ 'x-api-key': 'bogus' }), 401);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  }

  it('a forged publish of a legacy-format staged bundle', async () => {
    const key = await stage(legacyKey());
    await refusedRoute(() => finalize({ 'x-api-key': 'bogus', 'x-alga-admin': 'true' }, { key }), 401);
  });

  const forbiddenKeys: [string, () => string][] = [
    ["another tenant's staging key", () => stagingKey(tenantB)],
    ['a traversal key', () => `tenants/${harness().tenant}/_staging/../../${tenantB}/_staging/${crypto.randomUUID()}/bundle.tar.zst`],
    ['a prefixed key', () => `x/${stagingKey(harness().tenant)}`],
    ['a suffixed key', () => `${stagingKey(harness().tenant)}/../bundle.tar.zst`],
    ['a key with a trailing newline', () => `${stagingKey(harness().tenant)}\n`],
    ['a legacy sha256/ staging key', legacyKey],
    ['a canonical key', () => `tenants/${harness().tenant}/extensions/${crypto.randomUUID()}/sha256/${'a'.repeat(64)}/bundle.tar.zst`],
    ['a legacy canonical key', () => `sha256/${'a'.repeat(64)}/bundle.tar.zst`],
  ];

  for (const [label, makeKey] of forbiddenKeys) {
    it(`finalize and abort: ${label}, even for a valid key holder`, async () => {
      const key = await stage(makeKey());
      // x-alga-admin is what used to open these routes; it must change nothing.
      const headers = { 'x-api-key': adminKey, 'x-alga-admin': 'true' };
      await refusedRoute(() => finalize(headers, { key }), 403);
      await refusedRoute(() => abort(headers, key), 403);
      expect(world.objects.has(key)).toBe(true);
    });
  }
});

describe('server actions refuse', () => {
  const anonymous = /not authenticated/i;
  const denied = /permission denied/i;

  for (const [name] of actionAttacks('x')) {
    const attack = (tenant: string) => actionAttacks(tenant).find(([n]) => n === name)![1];

    it(`${name}: no session`, async () => {
      const run = attack(harness().tenant);
      await refusedFromStaged(run, anonymous);
    });

    it(`${name}: no session with B's x-tenant-id`, async () => {
      world.headers = { 'x-tenant-id': tenantB, 'x-alga-admin': 'true' };
      await refusedFromStaged(attack(tenantB), anonymous);
    });

    it(`${name}: a user without extension:write`, async () => {
      signIn(noWriteId);
      world.headers = { 'x-alga-admin': 'true' };
      await refusedFromStaged(attack(harness().tenant), denied);
    });

    it(`${name}: a client user`, async () => {
      signIn(clientId, 'client');
      await refusedFromStaged(attack(harness().tenant), denied);
    });
  }

  it("finalize and abort: an admin of A against B's staging key", async () => {
    signIn(adminId);
    world.headers = { 'x-tenant-id': tenantB };
    const key = await stage(stagingKey(tenantB));
    await refusedAction(() => actions.extFinalizeUpload({ key }), /not permitted/i);
    await refusedAction(() => actions.extFinalizeUpload({ key, responseMode: 'result' }), /not permitted/i);
    await refusedAction(() => actions.extAbortUpload({ key }), /not permitted/i);
    expect(world.objects.has(key)).toBe(true);
  });

  it('exports nothing that runs without a session', async () => {
    const exported = Object.entries(actions).filter(([, value]) => typeof value === 'function') as [string, (arg: unknown) => Promise<unknown>][];
    expect(exported.length).toBeGreaterThan(0);
    const key = await stage(stagingKey(harness().tenant));
    for (const [name, action] of exported) {
      const argument = name === 'extUploadProxy' ? await form() : { key };
      await refused(() => action(argument), ({ error, value }) => {
        expect(error?.name ?? `${name} ran without a session: ${JSON.stringify(value)}`).toBe('AuthenticationError');
      });
    }
  });
});

/** Like refusedAction, for attacks that stage their own target first: staging is not an attacker call. */
async function refusedFromStaged(attack: () => Promise<unknown>, pattern: RegExp) {
  const before = await registryCounts();
  world.calls.length = 0;
  let value: any;
  let error: any;
  try {
    value = await attack();
  } catch (caught) {
    error = caught;
  }
  expect(await registryCounts()).toEqual(before);
  expect(world.calls).toEqual([]);
  const message = error?.message ?? value?.permissionError ?? value?.error?.message;
  expect(message ?? `not refused: ${JSON.stringify(value)}`).toMatch(pattern);
}

describe('the Extensions tier', () => {
  it('blocks publishing through both entry points', async () => {
    world.tierError = Object.assign(new Error('This feature requires the Pro plan or higher.'), {
      name: 'TierAccessError', code: 'TIER_ACCESS_DENIED', statusCode: 403,
    });
    const key = await stage(stagingKey(harness().tenant));
    await refusedRoute(() => upload({ 'x-api-key': adminKey }), 403);
    await refusedRoute(() => finalize({ 'x-api-key': adminKey }, { key }), 403);
    await refusedRoute(() => abort({ 'x-api-key': adminKey }, key), 403);
    signIn(adminId);
    const data = await form();
    await refusedAction(() => actions.extUploadProxy(data), /requires the Pro plan/);
    await refusedAction(() => actions.extFinalizeUpload({ key, responseMode: 'result' }), /requires the Pro plan/);
    await refusedAction(() => actions.extAbortUpload({ key }), /requires the Pro plan/);
  });
});

async function publishOverHttp(headers: Headers_, manifest: string) {
  const uploaded = await upload(headers, await bundle(manifest));
  expect(uploaded.status).toBe(200);
  const key: string = (await uploaded.json()).upload.key;
  const finalized = await finalize(headers, { key, manifestJson: manifest });
  return { key, finalized, body: await finalized.json() };
}

async function expectPublishedUnderA(stagedKey: string, result: any) {
  const { tenant } = harness();
  expect(stagedKey.startsWith(`tenants/${tenant}/_staging/`)).toBe(true);
  expect(result.canonicalKey.startsWith(`tenants/${tenant}/extensions/${result.extension.id}/`)).toBe(true);
  expect(world.objects.has(result.canonicalKey)).toBe(true);
  expect(world.calls.filter((call) => call.key?.includes(tenantB))).toEqual([]);
  const registry = tenantDb(harness().db, '__extension_registry_global__');
  expect(await registry.table('extension_version').where({ id: result.version.id }).first()).toBeTruthy();
  expect(await registry.table('extension_bundle').where({ version_id: result.version.id }).first()).toBeTruthy();
}

describe('permitted publishing', () => {
  it('uploads and finalizes with a key holding extension:write', async () => {
    const { key, finalized, body } = await publishOverHttp({ 'x-api-key': adminKey }, manifestFor(uniqueName()));
    expect(finalized.status).toBe(200);
    await expectPublishedUnderA(key, body);
  });

  it('aborts only the named upload', async () => {
    const other = await stage(stagingKey(harness().tenant));
    const uploaded = await upload({ 'x-api-key': adminKey });
    const key = (await uploaded.json()).upload.key;
    world.calls.length = 0;
    const response = await abort({ 'x-api-key': adminKey }, key);
    expect(response.status).toBe(200);
    expect(world.calls).toEqual([{ op: 'DeleteObjectCommand', key }]);
    expect([...world.objects.keys()]).toEqual([other]);
  });

  it('works for a service principal holding the permission', async () => {
    const principal = await createPrincipal();
    const { key, finalized, body } = await publishOverHttp({ 'x-api-key': principal.apiKey }, manifestFor(uniqueName()));
    expect(finalized.status).toBe(200);
    await expectPublishedUnderA(key, body);
  });

  it('refuses a service principal without the permission', async () => {
    const principal = await createPrincipal({ roleId: harness().emptyRoleId });
    await refusedRoute(() => upload({ 'x-api-key': principal.apiKey }), 403);
  });

  it('keeps the duplicate-version payload', async () => {
    const manifest = manifestFor(uniqueName(), '2.0.0');
    expect((await publishOverHttp({ 'x-api-key': adminKey }, manifest)).finalized.status).toBe(200);
    const again = await publishOverHttp({ 'x-api-key': adminKey }, manifest);
    expect(again.finalized.status).toBe(409);
    expect(again.body).toEqual({
      success: false,
      error: {
        message: 'Version "2.0.0" already exists for this extension. Publish a new version and try again.',
        code: 'EXTENSION_VERSION_ALREADY_EXISTS',
      },
    });
  });

  for (const [label, override] of [['extracted from the bundle', false], ['supplied by the caller', true]] as const) {
    it(`publishes through the actions with the manifest ${label}`, async () => {
      signIn(adminId);
      expect((await actions.extGetUploadLimit()).maxBytes).toBeGreaterThan(0);
      const manifest = manifestFor(uniqueName());
      const uploaded = await actions.extUploadProxy(await form(manifest));
      const result = await actions.extFinalizeUpload({
        key: uploaded.upload.key,
        ...(override ? { manifestJson: manifest } : {}),
        responseMode: 'result',
      });
      expect(result.success).toBe(true);
      await expectPublishedUnderA(uploaded.upload.key, (result as any).data);
    });
  }

  it("stores under A only when an admin of A sends B's x-tenant-id", async () => {
    signIn(adminId);
    world.headers = { 'x-tenant-id': tenantB };
    const uploaded = await actions.extUploadProxy(await form());
    const result = await actions.extFinalizeUpload({ key: uploaded.upload.key, responseMode: 'result' });
    expect(result.success).toBe(true);
    await expectPublishedUnderA(uploaded.upload.key, (result as any).data);
    const other = await actions.extUploadProxy(await form());
    expect((await actions.extAbortUpload({ key: other.upload.key })).status).toBe('deleted');
  });

  it.each([
    ['headObject', 'S3_HEAD_FAILED'],
    ['getObjectStream', 'S3_GET_FAILED'],
    ['CopyObjectCommand', undefined],
  ])('does not return the storage message when %s fails', async (operation) => {
    signIn(adminId);
    const key = await stage(stagingKey(harness().tenant));
    world.failNext[operation] = 'getaddrinfo ENOTFOUND minio.internal.example';
    const result = await actions.extFinalizeUpload({ key, responseMode: 'result' });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain('internal.example');
  });
});
