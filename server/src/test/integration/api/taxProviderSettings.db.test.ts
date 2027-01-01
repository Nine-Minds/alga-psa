/**
 * Tax provider settings at the API boundary: the real REST routes (real API
 * keys and roles) and server actions, over real Postgres, a real filesystem
 * secret store and two AvaTax emulators (sandbox and production).
 *
 * Run from server/ with vitest.workspace-db.config.ts, TEST_DB_PORT and a
 * private TEST_DB_NAME (test_*).
 */
import crypto from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithApiKeyUser } from '@alga-psa/auth';
import * as actions from '@alga-psa/billing/actions/taxProviderActions';
import { getClientTaxSettings, getTenantTaxSettings } from '@alga-psa/billing/actions/taxSettingsActions';
import { resolveEffectiveTaxProvider } from '@alga-psa/billing/lib/billing/resolveEffectiveTaxProvider';
import { registerTaxProvider } from '@alga-psa/billing/lib/tax-provider/registry';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../../packages/billing/src/actions/_dbTestUtils';
import { AVALARA_CREDENTIALS_SECRET } from '../../../../../ee/packages/avalara/src/lib/contracts';
import { startHarness, type Harness } from '../../../../../ee/packages/avalara/tests/taxProviderHarness';
import { generateBaseDocument } from '@/lib/api/openapi';
import * as settingsRoute from '@/app/api/v1/financial/tax/provider-settings/route';
import * as credentialsRoute from '@/app/api/v1/financial/tax/avalara/credentials/route';
import * as testRoute from '@/app/api/v1/financial/tax/avalara/test-connection/route';
import * as codesRoute from '@/app/api/v1/financial/tax/avalara/tax-codes/route';
import * as clientRoute from '@/app/api/v1/clients/[id]/tax-provider/route';
import * as clientAddressRoute from '@/app/api/v1/clients/[id]/tax-provider/address-check/route';
import * as locationAddressRoute from '@/app/api/v1/clients/[id]/locations/[locationId]/address-check/route';
import * as serviceCodeRoute from '@/app/api/v1/services/[id]/provider-tax-code/route';
import * as serviceRoute from '@/app/api/v1/services/[id]/route';

const enterpriseImports = vi.hoisted(() => ({ count: 0 }));
vi.mock('@enterprise/lib/tax-providers', () => {
  enterpriseImports.count += 1;
  return { enterpriseTaxProviders: [] };
});

const FLAG_ENV = 'FEATURE_FLAG_TENANTS__TAX_PROVIDER_ENGINE';

/** Values no response or log line may contain. */
const ACCOUNT = {
  A: { accountId: '7310000011', licenseKey: 'LK-ALPHA-93f1c7', companyCode: 'ZZALPHACO', environment: 'sandbox' as const },
  B: { accountId: '7320000022', licenseKey: 'LK-BRAVO-51d8ae', companyCode: 'ZZBRAVOCO', environment: 'production' as const },
};
const WRONG = { licenseKey: 'LK-WRONG-000aaa', companyCode: 'ZZNOSUCHCO', environment: 'zz-bad-environment' };
const SECRET_STRINGS = [
  ...Object.values(ACCOUNT).flatMap((a) => [a.accountId, a.licenseKey, a.companyCode]),
  ...Object.values(WRONG),
];

const EVERY_GRANT: Grant[] = [['billing', 'read'], ['billing', 'update'], ['client', 'read'], ['service', 'read'], ['service', 'update']];
type Grant = [resource: string, action: string];

interface Caller { tenant: string; userId: string; apiKey: string; userType?: 'internal' | 'client' }
interface Fixture {
  tenant: string;
  clientId: string;
  locationId: string;
  serviceId: string;
  admin: Caller;
}

let db: Knex;
let h: Harness;
let unregister: () => void;
let A: Fixture;
let B: Fixture;
/** A tenant the flag is off for. */
let C: Fixture;
const vendorCalls: Array<{ host: string; path: string; authorization: string }> = [];
const logged: string[] = [];

const insert = (tenant: string, table: string, row: object) => db(table).insert({ tenant, ...row });

async function seedCaller(tenant: string, grants: Grant[]): Promise<Caller> {
  const roleId = uuidv4();
  const userId = uuidv4();
  const apiKey = `alga_test_${uuidv4().replace(/-/g, '')}`;
  await insert(tenant, 'roles', { role_id: roleId, role_name: `Role ${roleId.slice(0, 8)}`, msp: true, client: false });
  for (const [resource, action] of grants) {
    const known = await db('permissions').where({ tenant, resource, action }).first('permission_id');
    const permissionId = known?.permission_id ?? uuidv4();
    if (!known) await insert(tenant, 'permissions', { permission_id: permissionId, resource, action, msp: true, client: false });
    await insert(tenant, 'role_permissions', { role_id: roleId, permission_id: permissionId });
  }
  await insert(tenant, 'users', {
    user_id: userId, username: `u-${userId.slice(0, 8)}`, email: `u-${userId.slice(0, 8)}@example.invalid`,
    first_name: 'Api', last_name: 'User', hashed_password: 'not-used', user_type: 'internal', is_inactive: false,
  });
  await insert(tenant, 'user_roles', { user_id: userId, role_id: roleId });
  await insert(tenant, 'api_keys', {
    api_key_id: uuidv4(), user_id: userId, active: true, purpose: 'api', usage_count: 0,
    api_key: crypto.createHash('sha256').update(apiKey).digest('hex'),
  });
  return { tenant, userId, apiKey };
}

async function seedClient(tenant: string): Promise<string> {
  const clientId = uuidv4();
  await insert(tenant, 'clients', { client_id: clientId, client_name: `Client ${clientId.slice(0, 8)}` });
  return clientId;
}

