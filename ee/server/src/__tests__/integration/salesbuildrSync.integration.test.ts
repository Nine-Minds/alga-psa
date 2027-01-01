/**
 * The whole Salesbuildr path end to end: the real server actions, the real job
 * the Temporal worker runs, and the algasim Salesbuildr emulator over HTTP,
 * against a real migrated database.
 *
 * Only the session, the permission kernel and the job runner are replaced. The
 * runner records what was queued; the test then runs the job itself, the way
 * the worker does.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import { EmulatorHost } from '@alga-psa/emulator-host';
import salesbuildr, { SALESBUILDR_DEFAULT_API_KEY, type SalesbuildrEmulatorCore } from '@alga-psa/emulator-salesbuildr';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const h = vi.hoisted(() => ({
  db: null as unknown as Knex,
  secrets: new Map<string, string>(),
  denied: new Set<string>(),
  queued: [] as Array<{ name: string; data: any }>,
  schedules: [] as Array<{ name: string; data: any; cron: string; key: string }>,
  cancelled: [] as string[],
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return { ...actual, createTenantKnex: async (tenant?: string) => ({ knex: h.db, tenant: tenant ?? null }) };
});
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => h.db }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (_tenant: string, name: string) => h.secrets.get(name),
    setTenantSecret: async (_tenant: string, name: string, value: string | null) => {
      if (value === null) h.secrets.delete(name);
      else h.secrets.set(name, value);
    },
  }),
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: any) => handler }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_user: unknown, resource: string, verb: string) => !h.denied.has(`${resource}:${verb}`) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({
  initializeJobRunner: async () => ({
    scheduleJob: async (name: string, data: any) => { h.queued.push({ name, data }); return { jobId: randomUUID(), externalId: null }; },
    scheduleRecurringJob: async (name: string, data: any, cron: string, options: { singletonKey: string }) => {
      const jobId = randomUUID();
      h.schedules.push({ name, data, cron, key: options.singletonKey });
      await h.db('jobs').insert({
        tenant: data.tenantId, job_id: jobId, type: name, status: 'queued', external_id: options.singletonKey,
        metadata: JSON.stringify({ recurring: true, singletonKey: options.singletonKey, interval: cron }), created_at: new Date(), updated_at: new Date(),
      });
      return { jobId, externalId: options.singletonKey };
    },
    cancelJob: async (jobId: string) => {
      h.cancelled.push(jobId);
      await h.db('jobs').where({ job_id: jobId }).update({ external_id: null, status: 'completed' });
      return true;
    },
  }),
}));

const actions = await import('../../lib/actions/integrations/salesbuildrActions') as unknown as Record<string, (...args: any[]) => Promise<any>>;
const { runSalesbuildrSyncJob } = await import('@alga-psa/ee-salesbuildr/lib/job');
const { salesbuildrCron } = await import('@alga-psa/ee-salesbuildr/lib/schedule');

const HOST = 'https://wonderland.salesbuildr.com';
const tenant = randomUUID();
const user = { user_id: randomUUID(), tenant, user_type: 'internal' } as any;
const ctx = { tenant };
const id = () => randomUUID();

let host: EmulatorHost;
let core: SalesbuildrEmulatorCore;
let db: Knex;
let previousBase: string | undefined;

const table = (name: string) => tenantDb(db, tenant).table(name);

async function call(name: string, ...args: any[]) {
  const result = await actions[name](user, ctx, ...args);
  if (!result.success) throw new Error(`${name}: ${result.error} ${result.detail ?? ''}`);
  return result.data;
}

async function sync(options: { executionId?: string; attempt?: number; budgetMs?: number; signal?: AbortSignal } = {}) {
  const row = await table('salesbuildr_integrations').first('integration_id');
  core.requests.length = 0;
  return runSalesbuildrSyncJob({ tenantId: tenant, integrationId: row.integration_id }, { executionId: options.executionId ?? id(), attempt: options.attempt ?? 1, ...options });
}
const writes = () => core.requests.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path.split('/').slice(1, 3).join('/')}`);
const link = (entity: string, algaId: string) => table('tenant_external_entity_mappings')
  .where({ integration_type: 'salesbuildr', alga_entity_type: entity, alga_entity_id: algaId }).first();

let serviceTypeId: string;
let categoryId: string;
let warehouse: string;

async function addClient(name: string, patch: Record<string, unknown> = {}) {
  const clientId = id();
  await table('clients').insert({ tenant, client_id: clientId, client_name: name, billing_cycle: 'monthly', ...patch });
  return clientId;
}
async function addContact(clientId: string, full_name: string, email: string) {
  const contactId = id();
  await table('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientId, full_name, email, is_inactive: false });
  return contactId;
}
async function addProduct(name: string, sku: string | null, rate: number | null, patch: Record<string, unknown> = {}) {
  const serviceId = id();
  await table('service_catalog').insert({
    tenant, service_id: serviceId, service_name: name, sku, item_kind: 'product', billing_method: 'usage', custom_service_type_id: serviceTypeId,
    category_id: categoryId, unit_of_measure: 'each', default_rate: rate ?? 0, cost: 5000, cost_currency: 'USD', is_active: true, ...patch,
  });
  if (rate !== null) await addPrice(serviceId, rate);
  return serviceId;
}
const addPrice = (serviceId: string, rate: number, patch: Record<string, unknown> = {}) => table('service_prices').insert({
  tenant, service_id: serviceId, currency_code: 'USD', rate, effective_date: '1970-01-01', display_order: 0, ...patch,
});
async function trackStock(serviceId: string, onHand: number, patch: Record<string, unknown> = {}) {
  await table('product_inventory_settings').insert({ tenant, service_id: serviceId, track_stock: true, average_cost: 4200, cost_currency: 'USD', ...patch });
  await table('stock_levels').insert({ tenant, service_id: serviceId, location_id: warehouse, quantity_on_hand: onHand, reserved_quantity: 1, held_quantity: 1 });
}

/** Connect, match, accept everything and finish setup, leaving a synced tenant. */
async function connectAndFinish() {
  await call('saveSalesbuildrConnectionAction', { host: HOST, apiKey: SALESBUILDR_DEFAULT_API_KEY });
  await call('testSalesbuildrConnection');
  const category = [...core.categories.values()][0];
  const status = await call('getSalesbuildrStatus');
  await call('saveSalesbuildrSettingsAction', { ...status.settings, defaultCategoryId: category.id });
  await sync();
  await call('confirmSalesbuildrMatches', { entity: 'client' });
  await call('confirmSalesbuildrMatches', { entity: 'service' });
  await call('finishSalesbuildrSetup');
  return sync();
}

