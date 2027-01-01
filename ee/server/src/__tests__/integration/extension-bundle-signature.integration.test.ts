/**
 * Signature policy against Postgres: a bundle published through the real
 * finalize action is then installed, updated and loaded through every helper
 * that hands out its content hash.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDbConnection } from '@main-test-utils/dbConfig';
import {
  createMemoryS3,
  makeBundle,
  makeKey,
  manifestText,
  sha256Hex,
  signBundleBytes,
  trustEntry,
  writeTrustFile,
} from '../helpers/extensionBundleFixtures';

const require = createRequire(import.meta.url);
const state = vi.hoisted(() => {
  // /api/ext decides at import time whether to use the EE install config.
  process.env.EDITION = 'ee';
  return { s3: null as any, db: null as any, tenant: '', access: null as any, installConfigThrows: false };
});

vi.mock('../../lib/storage/s3-client', async () => {
  const { createMemoryS3 } = await import('../helpers/extensionBundleFixtures');
  state.s3 = createMemoryS3();
  return state.s3.module;
});
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => state.db) }));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => state.db) }));
vi.mock('@/lib/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: state.db, tenant: state.tenant })) }));
vi.mock('@/lib/db/index', () => ({ createTenantKnex: vi.fn(async () => ({ knex: state.db, tenant: state.tenant })) }));
vi.mock('@alga-psa/auth', () => {
  const user = { user_id: 'user-1', user_type: 'internal' };
  const wrap = (action: any) => async (...args: any[]) => action(user, { tenant: state.tenant }, ...args);
  return { withAuth: wrap, withOptionalAuth: wrap, hasPermission: vi.fn(async () => true), getSession: vi.fn(async () => ({ user: { id: 'user-1' } })) };
});
vi.mock('@shared/services/productAccessGuard', () => ({ assertPsaOnlyTenantAccess: vi.fn(async () => undefined) }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({
  getJobRunnerInstance: vi.fn(() => ({ scheduleRecurringJob: vi.fn(), cancelJob: vi.fn() })),
  initializeJobRunner: vi.fn(),
}));
// The CE app reaches the verifier through @enterprise, which tests alias to the CE stub.
vi.mock('@enterprise/lib/extensions/bundles/loadPolicy', () => import('../../lib/extensions/bundles/loadPolicy'));
vi.mock('@enterprise/lib/extensions/installConfig', async () => {
  const real = await import('../../lib/extensions/installConfig');
  return {
    getInstallConfig: async (params: { tenantId: string; extensionId: string }) => {
      if (state.installConfigThrows) throw new Error('install config unavailable');
      return real.getInstallConfig(params);
    },
  };
});
vi.mock('@/lib/api/standaloneProductGuards', () => ({ assertSessionProductAccess: vi.fn(async () => null) }));
vi.mock('server/src/lib/extensions/gateway/auth', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getTenantFromSessionAuth: vi.fn(async () => state.tenant),
  assertAccess: vi.fn(async () => state.access),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: vi.fn(async () => null) }));
vi.mock('server/src/lib/extensions/gateway/executionAudit', () => ({
  startExtensionExecution: vi.fn(async () => 'execution-1'),
  finishExtensionExecution: vi.fn(async () => undefined),
}));

import { NextRequest } from 'next/server';
import { GET as extGateway } from 'server/src/app/api/ext/[extensionId]/[[...path]]/route';
import { resolveVersion, getTenantInstall } from 'server/src/lib/extensions/gateway/registry';
import { extFinalizeUpload } from '../../lib/actions/extBundleActions';
import { getInstallInfo } from '../../lib/actions/extensionDomainActions';
import {
  installExtensionForCurrentTenantV2,
  updateExtensionForCurrentTenantV2,
} from '../../lib/actions/extRegistryV2Actions';
import { lookupByHost, validate } from '../../lib/services/installDomains';
import { handleInternalClientsInstallRequest } from '../../lib/extensions/clientsInternalApi';
import { handleInternalInvoicingInstallRequest } from '../../lib/extensions/invoicingInternalApi';
import { handleInternalServicesInstallRequest } from '../../lib/extensions/servicesInternalApi';
import { getInstallConfig, getInstallConfigByInstallId } from '../../lib/extensions/installConfig';
import { POST as runnerInstallConfig } from '../../app/api/internal/ext-runner/install-config/route';
import { POST as storageRoute } from '../../app/api/internal/ext-storage/install/[installId]/route';
import { POST as schedulerRoute } from '../../app/api/internal/ext-scheduler/install/[installId]/route';

const s3 = () => state.s3 as ReturnType<typeof createMemoryS3>;
const HOOK_TIMEOUT = 600_000;
const HOST = 'signed-ext.example.test';
const publisherKey = makeKey();
const replacementKey = makeKey();
let db: Knex;
let trustFile: string;

interface Published {
  registryId: string;
  versionId: string;
  hash: string;
  canonicalKey: string;
}

async function publish(version: string, key = publisherKey): Promise<Published> {
  const bytes = await makeBundle(manifestText({ version }));
  const staging = `tenants/${state.tenant}/_staging/${uuidv4()}/bundle.tar.zst`;
  s3().set(staging, bytes);
  const result = await extFinalizeUpload({ key: staging, signature: { text: signBundleBytes(key, bytes) } });
  expect(result.contentHash).toBe(sha256Hex(bytes));
  return {
    registryId: result.extension.id,
    versionId: result.version.id,
    hash: `sha256:${result.contentHash}`,
    canonicalKey: result.canonicalKey,
  };
}

async function install(published: Published, version = '1.0.0'): Promise<string> {
  const out = await installExtensionForCurrentTenantV2({ registryId: published.registryId, version });
  await db('tenant_extension_install').where({ tenant_id: state.tenant, id: out.installId }).update({ runner_domain: HOST });
  return out.installId as string;
}

const storage = (installId: string, body: Record<string, unknown>) =>
  storageRoute(
    new Request(`http://x/api/internal/ext-storage/install/${installId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-runner-auth': 'runner-token' },
      body: JSON.stringify({ namespace: 'settings', key: 'greeting', ...body }),
    }) as any,
    { params: Promise.resolve({ installId }) },
  );
const storedRecords = () => db('ext_storage_records').select('value', 'revision');

async function publishUnsigned(): Promise<Published> {
  const bytes = await makeBundle(manifestText());
  const staging = `tenants/${state.tenant}/_staging/${uuidv4()}/bundle.tar.zst`;
  s3().set(staging, bytes);
  const result = await extFinalizeUpload({ key: staging });
  return {
    registryId: result.extension.id,
    versionId: result.version.id,
    hash: `sha256:${result.contentHash}`,
    canonicalKey: result.canonicalKey,
  };
}

const bundleRows = (published: Published) => db('extension_bundle').where({ version_id: published.versionId });
const versionRow = (published: Published) => db('extension_version').where({ id: published.versionId });
const removeKey = () => writeTrustFile(trustEntry('acme', replacementKey));

/** Each tamper leaves the database or trust file in a state the policy must refuse. */
const signatureTampers: Array<[string, (p: Published) => Promise<void>]> = [
  ['a null signature', async (p) => void (await bundleRows(p).update({ signature: null }))],
  ['a tampered signature', async (p) => {
    const [row] = await bundleRows(p).select('signature');
    const signature = JSON.parse(row.signature);
    const bytes = Buffer.from(signature.sig, 'base64');
    bytes[0] ^= 0xff;
    await bundleRows(p).update({ signature: JSON.stringify({ ...signature, sig: bytes.toString('base64') }) });
  }],
  ['a removed key', async () => void vi.stubEnv('SIGNING_TRUST_BUNDLE', removeKey())],
  ['a key bound to another publisher', async () =>
    void vi.stubEnv('SIGNING_TRUST_BUNDLE', writeTrustFile(trustEntry('globex', publisherKey)))],
  ['an unreadable trust file', async () => void vi.stubEnv('SIGNING_TRUST_BUNDLE', '/nonexistent/trust.pem')],
];