async function seedLocation(tenant: string, clientId: string, values: object = {}): Promise<string> {
  const locationId = uuidv4();
  await insert(tenant, 'client_locations', {
    client_id: clientId, location_id: locationId, address_line1: '1 Main St', city: 'Olympia', state_province: 'WA',
    postal_code: '98501', country_code: 'US', country_name: 'United States', ...values,
  });
  return locationId;
}

async function seedTenant(): Promise<Fixture> {
  const tenant = uuidv4();
  await db('tenants').insert({
    tenant, client_name: 'Tax settings', email: `tax-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  const clientId = await seedClient(tenant);
  const locationId = await seedLocation(tenant, clientId, { is_default: true, is_billing_address: true });
  const serviceTypeId = uuidv4();
  const serviceId = uuidv4();
  await insert(tenant, 'service_types', { id: serviceTypeId, name: 'Managed', order_number: 1 });
  await insert(tenant, 'service_catalog', {
    service_id: serviceId, service_name: 'Managed desktop', billing_method: 'fixed', custom_service_type_id: serviceTypeId,
  });
  return { tenant, clientId, locationId, serviceId, admin: await seedCaller(tenant, EVERY_GRANT) };
}

type Handler = (request: NextRequest) => Promise<Response>;

async function call(handler: unknown, caller: Caller, method: string, url: string, body?: unknown) {
  const response = await (handler as Handler)(new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-api-key': caller.apiKey, 'x-tenant-id': caller.tenant },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }));
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
}

const asUser = <T>(caller: Caller, action: () => Promise<T>) => runWithApiKeyUser(
  { user_id: caller.userId, tenant: caller.tenant, user_type: caller.userType ?? 'internal', roles: [] } as never,
  action,
);

const TAX = '/api/v1/financial/tax';
const api = {
  settings: (c: Caller) => call(settingsRoute.GET, c, 'GET', `${TAX}/provider-settings`),
  updateSettings: (c: Caller, body: unknown) => call(settingsRoute.PUT, c, 'PUT', `${TAX}/provider-settings`, body),
  save: (c: Caller, body: unknown) => call(credentialsRoute.PUT, c, 'PUT', `${TAX}/avalara/credentials`, body),
  clear: (c: Caller) => call(credentialsRoute.DELETE, c, 'DELETE', `${TAX}/avalara/credentials`),
  test: (c: Caller) => call(testRoute.POST, c, 'POST', `${TAX}/avalara/test-connection`),
  codes: (c: Caller, query = 'personal') => call(codesRoute.GET, c, 'GET', `${TAX}/avalara/tax-codes?query=${query}`),
  client: (c: Caller, clientId: string) => call(clientRoute.GET, c, 'GET', `/api/v1/clients/${clientId}/tax-provider`),
  setClient: (c: Caller, clientId: string, value: unknown) =>
    call(clientRoute.PUT, c, 'PUT', `/api/v1/clients/${clientId}/tax-provider`, { tax_provider_override: value }),
  clientAddress: (c: Caller, clientId: string) =>
    call(clientAddressRoute.POST, c, 'POST', `/api/v1/clients/${clientId}/tax-provider/address-check`),
  locationAddress: (c: Caller, clientId: string, locationId: string) =>
    call(locationAddressRoute.POST, c, 'POST', `/api/v1/clients/${clientId}/locations/${locationId}/address-check`),
  serviceCode: (c: Caller, serviceId: string) =>
    call(serviceCodeRoute.GET, c, 'GET', `/api/v1/services/${serviceId}/provider-tax-code`),
  setServiceCode: (c: Caller, serviceId: string, value: unknown) =>
    call(serviceCodeRoute.PUT, c, 'PUT', `/api/v1/services/${serviceId}/provider-tax-code`, { provider_tax_code: value }),
};

/** Every REST operation, with the permissions it needs. */
function operations(f: Fixture): Array<{ name: string; needs: Grant[]; run: (c: Caller) => ReturnType<typeof call> }> {
  return [
    { name: 'read settings', needs: [['billing', 'read']], run: (c) => api.settings(c) },
    { name: 'update settings', needs: [['billing', 'update']], run: (c) => api.updateSettings(c, { default_provider_tax_code: 'P0000000' }) },
    { name: 'save credentials', needs: [['billing', 'update']], run: (c) => api.save(c, ACCOUNT.A) },
    { name: 'clear credentials', needs: [['billing', 'update']], run: (c) => api.clear(c) },
    { name: 'test connection', needs: [['billing', 'update']], run: (c) => api.test(c) },
    { name: 'search codes', needs: [['billing', 'read']], run: (c) => api.codes(c) },
    { name: 'read client', needs: [['billing', 'read']], run: (c) => api.client(c, f.clientId) },
    { name: 'set client', needs: [['billing', 'update']], run: (c) => api.setClient(c, f.clientId, 'none') },
    { name: 'check client address', needs: [['billing', 'read'], ['client', 'read']], run: (c) => api.clientAddress(c, f.clientId) },
    { name: 'check location address', needs: [['billing', 'read'], ['client', 'read']], run: (c) => api.locationAddress(c, f.clientId, f.locationId) },
    { name: 'read service code', needs: [['service', 'read']], run: (c) => api.serviceCode(c, f.serviceId) },
    { name: 'set service code', needs: [['service', 'update']], run: (c) => api.setServiceCode(c, f.serviceId, 'P0000000') },
  ];
}

/** Every server action, with the permissions it needs. */
function actionOperations(f: Fixture): Array<{ name: string; needs: Grant[]; run: () => Promise<unknown> }> {
  return [
    { name: 'getTaxProviderSettings', needs: [['billing', 'read']], run: () => actions.getTaxProviderSettings() },
    { name: 'updateTaxProviderSettings', needs: [['billing', 'update']], run: () => actions.updateTaxProviderSettings({ default_provider_tax_code: 'P0000000' }) },
    { name: 'saveAvalaraCredentials', needs: [['billing', 'update']], run: () => actions.saveAvalaraCredentials(ACCOUNT.A) },
    { name: 'clearAvalaraCredentials', needs: [['billing', 'update']], run: () => actions.clearAvalaraCredentials() },
    { name: 'testAvalaraConnection', needs: [['billing', 'update']], run: () => actions.testAvalaraConnection() },
    { name: 'searchAvalaraTaxCodes', needs: [['billing', 'read']], run: () => actions.searchAvalaraTaxCodes({ query: 'personal' }) },
    { name: 'getClientTaxProvider', needs: [['billing', 'read']], run: () => actions.getClientTaxProvider(f.clientId) },
    { name: 'setClientTaxProvider', needs: [['billing', 'update']], run: () => actions.setClientTaxProvider(f.clientId, 'none') },
    { name: 'checkClientTaxAddress', needs: [['billing', 'read'], ['client', 'read']], run: () => actions.checkClientTaxAddress(f.clientId) },
    { name: 'checkClientLocationTaxAddress', needs: [['billing', 'read'], ['client', 'read']], run: () => actions.checkClientLocationTaxAddress(f.clientId, f.locationId) },
    { name: 'getServiceProviderTaxCode', needs: [['service', 'read']], run: () => actions.getServiceProviderTaxCode(f.serviceId) },
    { name: 'setServiceProviderTaxCode', needs: [['service', 'update']], run: () => actions.setServiceProviderTaxCode(f.serviceId, 'P0000000') },
  ];
}

async function providerState(tenant: string) {
  return {
    settings: await db('tenant_settings').where({ tenant }).select('default_tax_provider', 'default_provider_tax_code'),
    clients: await db('client_tax_settings').where({ tenant }).select('client_id', 'tax_provider_override'),
    profiles: await db('client_billing_profiles').where({ tenant }).select('billing_profile_id'),
    services: await db('service_catalog').where({ tenant }).select('provider_tax_code'),
  };
}

const connect = async (f: Fixture, account: object) => {
  expect((await api.save(f.admin, account)).status).toBe(200);
};

/** A directory where the secret file belongs cannot be read. */
async function withUnreadableSecret(f: Fixture, work: () => Promise<void>) {
  const secret = path.join(process.env.SECRET_FS_BASE_PATH!, 'tenants', f.tenant, AVALARA_CREDENTIALS_SECRET);
  await rm(secret, { force: true });
  await mkdir(secret, { recursive: true });
  try {
    await work();
  } finally {
    await rm(secret, { recursive: true });
  }
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  // First: the secret store fixes its directory on first use.
  h = await startHarness();
  db = await createTestDbConnection();
  A = await seedTenant();
  B = await seedTenant();
  C = await seedTenant();
  process.env[FLAG_ENV] = `${A.tenant},${B.tenant}`;
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : JSON.stringify(arg) ?? String(arg))).join(' '));
      if (method === 'error') original(...args);
    });
  }
}, 900_000);

beforeEach(async () => {
  unregister?.();
  unregister = registerTaxProvider(h.definition);
  h.reset();
  for (const [core, account] of [[h.sandbox, ACCOUNT.A], [h.production, ACCOUNT.B]] as const) {
    Object.assign(core.config, { accountId: account.accountId, licenseKey: account.licenseKey });
    core.addCompany({ companyCode: account.companyCode });
  }
  vendorCalls.length = 0;
  h.intercept((url, init, send) => {
    vendorCalls.push({ host: url.host, path: url.pathname, authorization: new Headers(init.headers).get('authorization') ?? '' });
    return send();
  });
  for (const f of [A, B, C]) {
    await h.store(f.tenant, null);
    await db('tenant_settings').where({ tenant: f.tenant }).del();
    await db('client_tax_settings').where({ tenant: f.tenant }).del();
    await db('service_catalog').where({ tenant: f.tenant }).update({ provider_tax_code: null });
  }
});

afterAll(async () => {
  unregister?.();
  delete process.env[FLAG_ENV];
  vi.restoreAllMocks();
  await h?.stop();
  await db?.destroy();
});

describe('flag off', () => {
  it('refuses every endpoint and action with no secret read, write or vendor call', async () => {
    const before = await providerState(C.tenant);
    const read = vi.spyOn(h.secrets, 'getTenantSecret');
    const write = vi.spyOn(h.secrets, 'setTenantSecret');

    for (const operation of operations(C)) {
      const response = await operation.run(C.admin);
      expect(response.status, operation.name).toBe(404);
    }
    for (const operation of actionOperations(C)) {
      const result = await asUser(C.admin, operation.run);
      expect(result, operation.name).toEqual({ actionError: 'Tax providers are not enabled for this account.' });
    }

    expect(read.mock.calls.filter(([, name]) => name === AVALARA_CREDENTIALS_SECRET)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(vendorCalls).toEqual([]);
    expect(await providerState(C.tenant)).toEqual(before);
    read.mockRestore();
    write.mockRestore();
  });

  it('leaves existing service and settings requests and responses as they were', async () => {
    const url = `/api/v1/services/${C.serviceId}`;
    const updated = await call(serviceRoute.PUT, C.admin, 'PUT', url, { service_name: 'Renamed', provider_tax_code: 'IGNORED' });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ service_name: 'Renamed', provider_tax_code: null });
    const onlyUnknown = await call(serviceRoute.PUT, C.admin, 'PUT', url, { provider_tax_code: 'IGNORED' });
    expect(onlyUnknown.status).toBe(400);
    expect((await db('service_catalog').where({ tenant: C.tenant }).first('provider_tax_code'))?.provider_tax_code).toBeNull();

    const tenantSettings = await asUser(C.admin, () => getTenantTaxSettings());
    expect(Object.keys(tenantSettings as object).sort()).toEqual([
      'allow_external_tax_override', 'default_tax_rate', 'default_tax_rate_id', 'default_tax_rate_invalid', 'default_tax_source',
    ]);
  });
});

describe('permissions', () => {
  it('refuses each REST operation without its permission and allows it with it', async () => {
    await connect(A, ACCOUNT.A);
    for (const operation of operations(A)) {
      for (const missing of operation.needs) {
        const lacking = await seedCaller(A.tenant, EVERY_GRANT.filter(([r, a]) => !(r === missing[0] && a === missing[1])));
        const refused = await operation.run(lacking);
        expect(refused.status, `${operation.name} without ${missing.join(':')}`).toBe(403);
      }
      await connect(A, ACCOUNT.A);
      const allowed = await operation.run(await seedCaller(A.tenant, operation.needs));
      expect(allowed.status, `${operation.name}: ${allowed.text}`).toBe(200);
    }
  }, 300_000);

  it('applies the same rules to each server action, and refuses client portal users', async () => {
    await connect(A, ACCOUNT.A);
    for (const operation of actionOperations(A)) {
      for (const missing of operation.needs) {
        const lacking = await seedCaller(A.tenant, EVERY_GRANT.filter(([r, a]) => !(r === missing[0] && a === missing[1])));
        const refused = await asUser(lacking, operation.run);
        expect(refused, `${operation.name} without ${missing.join(':')}`).toHaveProperty('permissionError');
      }
      await connect(A, ACCOUNT.A);
      const allowed = await asUser(await seedCaller(A.tenant, operation.needs), operation.run);
      expect(allowed, operation.name).not.toHaveProperty('permissionError');
      expect(allowed, operation.name).not.toHaveProperty('actionError');
    }

    const portal = await seedCaller(A.tenant, EVERY_GRANT);
    await db('users').where({ tenant: A.tenant, user_id: portal.userId }).update({ user_type: 'client' });
    portal.userType = 'client';
    for (const operation of actionOperations(A)) {
      const refused = await asUser(portal, operation.run);
      expect(refused, `portal ${operation.name}`).toHaveProperty('permissionError');
    }
  }, 300_000);
});

describe('credentials cannot be read back', () => {
  it('appear in no response or log, on success or failure', async () => {
    const seen: string[] = [];
    const keep = <T extends { text: string }>(response: T) => { seen.push(response.text); return response; };
    const keepResult = async <T>(result: Promise<T>) => { const value = await result; seen.push(JSON.stringify(value)); return value; };
    logged.length = 0;

    expect(keep(await api.settings(A.admin)).body.data.avalara).toEqual({ available: true, connected: false, endpoint_overridden: false });
    expect(keep(await api.test(A.admin)).body.data).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(keep(await api.save(A.admin, ACCOUNT.A)).body.data).toEqual({ connected: true });
    expect(keep(await api.settings(A.admin)).body.data.avalara.connected).toBe(true);
    expect(keep(await api.test(A.admin)).body.data).toEqual({ ok: true, endpoint_overridden: false });
    await keepResult(asUser(A.admin, () => actions.saveAvalaraCredentials(ACCOUNT.A)));
    await keepResult(asUser(A.admin, () => actions.getTaxProviderSettings()));
    await keepResult(asUser(A.admin, () => actions.testAvalaraConnection()));

    // A wrong key, then a wrong company code: Avalara's own message names the latter.
    for (const wrong of [{ licenseKey: WRONG.licenseKey }, { companyCode: WRONG.companyCode }]) {
      keep(await api.save(A.admin, { ...ACCOUNT.A, ...wrong }));
      expect(keep(await api.test(A.admin)).body.data).toMatchObject({ ok: false, reason: 'bad_credentials' });
      expect(await keepResult(asUser(A.admin, () => actions.testAvalaraConnection()))).toMatchObject({ ok: false });
    }

    // Vendor errors that quote everything back.
    await connect(A, ACCOUNT.A);
    const echo = `${ACCOUNT.A.accountId} ${ACCOUNT.A.licenseKey} ${ACCOUNT.A.companyCode}`;
    for (const [status, expected] of [[500, 502], [400, 422]] as const) {
      h.intercept(async () => new Response(JSON.stringify({ error: { code: 'Echo', message: echo } }), { status }));
      expect(keep(await api.codes(A.admin)).status).toBe(expected);
      expect(keep(await api.clientAddress(A.admin, A.clientId)).status).toBe(expected);
      expect(keep(await api.locationAddress(A.admin, A.clientId, A.locationId)).status).toBe(expected);
      expect(keep(await api.test(A.admin)).body.data.ok).toBe(false);
      await keepResult(asUser(A.admin, () => actions.searchAvalaraTaxCodes({ query: 'personal' })));
      await keepResult(asUser(A.admin, () => actions.checkClientTaxAddress(A.clientId)));
    }
    h.intercept(null);

    // Refused input.
    const badEnvironment = keep(await api.save(A.admin, { ...ACCOUNT.A, environment: WRONG.environment }));
    expect(badEnvironment.status).toBe(400);
    expect(badEnvironment.body.error.details).toMatchObject({ fields: ['environment'] });
    expect(keep(await api.save(A.admin, { ...ACCOUNT.A, companyCode: '  ' })).status).toBe(400);
    expect(keep(await api.save(A.admin, `{"licenseKey":"${ACCOUNT.A.licenseKey}"`)).status).toBe(400);
    expect(keep(await api.save(A.admin, [ACCOUNT.A])).status).toBe(400);
    await keepResult(asUser(A.admin, () => actions.saveAvalaraCredentials({ ...ACCOUNT.A, environment: WRONG.environment as never })));

    // Existing settings reads, and clearing.
    await keepResult(asUser(A.admin, () => getTenantTaxSettings()));
    await keepResult(asUser(A.admin, () => getClientTaxSettings(A.clientId)));
    keep(await call(serviceRoute.GET, A.admin, 'GET', `/api/v1/services/${A.serviceId}`));
    keep(await api.client(A.admin, A.clientId));
    expect(keep(await api.clear(A.admin)).body.data.connected).toBe(false);
    await keepResult(asUser(A.admin, () => actions.clearAvalaraCredentials()));

    for (const secret of SECRET_STRINGS) {
      expect(seen.filter((text) => text.includes(secret)), `response containing ${secret}`).toEqual([]);
      expect(logged.filter((line) => line.includes(secret)), `log containing ${secret}`).toEqual([]);
    }
    expect(seen.join('\n')).not.toMatch(/sandbox|production/i);
  }, 120_000);

  it('does not report an unreadable secret store as not connected', async () => {
    await connect(A, ACCOUNT.A);
    await withUnreadableSecret(A, async () => {
      const status = await api.settings(A.admin);
      expect(status.status).toBe(502);
      expect(status.text).not.toContain('"connected"');
      expect((await api.test(A.admin)).body.data).toMatchObject({ ok: false, reason: 'unavailable', endpoint_overridden: false });
    });
  });

  it('says when the deployment overrides the environment\'s address', async () => {
    process.env.AVATAX_API_BASE_URL = 'https://sandbox-rest.avatax.com';
    try {
      // Failed tests say so too: never connected, incomplete credentials, unreadable store.
      const notConnected = { ok: false, reason: 'not_connected', endpoint_overridden: true };
      expect((await api.settings(A.admin)).body.data.avalara).toMatchObject({ connected: false, endpoint_overridden: true });
      expect((await api.test(A.admin)).body.data).toMatchObject(notConnected);
      expect(await asUser(A.admin, () => actions.testAvalaraConnection())).toMatchObject(notConnected);
      await h.store(A.tenant, '{}');
      expect((await api.test(A.admin)).body.data).toMatchObject(notConnected);
      await withUnreadableSecret(A, async () => {
        expect((await api.test(A.admin)).body.data).toMatchObject({ ok: false, reason: 'unavailable', endpoint_overridden: true });
      });

      await connect(A, ACCOUNT.A);
      expect((await api.settings(A.admin)).body.data.avalara.endpoint_overridden).toBe(true);
      expect((await api.test(A.admin)).body.data).toEqual({ ok: true, endpoint_overridden: true });
    } finally {
      delete process.env.AVATAX_API_BASE_URL;
    }
  });
});

describe('tenant isolation', () => {
  it('each tenant reaches only its own account, and clearing one leaves the other', async () => {
    await connect(A, ACCOUNT.A);
    await connect(B, ACCOUNT.B);
    const basic = (a: { accountId: string; licenseKey: string }) =>
      `Basic ${Buffer.from(`${a.accountId}:${a.licenseKey}`).toString('base64')}`;

    for (const [f, account, host, other] of [
      [A, ACCOUNT.A, 'sandbox-rest.avatax.com', B],
      [B, ACCOUNT.B, 'rest.avatax.com', A],
    ] as const) {
      vendorCalls.length = 0;
      expect((await api.test(f.admin)).body.data.ok).toBe(true);
      const codes = await api.codes(f.admin);
      expect(codes.body.data).toEqual([{ code: 'P0000000', description: 'Tangible personal property (TPP)' }]);
      const address = await api.clientAddress(f.admin, f.clientId);
      expect(address.body.data.suggestions).toEqual([expect.objectContaining({ line1: '1 MAIN ST', countryCode: 'US' })]);
      expect((await api.locationAddress(f.admin, f.clientId, f.locationId)).status).toBe(200);
      expect(vendorCalls.length).toBeGreaterThanOrEqual(5);
      expect(new Set(vendorCalls.map((c) => c.host))).toEqual(new Set([host]));
      expect(new Set(vendorCalls.map((c) => c.authorization))).toEqual(new Set([basic(account)]));

      vendorCalls.length = 0;
      for (const response of [
        await api.client(f.admin, other.clientId),
        await api.setClient(f.admin, other.clientId, 'none'),
        await api.clientAddress(f.admin, other.clientId),
        await api.locationAddress(f.admin, other.clientId, other.locationId),
        await api.locationAddress(f.admin, f.clientId, other.locationId),
        await api.serviceCode(f.admin, other.serviceId),
        await api.setServiceCode(f.admin, other.serviceId, 'NT'),
      ]) {
        expect(response.status, response.text).toBe(404);
      }
      expect(vendorCalls).toEqual([]);
    }
    expect(await db('client_tax_settings').whereIn('tenant', [A.tenant, B.tenant])).toEqual([]);

    expect((await api.clear(A.admin)).status).toBe(200);
    expect((await api.test(A.admin)).body.data).toMatchObject({ ok: false, reason: 'not_connected' });
    expect((await api.codes(A.admin)).status).toBe(422);
    expect((await api.test(B.admin)).body.data.ok).toBe(true);
  });

  it('refuses a location of another client, and a client outside the caller\'s scope', async () => {
    await connect(A, ACCOUNT.A);
    const otherClient = await seedClient(A.tenant);
    const otherLocation = await seedLocation(A.tenant, otherClient);
    expect((await api.locationAddress(A.admin, A.clientId, otherLocation)).status).toBe(404);

    const narrowed = await seedCaller(A.tenant, EVERY_GRANT);
    const [bundleId, revisionId] = [uuidv4(), uuidv4()];
    await insert(A.tenant, 'authorization_bundles', { bundle_id: bundleId, bundle_key: `tax-${bundleId.slice(0, 8)}`, name: 'One client', is_system: false, status: 'active' });
    await insert(A.tenant, 'authorization_bundle_revisions', { revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published' });
    await db('authorization_bundles').where({ tenant: A.tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
    await insert(A.tenant, 'authorization_bundle_rules', {
      bundle_id: bundleId, revision_id: revisionId, resource_type: 'client', action: 'read', template_key: 'selected_clients',
      effect: 'narrow', config: JSON.stringify({ selectedClientIds: [otherClient] }), position: 0,
    });
    await insert(A.tenant, 'authorization_bundle_assignments', { bundle_id: bundleId, target_type: 'user', target_id: narrowed.userId, status: 'active' });

    expect((await api.client(narrowed, otherClient)).status).toBe(200);
    for (const response of [
      await api.client(narrowed, A.clientId),
      await api.setClient(narrowed, A.clientId, 'none'),
      await api.clientAddress(narrowed, A.clientId),
      await api.locationAddress(narrowed, A.clientId, A.locationId),
    ]) {
      expect(response.status, response.text).toBe(404);
    }
    expect(await asUser(narrowed, () => actions.getClientTaxProvider(A.clientId))).toEqual({ actionError: 'Client not found' });
  });
});

describe('settings round trip', () => {
  const resolve = (clientId: string) => resolveEffectiveTaxProvider(db, A.tenant, clientId);

  it('resolves the default, override, none and inherit, on the default profile only', async () => {
    const notConnected = await api.updateSettings(A.admin, { default_tax_provider: 'avalara' });
    expect(notConnected.status).toBe(422);
    await connect(A, ACCOUNT.A);
    const clientId = await seedClient(A.tenant);

    // No profile and no settings row: inherit, and saying so writes nothing.
    expect((await api.setClient(A.admin, clientId, null)).body.data).toMatchObject({ tax_provider_override: null });
    expect(await db('client_billing_profiles').where({ tenant: A.tenant, client_id: clientId })).toEqual([]);

    const saved = await api.updateSettings(A.admin, { default_tax_provider: 'avalara', default_provider_tax_code: ' P0000000 ' });
    expect(saved.body.data).toMatchObject({ default_tax_provider: 'avalara', default_provider_tax_code: 'P0000000' });
    expect(await resolve(clientId)).toEqual({ providerId: 'avalara', source: 'tenant_default' });

    const none = await api.setClient(A.admin, clientId, 'none');
    expect(none.body.data).toMatchObject({ tax_provider_override: 'none' });
    expect(none.body.data.effective).toEqual({ provider_id: null, source: 'client_override' });
    expect(await resolve(clientId)).toEqual({ providerId: null, source: 'client_override' });

    // A second profile keeps its own row through every change.
    const defaultProfile = await db('client_billing_profiles').where({ tenant: A.tenant, client_id: clientId }).first('billing_profile_id');
    const secondProfile = uuidv4();
    await insert(A.tenant, 'client_billing_profiles', {
      billing_profile_id: secondProfile, client_id: clientId, name: 'Second', is_default: false, is_active: true,
    });
    await insert(A.tenant, 'client_tax_settings', {
      client_id: clientId, billing_profile_id: secondProfile, is_reverse_charge_applicable: true, tax_provider_override: 'untouched',
    });
    const rows = () => db('client_tax_settings').where({ tenant: A.tenant, client_id: clientId })
      .select('billing_profile_id', 'tax_provider_override', 'is_reverse_charge_applicable')
      .then((all) => new Map(all.map((row) => [row.billing_profile_id, row])));

    for (const [value, stored, resolved] of [
      ['avalara', 'avalara', { providerId: 'avalara', source: 'client_override' }],
      [null, null, { providerId: 'avalara', source: 'tenant_default' }],
      ['none', 'none', { providerId: null, source: 'client_override' }],
    ] as const) {
      expect((await api.setClient(A.admin, clientId, value)).status).toBe(200);
      expect((await api.client(A.admin, clientId)).body.data.tax_provider_override).toBe(stored);
      expect(await resolve(clientId)).toEqual(resolved);
      const current = await rows();
      expect(current.get(defaultProfile!.billing_profile_id)?.tax_provider_override).toBe(stored);
      expect(current.get(secondProfile)).toMatchObject({ tax_provider_override: 'untouched', is_reverse_charge_applicable: true });
    }

    // Clearing the default is separate from the tax code, and each is kept.
    const cleared = await api.updateSettings(A.admin, { default_tax_provider: null });
    expect(cleared.body.data).toMatchObject({ default_tax_provider: null, default_provider_tax_code: 'P0000000' });
    expect(await resolve(A.clientId)).toEqual({ providerId: null, source: 'none' });
  });

  describe('a client with no tax settings row', () => {
    const rateId = uuidv4();
    const taxState = async (clientId: string) => ({
      settings: await db('client_tax_settings').where({ tenant: A.tenant, client_id: clientId })
        .select('tax_provider_override', 'is_reverse_charge_applicable'),
      rates: await db('client_tax_rates').where({ tenant: A.tenant, client_id: clientId })
        .select('tax_rate_id', 'is_default', 'location_id'),
      profiles: (await db('client_billing_profiles').where({ tenant: A.tenant, client_id: clientId })).length,
    });

    beforeEach(async () => {
      await insert(A.tenant, 'tax_regions', { region_code: 'US-WA', region_name: 'Washington', is_active: true });
      await insert(A.tenant, 'tax_rates', {
        tax_rate_id: rateId, region_code: 'US-WA', tax_percentage: 9, description: 'WA', start_date: '2020-01-01', is_active: true,
      });
      await insert(A.tenant, 'tenant_settings', { default_tax_rate_id: rateId });
    });

    afterEach(async () => {
      await db('tenant_settings').where({ tenant: A.tenant }).del();
      for (const table of ['client_tax_rates', 'tax_rates', 'tax_regions']) await db(table).where({ tenant: A.tenant }).del();
    });

    it('gets its default tax along with the override, and only once', async () => {
      const clientId = await seedClient(A.tenant);
      expect(await taxState(clientId)).toEqual({ settings: [], rates: [], profiles: 0 });

      expect((await api.setClient(A.admin, clientId, 'none')).status).toBe(200);
      const rates = [{ tax_rate_id: rateId, is_default: true, location_id: null }];
      expect(await taxState(clientId)).toEqual({
        settings: [{ tax_provider_override: 'none', is_reverse_charge_applicable: false }], rates, profiles: 1,
      });

      await connect(A, ACCOUNT.A);
      expect((await api.setClient(A.admin, clientId, 'avalara')).status).toBe(200);
      expect(await taxState(clientId)).toMatchObject({ settings: [{ tax_provider_override: 'avalara' }], rates });
    });

    it('is refused with nothing saved when the default rate cannot be used', async () => {
      await db('tax_rates').where({ tenant: A.tenant, tax_rate_id: rateId }).update({ is_active: false });
      const clientId = await seedClient(A.tenant);

      const refused = await api.setClient(A.admin, clientId, 'none');
      expect(refused.status).toBe(422);
      expect(refused.body.error.details).toEqual({ reason: 'invalid_default_tax_rate' });
      expect(refused.body.error.message).toMatch(/nothing was saved.*Select a different default tax rate/);
      const action = await asUser(A.admin, () => actions.setClientTaxProvider(clientId, 'none'));
      expect(JSON.stringify(action)).toContain('nothing was saved');
      expect(await taxState(clientId)).toEqual({ settings: [], rates: [], profiles: 0 });

      // A client that already has a row is not affected by the tenant's rate.
      await db('tax_rates').where({ tenant: A.tenant, tax_rate_id: rateId }).update({ is_active: true });
      expect((await api.setClient(A.admin, clientId, 'none')).status).toBe(200);
      await db('tax_rates').where({ tenant: A.tenant, tax_rate_id: rateId }).update({ is_active: false });
      expect((await api.setClient(A.admin, clientId, null)).status).toBe(200);
    });
  });

  it('keeps choices when credentials are cleared, and reports them', async () => {
    await connect(A, ACCOUNT.A);
    await api.updateSettings(A.admin, { default_tax_provider: 'avalara' });
    await api.setClient(A.admin, A.clientId, 'avalara');

    expect((await api.clear(A.admin)).body.data).toEqual({
      connected: false, still_selected: { tenant_default: true, client_overrides: 1 },
    });
    expect((await api.settings(A.admin)).body.data.default_tax_provider).toBe('avalara');
    expect(await resolve(A.clientId)).toEqual({ providerId: 'avalara', source: 'client_override' });
    // Re-saving an unchanged choice needs no credentials.
    expect((await api.updateSettings(A.admin, { default_tax_provider: 'avalara' })).status).toBe(200);
    expect((await api.setClient(A.admin, A.clientId, 'avalara')).status).toBe(200);
  });

  it('stores a service code, returns unresolved addresses as results and rejects unknown providers', async () => {
    await connect(A, ACCOUNT.A);
    expect((await api.setServiceCode(A.admin, A.serviceId, ' NT ')).body.data.provider_tax_code).toBe('NT');
    expect((await api.serviceCode(A.admin, A.serviceId)).body.data.provider_tax_code).toBe('NT');
    expect((await api.setServiceCode(A.admin, A.serviceId, null)).body.data.provider_tax_code).toBeNull();

    h.sandbox.config.unresolvablePostalCodes = ['00000'];
    const locationId = await seedLocation(A.tenant, A.clientId, { postal_code: '00000' });
    const unresolved = await api.locationAddress(A.admin, A.clientId, locationId);
    expect(unresolved.status).toBe(200);
    expect(unresolved.body.data).toMatchObject({
      address: { postalCode: '00000' }, suggestions: [], messages: [{ severity: 'Error', summary: 'The address could not be found.' }],
    });
    expect((await db('client_locations').where({ tenant: A.tenant, location_id: locationId }).first()).address_line1).toBe('1 Main St');

    for (const value of ['taxjar', 'Avalara']) {
      expect((await api.updateSettings(A.admin, { default_tax_provider: value })).status, value).toBe(400);
      expect((await api.setClient(A.admin, A.clientId, value)).status, value).toBe(400);
    }
    expect((await api.updateSettings(A.admin, {})).status).toBe(400);
  });
});

describe('published response schemas', () => {
  const NEW_PATHS = /\/financial\/tax\/(avalara|provider-settings)|\/tax-provider|\/address-check|\/provider-tax-code/;

  /** The registry's document with every object closed, so an undocumented field fails as a missing one does. */
  function strictSchemas() {
    const document = JSON.parse(JSON.stringify(generateBaseDocument({ title: 'Tax', version: '1', edition: 'ee' })));
    const close = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if ('properties' in node) Object.assign(node, { additionalProperties: false });
      Object.values(node).forEach(close);
    };
    close(document.components.schemas);

    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema({ ...document, $id: 'https://alga.test/spec.json' });
    const operations = new Map<string, ReturnType<typeof ajv.compile>>();
    for (const [url, methods] of Object.entries<Record<string, any>>(document.paths)) {
      if (!NEW_PATHS.test(url)) continue;
      for (const [method, operation] of Object.entries(methods)) {
        const { $ref } = operation.responses['200'].content['application/json'].schema;
        operations.set(`${method.toUpperCase()} ${url}`, ajv.compile({ $ref: `https://alga.test/spec.json${$ref}` }));
      }
    }
    return operations;
  }

  it('match real successful responses from every new endpoint exactly', async () => {
    const schemas = strictSchemas();
    const checked = new Set<string>();
    const check = async (operation: string, pending: ReturnType<typeof call>) => {
      const response = await pending;
      expect(response.status, `${operation}: ${response.text}`).toBe(200);
      const validate = schemas.get(operation);
      expect(validate, `${operation} is not registered`).toBeDefined();
      validate!(response.body);
      expect(validate!.errors ?? [], `${operation}: ${response.text}`).toEqual([]);
      checked.add(operation);
      return response.body.data;
    };
    const tax = '/api/v1/financial/tax';
    const client = '/api/v1/clients/{id}';
    const service = '/api/v1/services/{id}/provider-tax-code';
    const testConnection = `POST ${tax}/avalara/test-connection`;

    // Nulls first: nothing set and nothing connected.
    await check(`GET ${tax}/provider-settings`, api.settings(A.admin));
    await check(`GET ${client}/tax-provider`, api.client(A.admin, A.clientId));
    await check(`GET ${service}`, api.serviceCode(A.admin, A.serviceId));
    expect(await check(testConnection, api.test(A.admin))).toMatchObject({ ok: false });

    await check(`PUT ${tax}/avalara/credentials`, api.save(A.admin, ACCOUNT.A));
    expect(await check(testConnection, api.test(A.admin))).toMatchObject({ ok: true });
    await check(`PUT ${tax}/provider-settings`, api.updateSettings(A.admin, { default_tax_provider: 'avalara', default_provider_tax_code: 'NT' }));
    await check(`GET ${tax}/provider-settings`, api.settings(A.admin));
    await check(`PUT ${client}/tax-provider`, api.setClient(A.admin, A.clientId, 'avalara'));
    await check(`GET ${client}/tax-provider`, api.client(A.admin, A.clientId));
    await check(`PUT ${service}`, api.setServiceCode(A.admin, A.serviceId, 'NT'));
    expect(await check(`GET ${tax}/avalara/tax-codes`, api.codes(A.admin))).not.toEqual([]);
    expect((await check(`POST ${client}/tax-provider/address-check`, api.clientAddress(A.admin, A.clientId))).suggestions).not.toEqual([]);
    h.sandbox.config.unresolvablePostalCodes = ['98501'];
    expect((await check(
      `POST ${client}/locations/{locationId}/address-check`, api.locationAddress(A.admin, A.clientId, A.locationId),
    )).messages).not.toEqual([]);
    await check(`DELETE ${tax}/avalara/credentials`, api.clear(A.admin));

    expect([...checked].sort()).toEqual([...schemas.keys()].sort());

    // The check itself refuses a renamed field, which is one missing and one undocumented.
    const validate = schemas.get(`GET ${client}/tax-provider`)!;
    const data = { client_id: A.clientId, tax_provider_override: null };
    expect(validate({ data: { ...data, effective: { provider_id: null, source: 'none' } } })).toBe(true);
    expect(validate({ data: { ...data, effective: { providerId: null, source: 'none' } } })).toBe(false);
  }, 120_000);
});