beforeAll(async () => {
  db = await createTestDbConnection();
  h.db = db;
  host = new EmulatorHost({ emulators: [salesbuildr], controlPort: 0, ports: { salesbuildr: 0 } });
  const started = await host.start();
  core = host.instance('salesbuildr').core as SalesbuildrEmulatorCore;
  previousBase = process.env.SALESBUILDR_API_BASE_URL;
  process.env.SALESBUILDR_API_BASE_URL = `http://127.0.0.1:${started.ports.salesbuildr}`;

  await db('tenants').insert({ tenant, client_name: 'Salesbuildr Test MSP', email: 'msp@example.test', plan: 'pro' });
  const type = await table('service_types').insert({ tenant, id: id(), name: 'Products', order_number: 1 }).returning('id');
  serviceTypeId = type[0].id;
}, 300_000);

afterAll(async () => {
  if (previousBase === undefined) delete process.env.SALESBUILDR_API_BASE_URL;
  else process.env.SALESBUILDR_API_BASE_URL = previousBase;
  await host?.stop();
  await db?.destroy();
});

beforeEach(async () => {
  core.reset();
  core.clear();
  core.createCategory({ name: 'Hardware' });
  h.secrets.clear();
  h.denied.clear();
  h.queued.length = 0;
  h.schedules.length = 0;
  h.cancelled.length = 0;
  for (const name of ['tenant_external_entity_mappings', 'salesbuildr_integrations', 'jobs', 'stock_levels', 'product_inventory_settings', 'stock_locations',
    'service_prices', 'service_catalog', 'service_categories', 'migration_identity_mappings', 'contacts', 'client_locations', 'clients']) {
    await table(name).delete();
  }
  categoryId = id();
  warehouse = id();
  await table('service_categories').insert({ tenant, category_id: categoryId, category_name: 'Hardware' });
  await table('stock_locations').insert({ tenant, location_id: warehouse, name: 'Warehouse', is_active: true });
}, 60_000);