const loadHelpers: Array<[string, (p: Published, installId: string) => Promise<string | null | undefined>]> = [
  ['getInstallConfig', async (p) => (await getInstallConfig({ tenantId: state.tenant, extensionId: p.registryId }))?.contentHash],
  ['getInstallConfigByInstallId', async (_p, id) => (await getInstallConfigByInstallId(id))?.contentHash],
  ['lookupByHost', async () => (await lookupByHost(HOST))?.content_hash],
  ['validate', async (p) =>
    (await validate({ tenant: state.tenant, extension: p.registryId, hash: p.hash })).valid ? p.hash : null],
  ['resolveVersion (/api/ext fallback and /ext-ui)', async (p) =>
    (await resolveVersion((await getTenantInstall(state.tenant, p.registryId))!)).content_hash || null],
  ['getInstallInfo (extension pages)', async (p) => (await getInstallInfo(p.registryId))?.content_hash],
];

beforeAll(async () => {
  state.tenant = uuidv4();
  db = await createTestDbConnection();
  state.db = db;
  const migrations = path.resolve(process.cwd(), '..', '..', 'ee', 'server', 'migrations');
  for (const name of [
    '2025080801_create_extension_registry.cjs',
    '2025080802_create_extension_version.cjs',
    '2025080803_create_extension_bundle.cjs',
    '2025080804_create_tenant_extension_install.cjs',
    '20250810140000_align_registry_v2_schema.cjs',
    '20250820120000_add_runner_domain_and_status_to_install.cjs',
    '20251031130000_create_install_config_tables.cjs',
    '20260101120000_create_extension_schedule_tables.cjs',
    '202510081215_create_ext_storage_tables.cjs',
    '20261226230000_scope_extension_registry_entries.cjs',
  ]) {
    await require(path.join(migrations, name)).up(db);
  }
  await db('tenants').insert({ tenant: state.tenant, client_name: 'Signature Co', email: 'sig@example.com' });
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
}, HOOK_TIMEOUT);