describe('Community build', () => {
  it('refuses Avalara without importing Enterprise code', async () => {
    unregister();
    const edition = { EDITION: process.env.EDITION, NEXT_PUBLIC_EDITION: process.env.NEXT_PUBLIC_EDITION };
    delete process.env.EDITION;
    delete process.env.NEXT_PUBLIC_EDITION;
    try {
      const write = vi.spyOn(h.secrets, 'setTenantSecret');
      const save = await api.save(A.admin, ACCOUNT.A);
      expect(save.status).toBe(422);
      expect(save.body.error.message).toBe('Avalara is only available in the Enterprise Edition.');
      for (const response of [
        await api.updateSettings(A.admin, { default_tax_provider: 'avalara' }),
        await api.setClient(A.admin, A.clientId, 'avalara'),
      ]) {
        expect(response.status).toBe(400);
        expect(response.body.error.message).toBe('Avalara is only available in the Enterprise Edition.');
      }
      for (const response of [await api.test(A.admin), await api.codes(A.admin), await api.clientAddress(A.admin, A.clientId), await api.clear(A.admin)]) {
        expect(response.status).toBe(422);
      }
      expect((await api.settings(A.admin)).body.data.avalara).toMatchObject({ available: false, connected: false });
      // "none" and inherit still work.
      expect((await api.setClient(A.admin, A.clientId, 'none')).status).toBe(200);
      expect(write).not.toHaveBeenCalled();
      expect(vendorCalls).toEqual([]);
      expect(enterpriseImports.count).toBe(0);
      write.mockRestore();

      // The guard above can see an import: an Enterprise build does make one.
      process.env.EDITION = 'ee';
      await api.settings(A.admin);
      expect(enterpriseImports.count).toBe(1);
    } finally {
      for (const [name, value] of Object.entries(edition)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
