import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import knexFactory from 'knex';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '@main-test-utils/eeMigrations';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const actorUserId = '79b69f1c-6478-4e26-992f-deaff7845448';

const state = vi.hoisted(() => ({
  knex: vi.fn(), tenant: '', secrets: new Map<string, string>(),
  get: vi.fn(), set: vi.fn(), delete: vi.fn(),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: state.get, setTenantSecret: state.set, deleteTenantSecret: state.delete,
  }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: state.knex }));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: await state.knex(), tenant: state.tenant }) }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (callback: Function) => (...args: unknown[]) =>
    callback({ user_id: actorUserId, user_type: 'internal' }, { tenant: state.tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('server/src/lib/db', () => ({ createTenantKnex: async () => ({ knex: await state.knex(), tenant: state.tenant }) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('../../app/api/integrations/hudu/_guards', () => ({
  requireHuduUiFlagEnabled: async () => ({ tenantId: state.tenant }),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));
vi.mock('server/src/lib/eventBus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/rmmAlertPollingHandlers', () => ({ reconcileRmmPollingSchedules: vi.fn() }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));

import { isAllowedOutboundAddress } from '@alga-psa/core/net/safeFetch';
import { tenantDb } from '@alga-psa/db';
import {
  addUniFiCredential, saveUniFiConfiguration, updateUniFiCredential, replaceUniFiCredentialKey, testUniFiConnection,
} from '../../lib/actions/integrations/uniFiActions';
import {
  credentialApiKeySecretName, credentialEnvelopeName, credentialLocalUrlSecretName, insertCredential,
  LEGACY_API_KEY_SECRET, LEGACY_CREDENTIAL_ID, LEGACY_LOCAL_BASE_URL_SECRET, readCredentialSecrets,
} from '../../lib/integrations/unifi/credentials/credentialStore';
import { DESTINATION_CHANGE_NEEDS_KEY } from '../../lib/integrations/unifi/credentials/destinationBinding';
import { addCredential, listCredentialViews, removeCredential, replaceCredentialKey, updateCredential } from '../../lib/integrations/unifi/credentials/credentialService';
import { createUniFiClient, UNIFI_HTTPS_REQUIRED, UniFiApiClient } from '../../lib/integrations/unifi/unifiApiClient';
import { runUniFiFullSync } from '../../lib/integrations/unifi/sync/syncEngine';
import { createUniFiAlertFetcher } from '../../lib/integrations/unifi/alerts/reconciliationFetcher';
import { GET as getHuduConnectionRoute } from '../../app/api/integrations/hudu/route';
import { connectHudu, getHuduConnectionStatus, testHuduConnection } from '../../lib/actions/integrations/huduActions';
import { clearHuduCompanyMapping, getHuduCompanyMappings, setHuduCompanyMapping } from '../../lib/actions/integrations/huduMappingActions';
import { createAssetTypeFromHuduLayout, setHuduAssetLayoutMap } from '../../lib/actions/integrations/huduLayoutMapActions';
import { setHuduContactSync } from '../../lib/actions/integrations/huduContactSyncActions';
import { clearHuduAssetMapping, getHuduAssetMappings, setHuduAssetMapping } from '../../lib/actions/integrations/huduAssetMappingActions';
import { getHuduAssetMappingRows, setHuduAssetMappingRow } from '../../lib/integrations/hudu/assetMapping';
import { createHuduClient } from '../../lib/integrations/hudu/huduClient';
import { connectHuduIntegration, getHuduIntegration, mergeHuduSettings, setHuduSyncRunState, touchHuduIntegrationLastSynced } from '../../lib/integrations/hudu/huduIntegrationRepository';
import * as huduIntegrationRepository from '../../lib/integrations/hudu/huduIntegrationRepository';
import * as huduAssetSync from '../../lib/integrations/hudu/assetSyncCore';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { importHuduAsset, importAllUnmatchedHuduAssets } from '../../lib/actions/integrations/huduAssetImportActions';
import * as assetMappings from '../../lib/integrations/hudu/assetMapping';
import * as huduData from '../../lib/integrations/hudu/huduDataCore';
import { fetchHuduCompanyAssets } from '../../lib/integrations/hudu/huduDataCore';
import { runHuduTenantSync } from '../../lib/integrations/hudu/tenantSync';
import { resolveHuduCompanyIdForClient, setHuduCompanyMappingRow } from '../../lib/integrations/hudu/companyMapping';
import { clearHuduReferenceCacheForTenant, getHuduReferenceCacheSize } from '../../lib/integrations/hudu/referenceData';
import { HUDU_SECRET_KEYS, resolveHuduCredentials } from '../../lib/integrations/hudu/secrets';

let db: Knex;
let mergedMigrations: string | undefined;
let trx: Knex.Transaction;
let integrationId: string;
let otherTenant: string;
let otherIntegrationId: string;
let ca: string;
let tlsKey: Buffer;
const lanIp = Object.values(networkInterfaces()).flat().find((entry) =>
  entry?.family === 'IPv4' && isAllowedOutboundAddress(entry.address, true) && !isAllowedOutboundAddress(entry.address)
)?.address;
const originalUrl = 'https://192.168.1.15';
const otherUrl = 'https://192.168.1.16';
const originalKey = 'fixture-unifi-original';
const otherKey = 'fixture-unifi-replacement';
const recordFetch = vi.fn<typeof fetch>();

function insertSecret(tenant: string, name: string, value: string) {
  state.secrets.set(`${tenant}:${name}`, value);
}

function readSecret(tenant: string, name: string) {
  return state.secrets.get(`${tenant}:${name}`);
}

const clientFactory = (options: ConstructorParameters<typeof UniFiApiClient>[0]) =>
  new UniFiApiClient({ ...options, fetchImpl: recordFetch });

async function addLocal() {
  return addCredential(trx, state.tenant, {
    integrationId, label: 'Controller', mode: 'local', localBaseUrl: originalUrl, apiKey: originalKey, controllerCa: ca, clientFactory,
  });
}

beforeAll(async () => {
  if (process.env.OUTBOUND_TEST_DB_NAME) {
    const path = join(import.meta.dirname, '../../../../../secrets/postgres_password');
    let password = process.env.OUTBOUND_TEST_DB_PASSWORD ?? process.env.DB_PASSWORD_ADMIN;
    if (!password || password.startsWith('/')) password = readFileSync(path, 'utf8').trim();
    db = knexFactory({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password,
        database: process.env.OUTBOUND_TEST_DB_NAME,
      },
    });
  } else {
    mergedMigrations = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName: 'outbound_credential_binding_ee_test', migrationsDir: mergedMigrations, runSeeds: false,
    });
  }
  for (const table of ['unifi_credentials', 'unifi_console_routes', 'hudu_integrations']) {
    expect(await db.schema.hasTable(table), `Migrated table ${table}`).toBe(true);
  }

  const dir = mkdtempSync(join(tmpdir(), 'alga-outbound-db-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=fixture',
        '-addext', `subjectAltName=IP:${lanIp ?? '10.0.0.5'}`, '-out', join(dir, 'ca.pem'), '-keyout', join(dir, 'key.pem')], { stdio: 'ignore' });
    ca = readFileSync(join(dir, 'ca.pem'), 'utf8').trim();
    tlsKey = readFileSync(join(dir, 'key.pem'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  state.secrets.clear();
  state.get.mockImplementation(async (tenant, name) => readSecret(tenant, name));
  state.set.mockImplementation(async (tenant, name, value) => insertSecret(tenant, name, value));
  state.delete.mockImplementation(async (tenant, name) => { state.secrets.delete(`${tenant}:${name}`); });
  recordFetch.mockImplementation(async () => Response.json({ data: [], totalCount: 0 }));
  vi.stubGlobal('fetch', recordFetch);
  // Site Manager requests use the recording fetch. Use a public-classified literal
  // so the real transport policy needs neither a DNS fixture nor a simulator exception.
  vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', 'http://8.8.4.4:65535');
  trx = await db.transaction();
  state.knex.mockResolvedValue(trx);
  state.tenant = randomUUID();
  otherTenant = randomUUID();
  integrationId = randomUUID();
  otherIntegrationId = randomUUID();
  for (const [tenant, id] of [[state.tenant, integrationId], [otherTenant, otherIntegrationId]]) {
    await trx('tenants').insert({ tenant, client_name: 'Fixture MSP', email: `${tenant}@example.test` });
    await tenantDb(trx, tenant).table('rmm_integrations').insert({
      tenant, integration_id: id, provider: 'unifi', settings: { connectionMode: 'local' }, is_active: true,
    });
  }
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await trx?.rollback();
});
afterAll(async () => {
  await db?.destroy();
  if (mergedMigrations) rmSync(mergedMigrations, { recursive: true, force: true });
});

describe('outbound credential lifecycle on migrated Postgres', () => {
  it('tests a fresh UniFi candidate before an integration exists', async () => {
    await tenantDb(trx, state.tenant).table('rmm_integrations').where({ integration_id: integrationId }).delete();
    const candidate = { connectionMode: 'local' as const, localBaseUrl: originalUrl };

    expect(await testUniFiConnection(candidate)).toEqual({ success: false, error: 'A UniFi API key is required.' });
    expect(recordFetch).not.toHaveBeenCalled();
    expect(await testUniFiConnection({ ...candidate, apiKey: originalKey })).toEqual({ success: true });
    expect(recordFetch).toHaveBeenCalledOnce();
    const [url, init] = recordFetch.mock.calls[0];
    expect(String(url)).toBe(originalUrl + '/proxy/network/integration/v1/sites?offset=0&limit=1');
    expect(new Headers(init?.headers).get('x-api-key')).toBe(originalKey);
    expect(state.set).not.toHaveBeenCalled();
    expect(await tenantDb(trx, state.tenant).table('rmm_integrations').where({ provider: 'unifi' }).first()).toBeUndefined();
  });

  it('T003/T021 persists one credential envelope, round-trips trust settings, and isolates two tenants', async () => {
    const credential = await addLocal();
    expect(state.set).toHaveBeenCalledTimes(1);
    expect(await readCredentialSecrets(trx, state.tenant, credential)).toMatchObject({
      mode: 'local', localBaseUrl: originalUrl, controllerCa: ca, apiKey: originalKey,
    });
    const name = credentialEnvelopeName(credential.credentialId);
    expect(readSecret(otherTenant, name)).toBeUndefined();
    expect(await listCredentialViews(trx, otherTenant, integrationId)).toMatchObject({ credentials: [] });
    const view = (await listCredentialViews(trx, state.tenant, integrationId)).credentials[0];
    expect(view.controllerCa).toBe(ca);
    expect(view).not.toHaveProperty('apiKey');
    expect(await listCredentialViews(trx, otherTenant, otherIntegrationId)).toMatchObject({ credentials: [] });

    expect(() => new UniFiApiClient({ apiKey: originalKey, mode: 'local', localBaseUrl: originalUrl, controllerCa: 'x'.repeat(16385) }))
      .toThrow(/16 KiB/);
    await expect(updateCredential(trx, state.tenant, {
      integrationId, credentialId: credential.credentialId, controllerCa: '',
    })).rejects.toThrow(DESTINATION_CHANGE_NEEDS_KEY);
    await expect(replaceCredentialKey(trx, state.tenant, {
      integrationId, credentialId: credential.credentialId, controllerCa: '', apiKey: '',
    })).rejects.toThrow(DESTINATION_CHANGE_NEEDS_KEY);
    await expect(replaceCredentialKey(trx, state.tenant, {
      integrationId, credentialId: credential.credentialId, controllerCa: 'invalid PEM', apiKey: otherKey,
    })).rejects.toThrow(/PEM/);

    await replaceCredentialKey(trx, state.tenant, {
      integrationId, credentialId: credential.credentialId, localBaseUrl: otherUrl, controllerCa: '', apiKey: otherKey, clientFactory,
    });
    await updateCredential(trx, state.tenant, {
      integrationId, credentialId: credential.credentialId, label: 'Renamed', controllerCa: ca, apiKey: otherKey, clientFactory,
    });
    expect(await readCredentialSecrets(trx, state.tenant, credential)).toMatchObject({ apiKey: otherKey, localBaseUrl: otherUrl, controllerCa: ca });
    expect((await listCredentialViews(trx, state.tenant, integrationId)).credentials[0].label).toBe('Renamed');
    await expect(readCredentialSecrets(trx, state.tenant, { ...credential, mode: 'site_manager' })).rejects.toThrow(/unavailable/i);
    await removeCredential(trx, state.tenant, { integrationId, credentialId: credential.credentialId, confirm: true });
    expect(readSecret(state.tenant, name)).toBeUndefined();
  });

  it('T001/T022 rejects draft changes at the actions, then sync and polling use the original committed destination', async () => {
    const credential = await addLocal();
    const credentialId = credential.credentialId;
    const clientId = randomUUID();
    await tenantDb(trx, state.tenant).table('clients').insert({ tenant: state.tenant, client_id: clientId, client_name: 'Fixture customer' });
    await tenantDb(trx, state.tenant).table('rmm_organization_mappings').insert({
      tenant: state.tenant, integration_id: integrationId, client_id: clientId, external_organization_id: 'local:fixture-site', external_organization_name: 'Fixture site',
    });
    recordFetch.mockClear();

    for (const change of [
      { localBaseUrl: otherUrl, connectionMode: 'local' as const },
      { connectionMode: 'site_manager' as const },
      { controllerCa: '', connectionMode: 'local' as const },
    ]) {
      const payload = { apiKey: ' ', ...change };
      for (const request of [
        () => saveUniFiConfiguration(payload),
        () => updateUniFiCredential({ credentialId, ...payload }),
        () => replaceUniFiCredentialKey({ credentialId, ...payload }),
        () => testUniFiConnection({ credentialId, ...payload }),
      ]) {
        expect(await request()).toEqual({ success: false, error: DESTINATION_CHANGE_NEEDS_KEY });
      }
    }
    expect(recordFetch).not.toHaveBeenCalled();

    const fleet = await createUniFiClient(state.tenant, 'local');
    expect(await runUniFiFullSync({ tenant: state.tenant, integrationId }, {
      knex: trx, client: fleet, publishEvent: async () => undefined,
    })).toMatchObject({ success: true });
    expect(recordFetch).toHaveBeenCalledOnce();
    const alertFetcher = createUniFiAlertFetcher();
    await alertFetcher.fetchActiveAlerts({ tenantId: state.tenant, integrationId });
    expect(recordFetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of recordFetch.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/192\.168\.1\.15\/proxy\/network\/integration\/v1\/sites\/fixture-site\/devices/);
      expect(new Headers(init?.headers).get('x-api-key')).toBe(originalKey);
      // The actual request dispatcher is installed on the fleet's default child.
      expect(init).toHaveProperty('dispatcher');
    }
  });

  it('T022 uses the committed certificate when the fleet builds a real TLS child', async () => {
    expect(lanIp, 'A private LAN fixture address is required').toBeDefined();
    const received = vi.fn();
    const server = httpsServer({ key: tlsKey, cert: ca }, (request, response) => {
      received(request.headers['x-api-key'], request.url);
      response.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve, reject) => server.listen(0, lanIp!, resolve).once('error', reject));
    try {
      const localBaseUrl = `https://${lanIp}:${(server.address() as AddressInfo).port}`;
      await addCredential(trx, state.tenant, {
        integrationId, label: 'TLS controller', mode: 'local', localBaseUrl, apiKey: originalKey, controllerCa: ca, clientFactory,
      });
      vi.unstubAllGlobals();
      const fleet = await createUniFiClient(state.tenant, 'local');
      await fleet.listSitesForHost({ hostId: 'local', name: 'Local' });
      expect(received).toHaveBeenCalledExactlyOnceWith(originalKey, '/proxy/network/integration/v1/sites?offset=0&limit=200');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  it('T002 leaves the old tuple committed when replacement publication fails', async () => {
    const credential = await addLocal();
    let splitWrites = 0;
    state.set.mockImplementation(async (tenant, name, value) => {
      if (name === credentialEnvelopeName(credential.credentialId) || ++splitWrites === 2) throw new Error('interrupted write');
      insertSecret(tenant, name, value);
    });
    await expect(replaceCredentialKey(trx, state.tenant, {
      integrationId, credentialId: credential.credentialId, apiKey: otherKey, localBaseUrl: otherUrl, clientFactory,
    })).rejects.toThrow(/interrupted/);
    expect(await readCredentialSecrets(trx, state.tenant, credential)).toMatchObject({ apiKey: originalKey, localBaseUrl: originalUrl });
    recordFetch.mockClear();
    const fleet = await createUniFiClient(state.tenant, 'local');
    await fleet.listSitesForHost({ hostId: 'local', name: 'Local' });
    const [url, init] = recordFetch.mock.calls[0];
    expect(new URL(String(url)).origin).toBe(originalUrl);
    expect(new Headers(init?.headers).get('x-api-key')).toBe(originalKey);
  });

  it('T003/T019 migrates named and unnamed split secrets, preserving the envelope through cleanup failures', async () => {
    const named = await insertCredential(trx, state.tenant, { integrationId, label: 'Named', mode: 'local', localHostId: 'local' });
    const keyName = credentialApiKeySecretName(named.credentialId);
    const urlName = credentialLocalUrlSecretName(named.credentialId);
    insertSecret(state.tenant, keyName, originalKey);
    insertSecret(state.tenant, urlName, originalUrl);
    state.set.mockRejectedValueOnce(new Error('interrupted write'));
    await expect(readCredentialSecrets(trx, state.tenant, named)).rejects.toThrow(/unavailable/i);
    expect(state.delete).not.toHaveBeenCalled();
    expect(readSecret(state.tenant, keyName)).toBe(originalKey);
    expect(readSecret(state.tenant, urlName)).toBe(originalUrl);
    expect(readSecret(state.tenant, credentialEnvelopeName(named.credentialId))).toBeUndefined();

    state.delete.mockRejectedValueOnce(new Error('cleanup failed'));
    expect(await readCredentialSecrets(trx, state.tenant, named)).toMatchObject({ apiKey: originalKey, localBaseUrl: originalUrl });
    expect(state.delete.mock.invocationCallOrder[0]).toBeGreaterThan(state.set.mock.invocationCallOrder[1]);
    expect(readSecret(state.tenant, keyName)).toBe(originalKey);
    expect(await readCredentialSecrets(trx, state.tenant, named)).toMatchObject({ apiKey: originalKey, localBaseUrl: originalUrl });

    const ambiguous = await insertCredential(trx, state.tenant, {
      integrationId, label: 'Conflicting copies', mode: 'local', localHostId: 'local-2',
    });
    insertSecret(state.tenant, credentialApiKeySecretName(ambiguous.credentialId), originalKey);
    insertSecret(state.tenant, credentialLocalUrlSecretName(ambiguous.credentialId), originalUrl);
    insertSecret(state.tenant, LEGACY_API_KEY_SECRET, otherKey);
    insertSecret(state.tenant, LEGACY_LOCAL_BASE_URL_SECRET, otherUrl);
    await expect(readCredentialSecrets(trx, state.tenant, { ...ambiguous, adoptsLegacySecret: true }))
      .rejects.toThrow(/unavailable/i);
    expect(readSecret(state.tenant, credentialEnvelopeName(ambiguous.credentialId))).toBeUndefined();

    insertSecret(otherTenant, LEGACY_API_KEY_SECRET, otherKey);
    insertSecret(otherTenant, LEGACY_LOCAL_BASE_URL_SECRET, otherUrl);
    const synthetic = { ...named, integrationId: otherIntegrationId, credentialId: LEGACY_CREDENTIAL_ID };
    expect(await readCredentialSecrets(trx, otherTenant, synthetic)).toMatchObject({ apiKey: otherKey, localBaseUrl: otherUrl });
    const adopted = await insertCredential(trx, otherTenant, {
      integrationId: otherIntegrationId, label: 'Adopted', mode: 'local', localHostId: 'local',
    });
    expect(await readCredentialSecrets(trx, otherTenant, { ...adopted, adoptsLegacySecret: true }))
      .toMatchObject({ apiKey: otherKey, localBaseUrl: otherUrl });
    expect(readSecret(otherTenant, credentialEnvelopeName(LEGACY_CREDENTIAL_ID))).toBeUndefined();
  });

  it('T012/T019/T022 never constructs a usable child for legacy HTTP, incomplete credentials, or a mode mismatch', async () => {
    const credential = await insertCredential(trx, state.tenant, { integrationId, label: 'Legacy', mode: 'local', localHostId: 'local' });
    const keyName = credentialApiKeySecretName(credential.credentialId);
    const urlName = credentialLocalUrlSecretName(credential.credentialId);
    insertSecret(state.tenant, keyName, originalKey);
    for (const kind of ['half', 'http', 'mismatch']) {
      if (kind === 'http') insertSecret(state.tenant, urlName, 'http://192.168.1.15');
      if (kind === 'mismatch') insertSecret(state.tenant, credentialEnvelopeName(credential.credentialId), JSON.stringify({
        version: 1, apiKey: originalKey, mode: 'site_manager', localBaseUrl: null, siteManagerBaseUrl: process.env.UNIFI_SITE_MANAGER_BASE_URL,
      }));
      const fleet = await createUniFiClient(state.tenant, 'local');
      await expect(fleet.listSitesForHost({ hostId: 'local', name: 'Legacy' })).rejects.toMatchObject({ kind: 'credential_unavailable' });
      if (kind === 'http') {
        expect((await listCredentialViews(trx, state.tenant, integrationId)).credentials[0]).toMatchObject({
          lastError: UNIFI_HTTPS_REQUIRED, status: 'reconnect_required',
        });
        expect(readSecret(state.tenant, urlName)).toBe('http://192.168.1.15');
      }
    }
    expect(recordFetch).not.toHaveBeenCalled();
  });

  it('T017 ignores tenant Site Manager URLs on action payloads and rejects overrides in committed secrets', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const tenantClientFactory = vi.fn();
    const attempts = {
      localBaseUrl: otherUrl, siteManagerBaseUrl: otherUrl, connectionMode: 'site_manager' as const,
      clientFactory: tenantClientFactory,
    };
    const added = await addUniFiCredential({ ...attempts, label: 'Cloud', apiKey: originalKey });
    expect(added.success).toBe(true);
    if (!('credentialId' in added) || !added.credentialId) throw new Error('Fixture credential was not added.');
    const credentialId = added.credentialId;
    expect(await replaceUniFiCredentialKey({ ...attempts, credentialId, apiKey: otherKey })).toMatchObject({ success: true });
    expect(await updateUniFiCredential({ ...attempts, credentialId, apiKey: originalKey })).toMatchObject({ success: true });
    expect(await testUniFiConnection({ ...attempts, credentialId })).toMatchObject({ success: true });
    expect(recordFetch).toHaveBeenCalledTimes(4);
    expect(tenantClientFactory).not.toHaveBeenCalled();
    for (const [url] of recordFetch.mock.calls) {
      expect(String(url)).toBe('http://8.8.4.4:65535/v1/hosts?pageSize=1');
    }

    recordFetch.mockClear();
    const name = credentialEnvelopeName(credentialId);
    const previous = JSON.parse(readSecret(state.tenant, name)!);
    for (const patch of [{ localBaseUrl: otherUrl }, { siteManagerBaseUrl: otherUrl }, { controllerCa: ca }]) {
      insertSecret(state.tenant, name, JSON.stringify({ ...previous, ...patch }));
      const client = await createUniFiClient(state.tenant);
      await expect(client.listConsoles()).rejects.toMatchObject({ kind: 'credential_unavailable' });
    }
    state.secrets.delete(`${state.tenant}:${name}`);
    insertSecret(state.tenant, credentialApiKeySecretName(credentialId), originalKey);
    insertSecret(state.tenant, credentialLocalUrlSecretName(credentialId), otherUrl);
    await expect((await createUniFiClient(state.tenant)).listConsoles()).rejects.toMatchObject({ kind: 'credential_unavailable' });
    expect(recordFetch).not.toHaveBeenCalled();
  });

  it('keeps the Hudu API path stable through a connect and envelope reload', async () => {
    vi.stubEnv('HUDU_ALLOW_INSECURE_URL', 'true');
    const received = vi.fn();
    const server = httpServer((request, response) => {
      received(request.url, request.headers['x-api-key']);
      response.end(JSON.stringify({ companies: [], asset_passwords: [] }));
    });
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tenant`;
      for (const suffix of ['/api/api/v1', '/api/v1/api/v1', '/api//api/v1']) {
        expect(await connectHudu({ baseUrl: baseUrl + suffix, apiKey: originalKey })).toMatchObject({ success: false });
      }
      expect(received).not.toHaveBeenCalled();
      expect(state.set).not.toHaveBeenCalled();

      expect(await connectHudu({ baseUrl: baseUrl + '/api/v1/', apiKey: originalKey }))
        .toMatchObject({ success: true, data: { baseUrl } });
      expect(JSON.parse(readSecret(state.tenant, HUDU_SECRET_KEYS.envelope)!))
        .toEqual({ version: 1, apiKey: originalKey, baseUrl, connectedAt: expect.any(String) });
      expect(await (await createHuduClient(state.tenant)).getCompanies()).toEqual([]);
      expect(received.mock.calls).toEqual([
        ['/tenant/api/v1/companies?page=1', originalKey],
        ['/tenant/api/v1/asset_passwords?page=1', originalKey],
        ['/tenant/api/v1/companies?page=1', originalKey],
      ]);
      received.mockClear();
      expect(await connectHudu({ baseUrl: baseUrl + '/api/api/v1' })).toMatchObject({ success: false });
      expect(received).not.toHaveBeenCalled();
      expect(state.set).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  it.each([
    { outcome: 'success', runReplacement: false },
    { outcome: 'failure', runReplacement: false },
    { outcome: 'success', runReplacement: true },
  ])('keeps replacement sync state after an obsolete $outcome (replacement ran: $runReplacement)', async ({
    outcome, runReplacement,
  }) => {
    vi.stubEnv('HUDU_ALLOW_INSECURE_URL', 'true');
    const enteredAssets = Promise.withResolvers<void>();
    const resumeAssets = Promise.withResolvers<void>();
    const server = httpServer(async (request, response) => {
      if (request.url?.startsWith('/instance-a/api/v1/assets')) {
        enteredAssets.resolve();
        await resumeAssets.promise;
      }
      response.end(JSON.stringify({ companies: [], assets: [], asset_passwords: [] }));
    });
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Separate committed transactions let the replacement and old run use
    // independent PostgreSQL connections, with real visibility and locking.
    const tenant = randomUUID();
    state.tenant = tenant;
    state.knex.mockResolvedValue(db);
    const clientId = randomUUID();
    const runSync = () => runHuduTenantSync(tenant, { importNew: false, actorUserId: randomUUID() });
    let oldRun: ReturnType<typeof runSync> | undefined;
    const failure = new Error('Fixture asset sync phase failed');
    const phase = outcome === 'failure'
      ? vi.spyOn(huduAssetSync, 'syncHuduClientAssetsCore').mockImplementationOnce(async () => {
          enteredAssets.resolve();
          await resumeAssets.promise;
          throw failure;
        })
      : undefined;
    const persistState = vi.spyOn(huduIntegrationRepository, 'setHuduSyncRunState');
    try {
      await db('tenants').insert({ tenant, client_name: 'Fixture MSP', email: `${tenant}@example.test` });
      expect(await connectHudu({ baseUrl: origin + '/instance-a', apiKey: originalKey }))
        .toMatchObject({ success: true });
      expect(await setHuduCompanyMappingRow(db, tenant, { clientId, huduCompanyId: 7 }))
        .toMatchObject({ ok: true });

      oldRun = runSync();
      const oldResult = oldRun.then((summary) => ({ summary }), (error: Error) => ({ error }));
      await Promise.race([
        enteredAssets.promise,
        oldResult.then(() => { throw new Error('Original sync ended before reaching the asset phase'); }),
      ]);
      expect(await getHuduIntegration(db, tenant)).toMatchObject({ sync_status: 'syncing' });

      expect(await connectHudu({ baseUrl: origin + '/instance-b', apiKey: otherKey }))
        .toMatchObject({ success: true, data: { instanceChanged: true } });
      expect(await getHuduIntegration(db, tenant)).toMatchObject({
        sync_status: 'idle', sync_error: null, last_full_sync_at: null, last_synced_at: null,
      });
      expect((await getHuduIntegration(db, tenant))?.settings).not.toHaveProperty('last_sync');
      if (runReplacement) {
        await expect(runSync()).resolves.toMatchObject({ clients: 0, errors: [] });
      }
      const replacementState = await getHuduIntegration(db, tenant);
      persistState.mockClear();

      resumeAssets.resolve();
      const result = await oldResult;
      expect(persistState).toHaveBeenCalledTimes(1);
      expect(persistState.mock.calls[0][2]).toMatchObject(outcome === 'failure'
        ? { status: 'error', error: failure.message, summary: { errors: [failure.message] } }
        : { status: 'completed', error: expect.stringMatching(/connection changed/i) });
      expect(await persistState.mock.results[0].value).toBe(false);
      expect(await getHuduIntegration(db, tenant)).toEqual(replacementState);
      expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/connection changed/i) }) });

      const fresh = await runSync();
      expect(await getHuduIntegration(db, tenant)).toMatchObject({
        sync_status: 'completed', sync_error: null, last_full_sync_at: new Date(fresh.completed_at),
        last_synced_at: null, settings: { last_sync: fresh },
      });
    } finally {
      resumeAssets.resolve();
      await oldRun?.catch(() => undefined);
      persistState.mockRestore();
      phase?.mockRestore();
      clearHuduReferenceCacheForTenant(tenant);
      await db('tenants').where({ tenant }).delete();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  describe('Hudu instance-bound asset and settings operations', () => {
    let server: ReturnType<typeof httpServer>;
    let origin: string;
    let requestCount: number;
    let respondToAssets: (instance: string, response: import('node:http').ServerResponse) => void | Promise<void>;

    beforeEach(async () => {
      vi.stubEnv('HUDU_ALLOW_INSECURE_URL', 'true');
      requestCount = 0;
      respondToAssets = (instance, response) => {
        response.end(JSON.stringify({ assets: [
          { id: 41, name: instance, primary_serial: instance, fields: [{ label: 'Owner', value: instance }] },
          ...(instance === 'b' ? [{ id: 42, name: 'Second' }] : [{ id: 42, name: 'Archived', archived: true }]),
        ] }));
      };
      server = httpServer(async (request, response) => {
        requestCount += 1;
        if (request.url?.includes('/api/v1/assets?')) {
          await respondToAssets(request.url.split('/')[1], response);
        } else {
          response.end(JSON.stringify({
            companies: [], asset_passwords: [],
            asset_layout: { id: 7, name: 'Fixture layout type', fields: [] },
          }));
        }
      });
      await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      clearHuduReferenceCacheForTenant(state.tenant);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    });

    async function connect(instance: string, apiKey = originalKey) {
      const result = await connectHudu({ baseUrl: `${origin}/${instance}`, apiKey });
      if (result.success !== true || !result.data.instanceId) throw new Error('Fixture connection failed');
      return result.data.instanceId;
    }

    async function mapCompany(knex: Knex, clientId: string) {
      expect(await setHuduCompanyMappingRow(knex, state.tenant, { clientId, huduCompanyId: 7 }))
        .toMatchObject({ ok: true });
    }

    async function createAssets(knex: Knex, clientId: string) {
      const tenant = state.tenant;
      await knex('clients').insert({ tenant, client_id: clientId, client_name: 'Fixture client' });
      return insertTestAssets(knex, [41, 42, 43].map((id) => ({
        tenant, client_id: clientId, asset_tag: `fixture-${id}`, asset_type: 'workstation',
        name: `Original ${id}`, serial_number: `Serial ${id}`, status: 'active',
        attributes: JSON.stringify({ other: { keep: true }, hudu_fields: [] }),
      })));
    }

    it('preserves mapped B when a delayed A response returns conflicting and archived assets', async () => {
      const tenant = randomUUID();
      const clientId = randomUUID();
      const actorUserId = randomUUID();
      state.tenant = tenant;
      state.knex.mockResolvedValue(db);
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const respond = respondToAssets;
      respondToAssets = async (instance, response) => {
        if (instance === 'a') {
          entered.resolve();
          await resume.promise;
        }
        await respond(instance, response);
      };
      const run = () => runHuduTenantSync(tenant, { importNew: false, actorUserId });
      let old: ReturnType<typeof run> | undefined;
      try {
        await db('tenants').insert({ tenant, client_name: 'Fixture MSP', email: `${tenant}@example.test` });
        await db('users').insert({ tenant, user_id: actorUserId, username: actorUserId,
          email: `${actorUserId}@example.test`, hashed_password: 'fixture' });
        const assets = await createAssets(db, clientId);
        const mapAssets = async () => {
          await mapCompany(db, clientId);
          for (const [index, asset] of assets.slice(0, 2).entries()) {
            expect(await setHuduAssetMappingRow(db, tenant, {
              assetId: asset.asset_id, huduAssetId: 41 + index, huduCompanyId: 7, metadata: { stale: index === 0 },
            })).toMatchObject({ ok: true });
          }
        };
        await connect('a');
        await mapAssets();
        old = run();
        const settled = old.catch((error: Error) => error);
        await Promise.race([entered.promise, settled.then(() => { throw new Error('A ended before the asset request'); })]);
        await connect('b');
        await mapAssets();
        const snapshot = async () => ({
          assets: await db('assets').where({ tenant }).orderBy('asset_id'),
          mappings: (await getHuduAssetMappingRows(db, tenant)).sort((a, b) => a.id.localeCompare(b.id)),
          connection: await getHuduIntegration(db, tenant),
        });
        expect(await fetchHuduCompanyAssets(tenant, clientId)).toMatchObject({ state: 'ok', fromCache: false });
        const before = await snapshot();
        expect(before.mappings).toHaveLength(2);
        resume.resolve();
        expect(await settled).toMatchObject({ message: expect.stringMatching(/connection changed/i) });
        expect(await snapshot()).toEqual(before);
        expect(await fetchHuduCompanyAssets(tenant, clientId)).toMatchObject({
          state: 'ok', fromCache: true, items: expect.arrayContaining([expect.objectContaining({ id: 41, name: 'b' })]),
        });
        expect(await run()).toMatchObject({ errors: [], items_updated: 2, stale: 0 });
        expect(await db('assets').where({ tenant, asset_id: assets[0].asset_id }).first())
          .toMatchObject({ name: 'b', serial_number: 'b', attributes: { other: { keep: true } } });
        expect((await getHuduAssetMappingRows(db, tenant)).every((row) =>
          row.metadata?.stale === false && row.last_synced_at instanceof Date)).toBe(true);
      } finally {
        resume.resolve();
        await old?.catch(() => undefined);
        await db('asset_history').where({ tenant }).delete();
        await db('assets').where({ tenant }).delete();
        await db('clients').where({ tenant }).delete();
        await db('users').where({ tenant }).delete();
        await db('tenants').where({ tenant }).delete();
      }
    });

    describe('import binding and atomic writes', () => {
      let tenant: string;
      let clientId: string;
      let existingAssetId: string;

      beforeEach(async () => {
        tenant = randomUUID();
        clientId = randomUUID();
        state.tenant = tenant;
        state.knex.mockResolvedValue(db);
        await db('tenants').insert({ tenant, client_name: 'Import fixture', email: `${tenant}@example.test` });
        await db('users').insert({ tenant, user_id: actorUserId, username: tenant,
          email: `${tenant}@example.test`, hashed_password: 'fixture' });
        const [existing] = await createAssets(db, clientId);
        existingAssetId = existing.asset_id;
        respondToAssets = (instance, response) => {
          response.end(JSON.stringify({ assets: [41, 42].map((id) => ({
            id, name: `${instance}-device-${id}`, primary_serial: `${instance}-serial-${id}`,
          })) }));
        };
        await connect('a');
        await mapCompany(db, clientId);
      });

      afterEach(async () => {
        await db('asset_history').where({ tenant }).delete();
        await db('assets').where({ tenant }).delete();
        await db('clients').where({ tenant }).delete();
        await db('users').where({ tenant }).delete();
        await db('next_number').where({ tenant }).delete();
        await db('tenants').where({ tenant }).delete();
      });

      const importOne = () => importHuduAsset({ clientId, huduAssetId: 41 });
      const snapshot = async () => ({
        assets: await db('assets').where({ tenant }).orderBy('asset_id'),
        mappings: (await getHuduAssetMappingRows(db, tenant)).sort((a, b) => a.id.localeCompare(b.id)),
        connection: await getHuduIntegration(db, tenant),
      });

      async function switchToB() {
        await connect('b', otherKey);
        await mapCompany(db, clientId);
        expect(await setHuduAssetMappingRow(db, tenant, {
          assetId: existingAssetId, huduAssetId: 43, huduCompanyId: 7,
          metadata: { hudu_asset_name: 'Existing B mapping' },
        })).toMatchObject({ ok: true });
        expect(await setHuduSyncRunState(db, tenant, {
          status: 'completed', summary: { fixture: 'instance B' },
        }, (await getHuduIntegration(db, tenant))!)).toBe(true);
      }

      async function pauseFetch<T>(
        callNumber: number,
        point: 'before' | 'after',
        start: () => Promise<T>,
        whilePaused: () => Promise<void>
      ) {
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let calls = 0;
        const fetch = huduData.fetchHuduCompanyAssets;
        const pause = async () => {
          entered.resolve();
          await resume.promise;
        };
        const spy = vi.spyOn(huduData, 'fetchHuduCompanyAssets').mockImplementation(async (...args) => {
          const pausedCall = ++calls === callNumber;
          if (pausedCall && point === 'before') await pause();
          const result = await fetch(...args);
          if (pausedCall && point === 'after') await pause();
          return result;
        });
        const run = start();
        const settled = run.catch((error: Error) => error);
        try {
          await Promise.race([entered.promise, settled.then(() => { throw new Error('Import ended before the fetch barrier'); })]);
          await whilePaused();
          resume.resolve();
          return await settled;
        } finally {
          resume.resolve();
          await settled;
          spy.mockRestore();
        }
      }

      it.each(['instance switch', 'company remap'] as const)('rejects a single import after %s', async (change) => {
        let before: Awaited<ReturnType<typeof snapshot>> | undefined;
        const result = await pauseFetch(1, 'after', importOne, async () => {
          if (change === 'instance switch') {
            await switchToB();
          } else {
            const connection = await getHuduIntegration(db, tenant);
            const instanceId = huduIntegrationRepository.huduInstanceId(connection)!;
            expect(await clearHuduCompanyMapping({ huduCompanyId: 7, instanceId })).toMatchObject({ success: true });
            expect(await setHuduCompanyMapping({ clientId, huduCompanyId: 8, instanceId })).toMatchObject({ success: true });
            expect(await getHuduIntegration(db, tenant)).toEqual(connection);
          }
          before = await snapshot();
          expect(before.assets).toHaveLength(3);
        });

        expect(await snapshot()).toEqual(before);
        expect(result).toMatchObject({ success: false, error: expect.stringMatching(/connection changed/i) });
        expect(publishWorkflowEvent).not.toHaveBeenCalled();

        if (change === 'instance switch') {
          let mappingAtPublication: unknown;
          vi.mocked(publishWorkflowEvent).mockImplementationOnce(async () => {
            mappingAtPublication = await db('tenant_external_entity_mappings')
              .where({ tenant, alga_entity_type: 'asset', external_entity_id: '41' })
              .first('alga_entity_id');
          });
          expect(await importOne()).toMatchObject({ success: true });
          const fresh = await snapshot();
          expect(fresh.assets).toHaveLength(4);
          const asset = fresh.assets.find((row) => row.name === 'b-device-41');
          expect(asset).toMatchObject({ client_id: clientId, serial_number: 'b-serial-41' });
          expect(fresh.mappings).toHaveLength(2);
          expect(fresh.mappings).toEqual(expect.arrayContaining([
            before!.mappings[0],
            expect.objectContaining({ external_entity_id: '41', external_realm_id: '7',
              alga_entity_id: asset.asset_id, metadata: expect.objectContaining({ hudu_asset_name: 'b-device-41' }) }),
          ]));
          expect(mappingAtPublication).toEqual({ alga_entity_id: asset.asset_id });
          expect(publishWorkflowEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            eventType: 'ASSET_CREATED', payload: expect.objectContaining({ assetId: asset.asset_id }),
          }));
        }
      });

      it('stops the old bulk batch after its first committed item', async () => {
        let before: Awaited<ReturnType<typeof snapshot>> | undefined;
        const run = () => importAllUnmatchedHuduAssets({ clientId });
        const result = await pauseFetch(3, 'before', run, async () => {
          const committed = await snapshot();
          expect(committed.assets).toHaveLength(4);
          expect(committed.mappings).toHaveLength(1);
          expect(committed.mappings[0]).toMatchObject({
            external_entity_id: '41', external_realm_id: '7', asset_name: 'a-device-41',
          });
          await switchToB();
          before = await snapshot();
          expect(before.mappings).toHaveLength(1);
        });
        expect(await snapshot()).toEqual(before);
        expect(result).toMatchObject({ success: false, error: expect.stringMatching(/connection changed/i),
          partial: { created: 1, skipped: 0, failed: [] } });
        expect(publishWorkflowEvent).toHaveBeenCalledOnce();
      });

      it.each([
        { timing: 'before selecting assets', fetchCall: 1, committed: 0 },
        { timing: 'between items', fetchCall: 3, committed: 1 },
      ])('keeps the tenant sync generation when the instance changes $timing', async ({ fetchCall, committed }) => {
        let before: Awaited<ReturnType<typeof snapshot>> | undefined;
        const run = () => runHuduTenantSync(tenant, { importNew: true, actorUserId });
        const result = await pauseFetch(fetchCall, 'before', run, async () => {
          const current = await snapshot();
          expect(current.connection).toMatchObject({ sync_status: 'syncing' });
          expect(current.assets).toHaveLength(3 + committed);
          expect(current.mappings).toHaveLength(committed);
          await switchToB();
          before = await snapshot();
        });
        expect(await snapshot()).toEqual(before);
        expect(result).toMatchObject({ message: expect.stringMatching(/connection changed/i) });
        expect(publishWorkflowEvent).toHaveBeenCalledTimes(committed);
      });

      it('rolls back the new asset and suppresses creation effects when mapping fails', async () => {
        expect(await setHuduAssetMappingRow(db, tenant, {
          assetId: existingAssetId, huduAssetId: 43, huduCompanyId: 7,
        })).toMatchObject({ ok: true });
        const before = await snapshot();
        const setMapping = assetMappings.setHuduAssetMappingRow;
        let assetAtMapping: unknown;
        let visibleOutsideTransaction: unknown;
        const spy = vi.spyOn(assetMappings, 'setHuduAssetMappingRow').mockImplementationOnce(async (knex, tenant, input) => {
          assetAtMapping = await knex('assets').where({ tenant, asset_id: input.assetId }).first();
          visibleOutsideTransaction = await db('assets').where({ tenant, asset_id: input.assetId }).first();
          return setMapping(knex, tenant, { ...input, huduAssetId: 43 });
        });
        try {
          expect(await importOne()).toMatchObject({ success: false, code: 'mapping_failed' });
          expect(assetAtMapping).toMatchObject({ name: 'a-device-41', serial_number: 'a-serial-41' });
          expect(visibleOutsideTransaction).toBeUndefined();
          expect(await snapshot()).toEqual(before);
          expect(publishWorkflowEvent).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });
    });

    it.each(['with metadata', 'without metadata', 'clear'] as const)('rejects a delayed A technician edit (%s)', async (operation) => {
      const tenant = state.tenant;
      const clientId = randomUUID();
      const [first, second] = await createAssets(trx, clientId);
      const instanceId = await connect('a');
      await mapCompany(trx, clientId);
      const oldMapping = await setHuduAssetMappingRow(trx, tenant, {
        assetId: first.asset_id, huduCompanyId: 7, huduAssetId: 41,
      });
      if (oldMapping.ok !== true) throw new Error('Fixture mapping failed');
      expect(await getHuduAssetMappings(clientId)).toMatchObject({
        state: 'ok', huduCompanyId: '7', instanceId,
        assets: expect.arrayContaining([expect.objectContaining({ mapping: { mapping_id: oldMapping.mapping.id,
          asset_id: first.asset_id, asset_name: first.name, stale: false } })]),
      });

      const replacement = await connect('b');
      await mapCompany(trx, clientId);
      expect(await setHuduAssetMappingRow(trx, tenant, {
        assetId: first.asset_id, huduCompanyId: 7, huduAssetId: 41,
      })).toMatchObject({ ok: true });
      const snapshot = await getHuduAssetMappingRows(trx, tenant);
      const edit = (identity: string) => {
        const binding = { clientId, huduCompanyId: '7', instanceId: identity };
        return operation === 'clear'
          ? clearHuduAssetMapping({ ...binding, huduAssetId: 41 })
          : setHuduAssetMapping({
              ...binding, assetId: second.asset_id, huduAssetId: 42,
              ...(operation === 'with metadata' ? { metadata: { hudu_asset_name: 'Second' } } : {}),
            });
      };
      expect(await edit(instanceId)).toMatchObject({ success: false, error: expect.stringMatching(/reload.*retry/i) });
      if (operation === 'clear') {
        expect(await clearHuduAssetMapping({
          clientId, huduCompanyId: '7', instanceId, mappingId: oldMapping.mapping.id,
        })).toMatchObject({ success: false, code: 'connection_changed' });
      }
      expect(await getHuduAssetMappingRows(trx, tenant)).toEqual(snapshot);
      expect(await getHuduAssetMappings(clientId)).toMatchObject({ state: 'ok', huduCompanyId: '7', instanceId: replacement });
      expect(await edit(replacement)).toMatchObject({ success: true });
    });

    it.each(['save company', 'clear company', 'save layout', 'create type', 'save contacts'] as const)(
      'requires the originating settings identity to %s', async (operation) => {
        const tenant = state.tenant;
        const clientId = randomUUID();
        const old = await connect('a');
        const current = await connect('b');
        await mapCompany(trx, randomUUID());
        const edit = (identityValue?: string | null) => {
          const instanceId = identityValue as string;
          const identity = identityValue === undefined ? {} as { instanceId: string } : { instanceId };
          switch (operation) {
            case 'save company':
              return setHuduCompanyMapping({ clientId, huduCompanyId: 8, metadata: { hudu_company_name: 'Company' }, ...identity });
            case 'clear company':
              return clearHuduCompanyMapping({ huduCompanyId: 7, ...identity });
            case 'save layout':
              return setHuduAssetLayoutMap({ '7': 'workstation' }, instanceId);
            case 'create type':
              return createAssetTypeFromHuduLayout({ layoutId: 7, ...identity });
            case 'save contacts':
              return setHuduContactSync({ layout_ids: [7] }, instanceId);
          }
        };
        const snapshot = () => Promise.all([
          getHuduIntegration(trx, tenant),
          trx('tenant_external_entity_mappings').where({ tenant }).orderBy('id'),
          trx('asset_type_registry').where({ tenant }).orderBy('slug'),
        ]);
        const before = await snapshot();
        for (const identity of [undefined, null, 'invalid', old]) {
          expect(await edit(identity)).toMatchObject({ success: false, error: expect.stringMatching(/reload.*retry/i) });
          expect(await snapshot()).toEqual(before);
        }
        expect(await connect('b', otherKey)).toBe(current);
        expect(await edit(current)).toMatchObject({ success: true });
      }
    );

    it('keeps redirect guidance in the persisted Sync all report and sends no second request', async () => {
      const tenant = state.tenant;
      const clientId = randomUUID();
      await connect('a');
      await mapCompany(trx, clientId);
      const redirectTarget = origin + '/redirect-fixture';
      respondToAssets = (_instance, response) => {
        response.writeHead(302, { Location: redirectTarget }).end();
      };
      requestCount = 0;
      const report = await runHuduTenantSync(tenant, { importNew: false, actorUserId: randomUUID() });
      expect(requestCount).toBe(1);
      expect(report.asset_redirect_blocked).toBe(true);
      expect(report.errors).toHaveLength(1);
      expect(report.errors[0].includes(redirectTarget)).toBe(false);
      expect(report.errors[0]).toMatch(/endpoint redirected.*final endpoint URL/i);
      expect(await getHuduIntegration(trx, tenant)).toMatchObject({
        sync_error: report.errors[0], settings: { last_sync: report },
      });
    });
  });

  it.each(['mapped', 'unmapped'])('blocks Hudu use after a published instance change fails in Postgres, then recovers (%s)', async (mappingState) => {
    vi.stubEnv('HUDU_ALLOW_INSECURE_URL', 'true');
    const received = vi.fn();
    const server = httpServer((request, response) => {
      received(request.url, request.headers['x-api-key']);
      response.end(JSON.stringify({
        companies: [], asset_passwords: [],
        assets: request.url?.startsWith('/instance-a/') ? [{ id: 42, name: 'Instance A asset' }] : [],
      }));
    });
    await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const baseUrl = origin + '/instance-a';
      const replacementUrl = origin + '/instance-b';
      const tenant = state.tenant;
      const clientId = randomUUID();
      const lastSuccessfulSync = new Date('2026-11-01T10:00:00.000Z');
      const lastSummary = { items_updated: 1 };
      const settings = {
        companies_cache: { companies: [{ id: 7, name: 'Instance A company' }], fetched_at: new Date().toISOString() },
        asset_layout_type_map: { 7: 'fixture' },
        contact_sync: { enabled: true, layout_ids: [7] },
        autoSync: { enabled: true },
      };

      state.tenant = otherTenant;
      const otherTenantPair = { baseUrl, apiKey: 'fixture-other-tenant-hudu' };
      expect(await connectHudu(otherTenantPair)).toMatchObject({ success: true });
      state.tenant = tenant;
      expect(await connectHudu({ baseUrl, apiKey: originalKey })).toMatchObject({ success: true });
      const originalConnection = (await getHuduIntegration(trx, tenant))!;
      await mergeHuduSettings(trx, tenant, settings);
      await setHuduSyncRunState(trx, tenant, {
        status: 'completed',
        lastFullSyncAt: lastSuccessfulSync,
        summary: lastSummary,
      }, originalConnection);
      await touchHuduIntegrationLastSynced(trx, tenant, lastSuccessfulSync);
      for (const id of mappingState === 'mapped' ? [tenant, otherTenant] : [otherTenant]) {
        expect(await setHuduCompanyMappingRow(trx, id, { clientId, huduCompanyId: 7 })).toMatchObject({ ok: true });
      }
      if (mappingState === 'mapped') {
        expect(await fetchHuduCompanyAssets(tenant, clientId)).toMatchObject({ state: 'ok', count: 1 });
        expect(await fetchHuduCompanyAssets(tenant, clientId)).toMatchObject({ state: 'ok', fromCache: true });
      }

      await trx.raw("ALTER TABLE hudu_integrations ADD CONSTRAINT fixture_reject_hudu_instance_change CHECK (base_url NOT LIKE '%/instance-b')");
      expect(await connectHudu({ baseUrl: replacementUrl, apiKey: otherKey })).toMatchObject({ success: false });
      const failedEnvelope = JSON.parse(readSecret(tenant, HUDU_SECRET_KEYS.envelope)!);
      expect(failedEnvelope).toMatchObject({ baseUrl: replacementUrl });
      expect(await getHuduIntegration(trx, tenant)).toMatchObject({ base_url: baseUrl, settings });
      expect(await resolveHuduCompanyIdForClient(trx, tenant, clientId)).toBe(mappingState === 'mapped' ? '7' : null);

      received.mockClear();
      vi.stubEnv('HUDU_API_KEY', originalKey);
      vi.stubEnv('HUDU_BASE_URL', baseUrl);
      await expect(resolveHuduCredentials(tenant)).rejects.toThrow(/Reconnect Hudu/);
      expect(await getHuduConnectionStatus()).toMatchObject({ success: false, error: expect.stringMatching(/Reconnect Hudu/) });
      expect(await testHuduConnection()).toMatchObject({ success: false, error: expect.stringMatching(/Reconnect Hudu/) });
      const statusResponse = await getHuduConnectionRoute();
      expect(statusResponse.status).toBe(409);
      expect(await statusResponse.json()).toEqual({ success: false, error: 'Reconnect Hudu with the instance URL and a new API key.' });
      if (mappingState === 'mapped') {
        expect(await fetchHuduCompanyAssets(tenant, clientId)).toMatchObject({ state: 'error', error: expect.stringMatching(/Reconnect Hudu/) });
      }
      expect(await getHuduCompanyMappings()).toMatchObject({ success: false, error: expect.stringMatching(/Reconnect Hudu/) });
      const sync = runHuduTenantSync(tenant, { importNew: false, actorUserId: randomUUID() });
      await expect(sync).rejects.toThrow(/Reconnect Hudu/);
      expect(received).not.toHaveBeenCalled();
      expect(await getHuduIntegration(trx, tenant)).toMatchObject({
        sync_status: 'error',
        sync_error: 'Reconnect Hudu with the instance URL and a new API key.',
        last_full_sync_at: lastSuccessfulSync,
        last_synced_at: lastSuccessfulSync,
        settings: { last_sync: lastSummary },
      });

      await trx.raw('ALTER TABLE hudu_integrations DROP CONSTRAINT fixture_reject_hudu_instance_change');
      expect(await connectHudu({ baseUrl: replacementUrl, apiKey: otherKey }))
        .toMatchObject({ success: true, data: { instanceChanged: true } });
      expect(await resolveHuduCredentials(tenant)).toEqual({ baseUrl: replacementUrl, apiKey: otherKey });
      expect(await getHuduConnectionStatus()).toMatchObject({ success: true, data: { baseUrl: replacementUrl, connected: true } });
      expect(await (await getHuduConnectionRoute()).json()).toMatchObject({ success: true, data: { baseUrl: replacementUrl, status: 'connected' } });
      const row = await getHuduIntegration(trx, tenant);
      expect(new Date(row!.connected_at!).getTime()).toBeGreaterThan(Date.parse(failedEnvelope.connectedAt));
      expect(row?.settings).toEqual({
        contact_sync: { enabled: true }, autoSync: settings.autoSync, password_access: true,
      });
      expect(await resolveHuduCompanyIdForClient(trx, tenant, clientId)).toBeNull();
      const originalGeneration = new Date(originalConnection.connected_at!).toISOString();
      expect(await setHuduCompanyMapping({
        clientId,
        huduCompanyId: 7,
        instanceId: originalGeneration,
        metadata: { hudu_company_name: 'Obsolete selection' },
      })).toMatchObject({ success: false, error: expect.stringMatching(/connection changed/i) });
      expect(await resolveHuduCompanyIdForClient(trx, tenant, clientId)).toBeNull();
      for (const write of [
        () => setHuduAssetLayoutMap({ '7': 'fixture-old-layout' }, originalGeneration),
        () => setHuduContactSync({ layout_ids: [7] }, originalGeneration),
      ]) {
        expect(await write()).toMatchObject({ success: false, error: expect.stringMatching(/connection changed/i) });
      }
      expect((await getHuduIntegration(trx, tenant))?.settings).toEqual(row?.settings);
      expect(await resolveHuduCompanyIdForClient(trx, otherTenant, clientId)).toBe('7');
      expect(await resolveHuduCredentials(otherTenant)).toEqual(otherTenantPair);
      expect(getHuduReferenceCacheSize()).toBe(0);
      expect(await fetchHuduCompanyAssets(tenant, clientId)).toEqual({ state: 'unmapped' });
      expect(await runHuduTenantSync(tenant, { importNew: false, actorUserId: randomUUID() }))
        .toMatchObject({ clients: 0, errors: [] });
      expect(await getHuduIntegration(trx, tenant)).toMatchObject({
        sync_status: 'completed',
        sync_error: null,
        last_full_sync_at: expect.any(Date),
      });

      await setHuduCompanyMappingRow(trx, tenant, { clientId, huduCompanyId: 7 });
      await mergeHuduSettings(trx, tenant, { asset_layout_type_map: { 8: 'fixture-b' } });
      expect(await connectHudu({ baseUrl: replacementUrl + '/', apiKey: originalKey }))
        .toMatchObject({ success: true, data: { instanceChanged: false } });
      expect(await resolveHuduCompanyIdForClient(trx, tenant, clientId)).toBe('7');
      expect((await getHuduIntegration(trx, tenant))?.settings.asset_layout_type_map).toEqual({ 8: 'fixture-b' });
      expect(await fetchHuduCompanyAssets(tenant, clientId)).toMatchObject({ state: 'ok', count: 0, fromCache: false });
    } finally {
      clearHuduReferenceCacheForTenant(state.tenant);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

  it('T020 migrates Hudu from a single legacy pair and fails closed on detectable mismatches', async () => {
    const baseUrl = 'https://docs.example.test/subpath';
    const tenant = state.tenant;
    await connectHuduIntegration(trx, tenant, {
      baseUrl, connectedAt: new Date().toISOString(), passwordAccess: false, resetInstanceScopedSettings: false,
    });
    vi.stubEnv('HUDU_API_KEY', 'fixture-env-key');
    vi.stubEnv('HUDU_BASE_URL', 'https://env.example.test');
    const read = () => resolveHuduCredentials(tenant, trx);
    await expect(read()).rejects.toThrow(/Reconnect/);
    vi.stubEnv('HUDU_BASE_URL', baseUrl);
    expect(await read()).toEqual({ apiKey: 'fixture-env-key', baseUrl });

    insertSecret(tenant, HUDU_SECRET_KEYS.apiKey, originalKey);
    await expect(read()).rejects.toThrow(/Reconnect/);
    insertSecret(tenant, HUDU_SECRET_KEYS.baseUrl, 'https://wrong.example.test');
    await expect(read()).rejects.toThrow(/Reconnect/);
    insertSecret(tenant, HUDU_SECRET_KEYS.baseUrl, baseUrl);
    state.set.mockRejectedValueOnce(new Error('interrupted write'));
    await expect(read()).rejects.toThrow(/Reconnect/);
    expect(state.delete).not.toHaveBeenCalled();
    expect(readSecret(tenant, HUDU_SECRET_KEYS.apiKey)).toBe(originalKey);
    expect(readSecret(tenant, HUDU_SECRET_KEYS.baseUrl)).toBe(baseUrl);

    state.delete.mockRejectedValueOnce(new Error('cleanup failed'));
    expect(await read()).toEqual({ apiKey: originalKey, baseUrl });
    expect(state.delete.mock.invocationCallOrder[0]).toBeGreaterThan(state.set.mock.invocationCallOrder[1]);
    expect(await read()).toEqual({ apiKey: originalKey, baseUrl });
    expect(readSecret(tenant, HUDU_SECRET_KEYS.apiKey)).toBe(originalKey);
  });
});