beforeEach(async () => {
  s3().reset();
  for (const table of [
    'ext_storage_records',
    'ext_storage_usage',
    'tenant_extension_install_config',
    'tenant_extension_install',
    'extension_api_endpoint',
    'extension_bundle',
    'extension_version',
    'extension_registry',
  ]) {
    await db(table).delete();
  }
  trustFile = writeTrustFile(trustEntry('acme', publisherKey));
  vi.stubEnv('SIGNING_TRUST_BUNDLE', trustFile);
  vi.stubEnv('EXT_DOMAIN_ROOT', '');
  vi.stubEnv('RUNNER_CONFIG_API_TOKEN', 'runner-token');
  vi.stubEnv('RUNNER_STORAGE_API_TOKEN', 'runner-token');
});
afterEach(() => vi.unstubAllEnvs());

describe('a validly signed bundle', () => {
  it('persists the signature, installs, updates and loads everywhere', async () => {
    const v1 = await publish('1.0.0');
    const [row] = await bundleRows(v1).select('signature');
    expect(JSON.parse(row.signature)).toMatchObject({ alg: 'ed25519', keyId: publisherKey.keyId });

    const installId = await install(v1);
    for (const [name, load] of loadHelpers) {
      expect(await load(v1, installId), name).toBe(v1.hash);
    }

    const v2 = await publish('2.0.0');
    await expect(updateExtensionForCurrentTenantV2({ registryId: v1.registryId, version: '2.0.0' }))
      .resolves.toMatchObject({ success: true });
    expect((await getInstallConfigByInstallId(installId))?.contentHash).toBe(v2.hash);
  });
});