describe('connection', () => {
  it('stays inactive until a test passes, then schedules itself and queues the first run', async () => {
    await call('saveSalesbuildrConnectionAction', { host: `${HOST}/`, apiKey: SALESBUILDR_DEFAULT_API_KEY });
    expect(await call('getSalesbuildrStatus')).toMatchObject({ host: HOST, hasApiKey: true, isActive: false });
    expect(h.schedules).toEqual([]);
    await call('testSalesbuildrConnection');
    const { integration_id } = await table('salesbuildr_integrations').first();
    expect(h.schedules).toEqual([expect.objectContaining({ name: 'salesbuildr-sync', cron: salesbuildrCron(tenant, 15), key: `salesbuildr-sync:${tenant}:${integration_id}` })]);
    expect(h.queued).toEqual([{ name: 'salesbuildr-sync', data: { tenantId: tenant, integrationId: integration_id, trigger: 'setup' } }]);
  });

  it('reports a refused key and activates nothing', async () => {
    await call('saveSalesbuildrConnectionAction', { host: HOST, apiKey: 'not-the-right-key' });
    expect(await actions.testSalesbuildrConnection(user, ctx)).toMatchObject({ success: false, error: 'unauthorized' });
    expect((await call('getSalesbuildrStatus')).isActive).toBe(false);
  });

  it('never sends a stored key to another account', async () => {
    await call('saveSalesbuildrConnectionAction', { host: HOST, apiKey: SALESBUILDR_DEFAULT_API_KEY });
    expect(await actions.saveSalesbuildrConnectionAction(user, ctx, { host: 'https://other.salesbuildr.com' })).toMatchObject({ error: 'missing_api_key' });
    expect((await call('getSalesbuildrStatus')).host).toBe(HOST);
  });

  it('never returns the key, a cost or an override address', async () => {
    await connectAndFinish();
    const product = await addProduct('Dock', 'D-1', 1999);
    await trackStock(product, 5);
    // Random ids can contain the digits of the cost, so one here always does.
    const collidingId = 'fc255373-3496-4fc8-8aff-ebf1b84200d5';
    await table('stock_locations').insert({ tenant, location_id: collidingId, name: 'Van', is_active: true });
    await sync();
    const returned = JSON.stringify([await call('getSalesbuildrStatus'), await call('listSalesbuildrRecords', { entity: 'service' })]);
    expect(returned).toContain(collidingId);
    const seen = returned.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>');
    for (const secret of [SALESBUILDR_DEFAULT_API_KEY, '127.0.0.1', '"cost"', 'costPrice', '4200']) expect(seen).not.toContain(secret);
  });

  it('converges the schedule when the interval changes and removes key and schedule on disconnect', async () => {
    await connectAndFinish();
    const { settings } = await call('getSalesbuildrStatus');
    h.schedules.length = 0;
    await call('saveSalesbuildrSettingsAction', { ...settings, intervalMinutes: 30 });
    expect([h.cancelled.length, h.schedules.map((entry) => entry.cron)]).toEqual([1, [salesbuildrCron(tenant, 30)]]);
    await call('disconnectSalesbuildr');
    expect([h.cancelled.length, h.secrets.size]).toEqual([2, 0]);
    expect(await sync()).toMatchObject({ outcome: 'skipped', reason: 'inactive' });
    expect(core.requests).toEqual([]);
  });

  it('restores the links when the same account is connected again', async () => {
    const client = await addClient('Wonderland');
    await connectAndFinish();
    const before = await link('client', client);
    await call('disconnectSalesbuildr');
    await call('saveSalesbuildrConnectionAction', { host: HOST, apiKey: SALESBUILDR_DEFAULT_API_KEY });
    await call('testSalesbuildrConnection');
    expect(await sync()).toMatchObject({ outcome: 'completed' });
    expect(writes()).toEqual([]);
    expect((await link('client', client)).external_entity_id).toBe(before.external_entity_id);
  });
});