describe.each(signatureTampers)('%s', (_label, tamper) => {
  it('refuses install', async () => {
    const published = await publish('1.0.0');
    await tamper(published);

    await expect(install(published)).rejects.toMatchObject({ name: 'BundlePolicyError' });
    expect(await db('tenant_extension_install').select()).toEqual([]);
  });

  it('refuses update and keeps the installed version', async () => {
    const v1 = await publish('1.0.0');
    await install(v1);
    const v2 = await publish('2.0.0');
    await tamper(v2);

    await expect(updateExtensionForCurrentTenantV2({ registryId: v1.registryId, version: '2.0.0' }))
      .rejects.toMatchObject({ name: 'BundlePolicyError' });
    const [row] = await db('tenant_extension_install').select('version_id');
    expect(row.version_id).toBe(v1.versionId);
  });

  it('refuses every load helper', async () => {
    const published = await publish('1.0.0');
    const installId = await install(published);
    await tamper(published);

    for (const [name, load] of loadHelpers) {
      expect((await load(published, installId)) ?? null, name).toBeNull();
    }
  });
});

describe('install and update compare the version row with the signed manifest', () => {
  const edits: Array<[string, Record<string, unknown>]> = [
    ['capabilities', { capabilities: JSON.stringify(['cap:invoice.manual.create']) }],
    ['endpoints', { api_endpoints: JSON.stringify([{ method: 'POST', path: '/things', handler: 'dist/other' }]) }],
    ['ui', { ui: JSON.stringify({ type: 'iframe', entry: 'ui/other.html' }) }],
    ['runtime', { runtime: 'wasm-js@2' }],
    ['main_entry', { main_entry: 'ui/other.html' }],
  ];

  it.each(edits)('refuses install when %s was edited', async (_field, edit) => {
    const published = await publish('1.0.0');
    await versionRow(published).update(edit);

    await expect(install(published)).rejects.toMatchObject({ code: 'MANIFEST_MISMATCH' });
    expect(await db('tenant_extension_install').select()).toEqual([]);
  });

  it.each(edits)('refuses update when %s was edited', async (_field, edit) => {
    const v1 = await publish('1.0.0');
    await install(v1);
    const v2 = await publish('2.0.0');
    await versionRow(v2).update(edit);

    await expect(updateExtensionForCurrentTenantV2({ registryId: v1.registryId, version: '2.0.0' }))
      .rejects.toMatchObject({ code: 'MANIFEST_MISMATCH' });
  });

  it('refuses install when the canonical bundle is missing', async () => {
    const published = await publish('1.0.0');
    s3().objects.delete(published.canonicalKey);
    await expect(installExtensionForCurrentTenantV2({ registryId: published.registryId, version: '1.0.0' }))
      .resolves.toMatchObject({ success: false, code: 'EXTENSION_BUNDLE_NOT_AVAILABLE' });
    expect(await db('tenant_extension_install').select()).toEqual([]);
    expect(await db('tenant_extension_install_config').select()).toEqual([]);
  });

  it('refuses install when the canonical bytes are not the signed ones', async () => {
    const published = await publish('1.0.0');
    s3().set(published.canonicalKey, await makeBundle(manifestText({ capabilities: [] })));
    await expect(install(published)).rejects.toMatchObject({ code: 'HASH_MISMATCH' });
  });
});

describe('a refused extension cannot act', () => {
  const runnerRequest = (url: string, body: unknown) =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-runner-auth': 'runner-token' },
      body: JSON.stringify(body),
    }) as any;

  it('gets no secrets or capabilities from the runner and no internal API access', async () => {
    const published = await publish('1.0.0');
    const installId = await install(published);
    vi.stubEnv('SIGNING_TRUST_BUNDLE', removeKey());

    const config = await runnerInstallConfig(
      runnerRequest('http://x/api/internal/ext-runner/install-config', { tenantId: state.tenant, extensionId: published.registryId }),
    );
    expect(await config.json()).toMatchObject({ contentHash: null, bundleRefused: true, providers: [], secretEnvelope: null });

    const headers = new Headers({ 'x-runner-auth': 'runner-token' });
    for (const [handler, operation] of [
      [handleInternalClientsInstallRequest, 'list'],
      [handleInternalServicesInstallRequest, 'list'],
      [handleInternalInvoicingInstallRequest, 'createManualInvoice'],
    ] as const) {
      const response = await handler({ installId, headers, body: { operation } });
      expect(response, handler.name).toMatchObject({ status: 404 });
    }

    const scheduler = await schedulerRoute(
      runnerRequest(`http://x/api/internal/ext-scheduler/install/${installId}`, { operation: 'list' }),
      { params: Promise.resolve({ installId }) } as any,
    );
    expect(scheduler.status).toBe(404);
  });

  it('can neither read nor write its stored data', async () => {
    const installId = await install(await publish('1.0.0'));
    expect((await storage(installId, { operation: 'put', value: 'hello' })).status).toBe(200);
    const read = await storage(installId, { operation: 'get' });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ value: 'hello' });
    const before = await storedRecords();

    vi.stubEnv('SIGNING_TRUST_BUNDLE', removeKey());

    expect((await storage(installId, { operation: 'get' })).status).toBe(404);
    expect((await storage(installId, { operation: 'put', value: 'changed' })).status).toBe(404);
    expect(await storedRecords()).toEqual(before);
  });
});

describe('/api/ext install context', () => {
  const runner = vi.fn(async (_url: any, _init?: any) =>
    new Response(JSON.stringify({ status: 200, body_b64: Buffer.from('ran').toString('base64') }), { status: 200 }));

  beforeEach(() => {
    runner.mockClear();
    vi.stubGlobal('fetch', runner);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    state.installConfigThrows = false;
  });

  async function call(published: Published, installId: string) {
    state.access = {
      tenantId: state.tenant, registryId: published.registryId, installId, versionId: published.versionId,
      endpoint: { method: 'GET', path: '/things' }, principal: { kind: 'msp', userId: 'user-1' },
    };
    return extGateway(new NextRequest(`https://x.test/api/ext/${published.registryId}/things`), {
      params: Promise.resolve({ extensionId: published.registryId, path: ['things'] }),
    } as any);
  }

  it.each([
    ['the EE install config', false],
    ['the registry fallback, when the EE call throws', true],
  ])('runs a trusted bundle and refuses an untrusted one through %s', async (_label, throws) => {
    const published = await publish('1.0.0');
    const installId = await install(published);
    state.installConfigThrows = throws;

    expect((await call(published, installId)).status).toBe(200);
    expect(JSON.parse(runner.mock.calls[0][1].body).context.content_hash).toBe(published.hash);

    runner.mockClear();
    vi.stubEnv('SIGNING_TRUST_BUNDLE', removeKey());
    expect((await call(published, installId)).status).toBe(404);
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('with no policy configured', () => {
  it('installs and loads an unsigned bundle, without reading its bytes at install', async () => {
    vi.stubEnv('SIGNING_TRUST_BUNDLE', '');
    const published = await publishUnsigned();
    s3().set(published.canonicalKey, Buffer.from('not the published bytes'));

    const installId = await install(published);
    for (const [name, load] of loadHelpers) {
      expect(await load(published, installId), name).toBe(published.hash);
    }
    expect((await getInstallConfigByInstallId(installId))).not.toHaveProperty('bundleRefused');
  });

  it('keeps storage working for an unsigned install, with or without a bundle row', async () => {
    vi.stubEnv('SIGNING_TRUST_BUNDLE', '');
    const published = await publishUnsigned();
    const installId = await install(published);

    expect((await storage(installId, { operation: 'put', value: 'hello' })).status).toBe(200);
    await bundleRows(published).delete();
    expect((await storage(installId, { operation: 'get' })).status).toBe(200);
  });
});