describe('first connection', () => {
  it('only matches before the review, then links, creates and excludes as decided', async () => {
    const byId = await addClient('Wonderland Tea');
    const byName = await addClient('emerald city');
    const twins = await addClient('Tweedle');
    const fresh = await addClient('Brand New', { lifecycle_status: 'prospect' });
    const excluded = await addClient('Keep Out');
    const merged = await addClient('Merged Away', { merged_into_client_id: byId });
    await table('migration_identity_mappings').insert({ tenant, namespace: 'connectwise:acme', entity_type: 'organization', source_record_id: '250', target_entity_type: 'client', target_entity_id: byId });
    const wonderland = core.seed('company', {
      name: 'Old Wonderland', type: 'customer', externalIdentifiers: { connectwise: '250' },
      deliveryAddresses: [{ id: 'typed', externalIdentifier: null, street: 'Typed here', apartment: '', city: '', zip: '', state: '', country: '', companyName: '', contactName: '', listed: true }],
    });
    const emerald = core.seed('company', { name: 'Emerald City', type: 'customer' });
    core.seed('company', { name: 'Tweedle' });
    core.seed('company', { name: 'TWEEDLE' });
    const product = await addProduct('Dock', 'D-1', 1999);
    const vendorProduct = core.seed('product', { name: 'Their dock', mpn: 'D-1', listed: true });

    await call('saveSalesbuildrConnectionAction', { host: HOST, apiKey: SALESBUILDR_DEFAULT_API_KEY });
    await call('testSalesbuildrConnection');
    expect(await sync()).toMatchObject({ outcome: 'completed' });
    expect(writes()).toEqual([]);

    const rows = (await call('listSalesbuildrRecords', { entity: 'client' })).rows;
    const row = (algaId: string) => rows.find((entry: any) => entry.algaId === algaId);
    expect(row(byId)).toMatchObject({ status: 'proposed', matchSource: 'source_id', candidates: [{ id: wonderland.id }] });
    expect(row(byName)).toMatchObject({ status: 'proposed', matchSource: 'name', candidates: [{ id: emerald.id }] });
    expect(row(twins).candidates).toHaveLength(2);
    expect(row(fresh)).toMatchObject({ status: 'create', externalId: null });
    expect(row(merged)).toBeUndefined();
    expect(rows.map((entry: any) => entry.name)).toEqual(['Brand New', 'emerald city', 'Keep Out', 'Tweedle', 'Wonderland Tea']);

    expect(await call('confirmSalesbuildrMatches', { entity: 'client' })).toEqual({ confirmed: 2, remaining: false });
    await call('confirmSalesbuildrMatches', { entity: 'service' });
    await call('decideSalesbuildrRecord', { entity: 'client', algaId: excluded, decision: { type: 'exclude' } });
    expect(core.requests.filter((request) => request.method !== 'GET')).toEqual([]);

    await call('finishSalesbuildrSetup');
    expect(await sync()).toMatchObject({ outcome: 'completed' });
    expect(core.records.company.get(wonderland.id)).toMatchObject({
      name: 'Wonderland Tea', externalIdentifier: `alga-${byId}`, externalIdentifiers: { connectwise: '250', 'public-api': `alga-${byId}` },
      deliveryAddresses: [expect.objectContaining({ street: 'Typed here' })],
    });
    expect(core.findByExt('company', `alga-${fresh}`)).toMatchObject({ name: 'Brand New', type: 'prospect' });
    expect(core.findByExt('company', `alga-${excluded}`)).toBeUndefined();
    expect(core.findByExt('company', `alga-${twins}`)).toBeUndefined();
    expect(core.records.product.get(vendorProduct.id)).toMatchObject({ name: 'Dock', price: 19.99, cost: 50, externalIdentifier: `alga-${product}` });
    expect((await call('getSalesbuildrStatus')).counts.client).toEqual({ linked: 3, pending: 0, review: 1, failed: 0, excluded: 1 });
  });

  it('proposes contacts by email within a linked company and creates the rest', async () => {
    const client = await addClient('Wonderland');
    const company = core.seed('company', { name: 'Wonderland' });
    const other = core.seed('company', { name: 'Elsewhere' });
    const hatter = core.seed('contact', { email: 'Hatter@tea.test', firstName: 'Mad', lastName: 'Hatter', companyId: company.id });
    core.seed('contact', { email: 'alice@tea.test', companyId: other.id });
    const known = await addContact(client, 'Mad Hatter', 'hatter@tea.test');
    const fresh = await addContact(client, 'Alice Liddell', 'alice@tea.test');
    await connectAndFinish();
    expect(await link('contact', known)).toMatchObject({ sync_status: 'proposed' });
    expect(core.findByExt('contact', `alga-${fresh}`)).toMatchObject({ firstName: 'Alice', companyId: company.id });
    await call('confirmSalesbuildrMatches', { entity: 'contact' });
    await sync();
    expect(core.records.contact.get(hatter.id)).toMatchObject({ externalIdentifier: `alga-${known}`, companyExtId: `alga-${client}` });
  });

  it('moves our identifier when a pushed record is pointed elsewhere', async () => {
    const client = await addClient('Wonderland');
    const wrong = core.seed('company', { name: 'Wonderland', type: 'customer' });
    const right = core.seed('company', { name: 'Wonderland Holdings', type: 'customer' });
    await connectAndFinish();
    expect(core.records.company.get(wrong.id)!.externalIdentifier).toBe(`alga-${client}`);
    expect((await call('searchSalesbuildrRecords', { entity: 'client', query: 'holdings' })).results).toEqual([{ id: right.id, name: 'Wonderland Holdings', detail: null }]);
    await call('decideSalesbuildrRecord', { entity: 'client', algaId: client, decision: { type: 'link', externalId: right.id, externalName: 'Wonderland Holdings' } });
    await sync();
    expect(core.records.company.get(right.id)!.externalIdentifier).toBe(`alga-${client}`);
    expect(core.records.company.get(wrong.id)!.externalIdentifier).toBe(`released-${wrong.id}`);
    expect(await link('client', client)).toMatchObject({ sync_status: 'synced', external_entity_id: right.id });
  });

  it('refuses to link two records to one company', async () => {
    const first = await addClient('One');
    const second = await addClient('Two');
    const company = core.seed('company', { name: 'Shared' });
    await connectAndFinish();
    await call('decideSalesbuildrRecord', { entity: 'client', algaId: first, decision: { type: 'link', externalId: company.id } });
    expect(await actions.decideSalesbuildrRecord(user, ctx, { entity: 'client', algaId: second, decision: { type: 'link', externalId: company.id } }))
      .toMatchObject({ success: false, error: 'conflict' });
  });
});

describe('delta runs', () => {
  it('sends nothing and writes no link when nothing changed, then only what did', async () => {
    const client = await addClient('Wonderland');
    const contact = await addContact(client, 'Alice Liddell', 'alice@tea.test');
    const products = await Promise.all([1, 2, 3].map((n) => addProduct(`P${n}`, `S-${n}`, 1000 * n)));
    await trackStock(products[0], 10);
    await connectAndFinish();
    const stamp = () => table('tenant_external_entity_mappings').orderBy('id').select('id', 'updated_at');
    const before = await stamp();
    expect(await sync()).toMatchObject({ outcome: 'completed' });
    expect(core.requests).toEqual([]);
    expect(await stamp()).toEqual(before);

    // Neither of these touches the parent row's updated_at.
    await table('client_locations').insert({ tenant, location_id: id(), client_id: client, address_line1: '1 Tea St', city: 'Oz', country_code: 'US', country_name: 'United States', is_default: true, is_billing_address: true });
    await addPrice(products[1], 2500, { effective_date: '2020-01-01' });
    await sync();
    expect(writes()).toEqual(['PUT company/' + (await link('client', client)).external_entity_id, 'PUT product/' + (await link('service', products[1])).external_entity_id]);
    expect(core.findByExt('product', `alga-${products[1]}`)!.price).toBe(25);
    expect((await link('contact', contact)).sync_status).toBe('synced');
  });

  it('deactivates a contact, and one that was deleted, without deleting either', async () => {
    const client = await addClient('Wonderland');
    const leaving = await addContact(client, 'Alice Liddell', 'alice@tea.test');
    const deleted = await addContact(client, 'Mad Hatter', 'hatter@tea.test');
    await connectAndFinish();
    await table('contacts').where({ contact_name_id: leaving }).update({ is_inactive: true });
    await table('contacts').where({ contact_name_id: deleted }).delete();
    await sync();
    for (const [contactId, firstName] of [[leaving, 'Alice'], [deleted, 'Mad']]) {
      expect(core.findByExt('contact', `alga-${contactId}`)).toMatchObject({ isActive: false, firstName });
      expect((await link('contact', contactId)).sync_status).toBe('inactive');
    }
    await sync();
    expect(writes()).toEqual([]);
    await table('contacts').where({ contact_name_id: leaving }).update({ is_inactive: false });
    await sync();
    expect(core.findByExt('contact', `alga-${leaving}`)).toMatchObject({ isActive: true });
  });

  it('unlists a deactivated, deleted or unpriced product and lists it again', async () => {
    const off = await addProduct('Off', 'S-1', 1000);
    const gone = await addProduct('Gone', 'S-2', 1000);
    const unpriced = await addProduct('Unpriced', 'S-3', 1000);
    await connectAndFinish();
    await table('service_catalog').where({ service_id: off }).update({ is_active: false });
    await table('service_prices').where({ service_id: gone }).delete();
    await table('service_catalog').where({ service_id: gone }).delete();
    await addPrice(unpriced, 1000, { effective_date: '2020-01-01', is_retired: true });
    await sync();
    for (const productId of [off, gone, unpriced]) expect(core.findByExt('product', `alga-${productId}`)).toMatchObject({ listed: false });
    expect(core.findByExt('product', `alga-${unpriced}`)!.price).toBe(10);
    expect((await call('listSalesbuildrRecords', { entity: 'service', filter: 'attention' })).rows).toEqual([expect.objectContaining({ algaId: unpriced, issue: 'no_price' })]);
    await sync();
    expect(writes()).toEqual([]);
    await table('service_catalog').where({ service_id: off }).update({ is_active: true });
    await addPrice(unpriced, 1100, { effective_date: '2021-01-01' });
    await sync();
    expect(core.findByExt('product', `alga-${off}`)).toMatchObject({ listed: true });
    expect(core.findByExt('product', `alga-${unpriced}`)).toMatchObject({ listed: true, price: 11 });
  });

  it('leaves a product someone unlisted in Salesbuildr unlisted', async () => {
    const product = await addProduct('Quiet', 'S-1', 1000);
    await connectAndFinish();
    core.findByExt('product', `alga-${product}`)!.listed = false;
    await addPrice(product, 1200, { effective_date: '2020-01-01' });
    await sync();
    expect(core.findByExt('product', `alga-${product}`)).toMatchObject({ price: 12, listed: false });
  });

  it('keeps going past a refused record, does not resend it unchanged, and retries on request', async () => {
    const bad = await addClient('Bad');
    const good = await addClient('Good');
    await connectAndFinish();
    await table('clients').whereIn('client_id', [bad, good]).update({ url: 'https://new.test' });
    core.armFault({ operation: 'PUT /company/:id', status: 400, message: 'website must be a URL', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    expect(await sync()).toMatchObject({ outcome: 'completed', results: { client: { failed: 1, pushed: 1 } } });
    const { rows } = await call('listSalesbuildrRecords', { entity: 'client', filter: 'attention' });
    expect(rows).toEqual([expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'rejected', status: 400, detail: 'website must be a URL' }) })]);
    await sync();
    expect(writes()).toEqual([]);
    await call('decideSalesbuildrRecord', { entity: 'client', algaId: rows[0].algaId, decision: { type: 'retry' } });
    await sync();
    expect(writes()).toHaveLength(1);
    expect((await link('client', rows[0].algaId)).sync_status).toBe('synced');
  });

  it('sends services only when asked, and withdraws them when the setting is turned off', async () => {
    const service = await addProduct('Managed desktop', null, 9900, { item_kind: 'service', billing_method: 'fixed' });
    await connectAndFinish();
    expect(core.findByExt('product', `alga-${service}`)).toBeUndefined();
    const { settings } = await call('getSalesbuildrStatus');
    await call('saveSalesbuildrSettingsAction', { ...settings, includeServices: true });
    await sync();
    expect(core.findByExt('product', `alga-${service}`)).toMatchObject({ term: 'month', price: 99, listed: true });
    await call('saveSalesbuildrSettingsAction', { ...settings, includeServices: false });
    await sync();
    expect(core.findByExt('product', `alga-${service}`)).toMatchObject({ listed: false });
  });
});

describe('stock', () => {
  const inventory = (productId: string) => core.inventories.get(core.findByExt('product', `alga-${productId}`)!.id);

  it('sends available stock of MSP locations at average cost, and an empty list once tracking stops', async () => {
    const product = await addProduct('Dock', 'D-1', 1999);
    const kit = await addProduct('Kit', 'K-1', 2999);
    await trackStock(product, 10);
    await trackStock(kit, 3, { is_kit: true });
    const client = await addClient('Site owner');
    const clientSite = id();
    await table('stock_locations').insert({ tenant, location_id: clientSite, name: 'Client site', is_active: true, client_id: client });
    await table('stock_levels').insert({ tenant, service_id: product, location_id: clientSite, quantity_on_hand: 99 });
    await connectAndFinish();
    expect(inventory(product)).toEqual([{ costPrice: 42, quantity: 8 }]);
    expect(inventory(kit)).toBeUndefined();

    await table('stock_levels').where({ service_id: product, location_id: warehouse }).update({ quantity_on_hand: 12 });
    await sync();
    expect(writes()).toEqual([expect.stringMatching(/^PUT product/)]);
    expect(inventory(product)).toEqual([{ costPrice: 42, quantity: 10 }]);

    await table('product_inventory_settings').where({ service_id: product }).update({ track_stock: false });
    await sync();
    expect(inventory(product)).toEqual([]);
    await sync();
    expect(core.requests).toEqual([]);
  });

  it('sends one entry per mapped location in per-location mode', async () => {
    const product = await addProduct('Dock', 'D-1', 1999);
    await trackStock(product, 10);
    await connectAndFinish();
    const { settings } = await call('getSalesbuildrStatus');
    await call('saveSalesbuildrSettingsAction', { ...settings, stock: { ...settings.stock, mode: 'per_location', locationMap: { [warehouse]: 'SB-1', [id()]: 'not-ours' } } });
    await sync();
    expect(inventory(product)).toEqual([{ costPrice: 42, quantity: 8, locationId: 'SB-1' }]);
  });

  it('reports a product without a usable cost instead of sending 0', async () => {
    const product = await addProduct('Dock', 'D-1', 1999, { cost: null });
    await trackStock(product, 10, { average_cost: null });
    await connectAndFinish();
    expect(inventory(product)).toBeUndefined();
    expect((await call('listSalesbuildrRecords', { entity: 'service', filter: 'attention' })).rows).toEqual([expect.objectContaining({ algaId: product, stockIssue: 'no_cost' })]);
    h.denied.add('inventory:read');
    expect((await call('listSalesbuildrRecords', { entity: 'service' })).rows[0].stockIssue).toBeNull();
  });
});

describe('interruptions', () => {
  it('stops when the rate limit outlasts the run and resumes from its cursor', async () => {
    for (let n = 0; n < 4; n += 1) await addClient(`Client ${n}`);
    const product = await addProduct('Dock', 'D-1', 1999);
    await connectAndFinish();
    await table('service_prices').where({ service_id: product }).update({ rate: 2999 });
    core.armFault({ operation: 'PUT /product/:id', status: 429, message: 'Too many', retryAfterSeconds: 600, loseResponse: false, remaining: 1 });
    expect(await sync({ budgetMs: 5000 })).toMatchObject({ outcome: 'partial', reason: 'rate_limited' });
    const row = await table('salesbuildr_integrations').first();
    expect([row.sync_status, row.cursors.resume.phase, row.run_id]).toEqual(['partial', 'service', null]);
    expect(await sync()).toMatchObject({ outcome: 'completed' });
    expect(writes()).toHaveLength(1);
    expect(core.findByExt('product', `alga-${product}`)!.price).toBe(29.99);
    expect((await table('salesbuildr_integrations').first()).cursors).toEqual({});
  });

  it('creates no duplicate when the answer to a batch is lost', async () => {
    const products = await Promise.all(Array.from({ length: 8 }, (_, n) => addProduct(`P${n}`, `S-${n}`, 1000)));
    core.armFault({ operation: 'POST /product/batch', status: 0, message: '', retryAfterSeconds: null, loseResponse: true, remaining: 1 });
    await connectAndFinish();
    expect(core.records.product.size).toBe(8);
    for (const productId of products) {
      expect((await link('service', productId))).toMatchObject({ sync_status: 'synced', external_entity_id: core.findByExt('product', `alga-${productId}`)!.id });
    }
  });

  it('isolates the one product a batch was refused for', async () => {
    await Promise.all(Array.from({ length: 6 }, (_, n) => addProduct(`P${n}`, `S-${n}`, 1000)));
    core.armFault({ operation: 'POST /product/batch', status: 400, message: 'bad batch', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    core.armFault({ operation: 'PUT /product/ext/:ext', status: 400, message: 'bad product', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    await connectAndFinish();
    expect((await call('getSalesbuildrStatus')).counts.service).toMatchObject({ linked: 5, failed: 1 });
  });

  it('runs once per tenant, takes over its own lost attempt, and a stale one', async () => {
    await connectAndFinish();
    const claim = (run_id: string, ageMs: number) => table('salesbuildr_integrations').update({ run_id, run_heartbeat_at: new Date(Date.now() - ageMs) });
    await claim('other:1', 60_000);
    expect(await sync()).toMatchObject({ outcome: 'skipped', reason: 'already_running' });
    expect(await actions.syncSalesbuildrNow(user, ctx)).toMatchObject({ success: false, error: 'already_running' });
    await claim('mine:1', 60_000);
    expect(await sync({ executionId: 'mine', attempt: 2 })).toMatchObject({ outcome: 'completed' });
    await claim('other:1', 11 * 60_000);
    expect(await sync()).toMatchObject({ outcome: 'completed' });
  });

  it('gives the claim back and asks for a retry when the activity is cancelled', async () => {
    await connectAndFinish();
    const controller = new AbortController();
    controller.abort();
    await expect(sync({ signal: controller.signal })).rejects.toMatchObject({ name: 'SalesbuildrSyncInterruptedError' });
    expect((await table('salesbuildr_integrations').first()).run_id).toBeNull();
  });

  it('skips a suspended tenant and one below the required tier', async () => {
    await connectAndFinish();
    await db('tenants').where({ tenant }).update({ plan: 'solo' });
    expect(await sync()).toMatchObject({ outcome: 'skipped', reason: 'tier' });
    await db('tenants').where({ tenant }).update({ plan: 'pro', suspended_at: new Date(), suspended_reason: 'tenant_cancelled' });
    expect(await sync()).toMatchObject({ outcome: 'skipped', reason: 'tenant_suspended' });
    await db('tenants').where({ tenant }).update({ suspended_at: null, suspended_reason: null });
  });

  it('records why a run failed', async () => {
    await connectAndFinish();
    await addClient('New');
    core.config.apiKey = 'rotated-in-salesbuildr';
    expect(await sync()).toMatchObject({ outcome: 'failed', reason: 'unauthorized' });
    expect(await call('getSalesbuildrStatus')).toMatchObject({ syncStatus: 'failed', syncError: 'unauthorized', running: false });
  });
});
