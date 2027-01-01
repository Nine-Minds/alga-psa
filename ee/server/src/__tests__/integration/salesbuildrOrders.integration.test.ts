import { grantUserPermissions } from '../../../../../server/test-utils/rbacTestHelpers';
/**
 * What comes back from Salesbuildr, end to end: the emulator sends a webhook to
 * the real route over HTTP, the job the worker runs reads the record, and the
 * job the web app runs writes it to a real migrated database.
 *
 * Only the session, the permission kernel, the job runner and the event bus are
 * replaced. Queued jobs are run by the test, the way the two processes do.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { registerJobRunnerAccessor } from '@alga-psa/core/jobRunnerAccessor';
import { tenantDb } from '@alga-psa/db';
import { EmulatorHost } from '@alga-psa/emulator-host';
import salesbuildr, { SALESBUILDR_DEFAULT_API_KEY, sendEvent, type SalesbuildrEmulatorCore } from '@alga-psa/emulator-salesbuildr';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { registerOpportunityCloseGate } from '@alga-psa/opportunities/lib/closeGates';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const h = vi.hoisted(() => ({
  db: null as unknown as Knex,
  secrets: new Map<string, string>(),
  denied: new Set<string>(),
  queued: [] as Array<{ name: string; data: any }>,
  gate: null as { reason: string; refusal?: { code: 'open_commitments'; count: number } } | null,
  gateBroken: false,
}));
const scheduleJob = async (name: string, data: any) => { h.queued.push({ name, data }); return { jobId: randomUUID(), externalId: null }; };

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: async (tenant?: string) => ({ knex: h.db, tenant: tenant ?? null }),
    getConnection: async () => h.db,
    getUserWithRoles: async (userId: string, tenant: string) => ({ ...await h.db('users').where({ tenant, user_id: userId }).first(), roles: [] }),
  };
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
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (user: any, resource: string, verb: string) => !h.denied.has(`${resource}:${verb}`) && !h.denied.has(`${user.user_id} ${resource}:${verb}`) }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: async () => undefined }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({
  initializeJobRunner: async () => ({ scheduleJob, scheduleRecurringJob: async () => ({ jobId: randomUUID(), externalId: 'schedule' }), cancelJob: async () => true }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined), publishWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined),
}));

const actions = await import('../../lib/actions/integrations/salesbuildrActions') as unknown as Record<string, (...args: any[]) => Promise<any>>;
const { runSalesbuildrSyncJob } = await import('@alga-psa/ee-salesbuildr/lib/job');
const { applySalesbuildrInbound } = await import('../../lib/integrations/salesbuildr/applyInbound');
const { POST } = await import('../../app/api/webhooks/salesbuildr/route');

const HOST = 'https://wonderland.salesbuildr.com';
const id = () => randomUUID();

let host: EmulatorHost;
let core: SalesbuildrEmulatorCore;
let db: Knex;
let receiver: http.Server;
let receiverUrl: string;
let previousBase: string | undefined;
let tenant: string;
/** Turns the features on, so everything automatic is recorded as this user. */
let owner: any;
/** Another admin, who only answers the conflicts. */
let chooser: any;
let boardId: string;
let serviceTypeId: string;
let stages: Record<'identified' | 'proposed' | 'verbal' | 'unmapped', string>;

const table = (name: string) => tenantDb(db, tenant).table(name);
const as = async (user: any, name: string, ...args: any[]) => {
  const result = await actions[name](user, { tenant }, ...args);
  if (!result.success) throw new Error(`${name}: ${result.error} ${result.detail ?? ''}`);
  return result.data;
};
const call = (name: string, ...args: any[]) => as(owner, name, ...args);

/** Runs what is queued until nothing is left, as the worker and the web app would. */
async function drain(): Promise<void> {
  for (let guard = 0; h.queued.length > 0; guard += 1) {
    if (guard > 20) throw new Error(`Jobs keep queueing: ${JSON.stringify(h.queued)}`);
    const { name, data } = h.queued.shift()!;
    if (name === 'salesbuildr-apply') await applySalesbuildrInbound(data);
    else expect(await runSalesbuildrSyncJob(data, { executionId: id(), attempt: 1 })).toMatchObject({ outcome: 'completed' });
  }
}
/** One scheduled run and everything that follows from it. */
async function run(): Promise<any> {
  core.requests.length = 0;
  const { integration_id } = await table('salesbuildr_integrations').first('integration_id');
  const result = await runSalesbuildrSyncJob({ tenantId: tenant, integrationId: integration_id }, { executionId: id(), attempt: 1 });
  await drain();
  return result;
}
const opportunityWrites = () => core.requests.filter((request) => request.method !== 'GET' && request.path.startsWith('/opportunity'));
const link = (entity: string, algaId: string) => table('tenant_external_entity_mappings')
  .where({ integration_type: 'salesbuildr', alga_entity_type: entity, alga_entity_id: algaId }).first();

async function addClient(name: string) {
  const clientId = id();
  await table('clients').insert({ tenant, client_id: clientId, client_name: name, billing_cycle: 'monthly' });
  return clientId;
}
async function addProduct(name: string, sku: string, rate: number) {
  const serviceId = id();
  await table('service_catalog').insert({
    tenant, service_id: serviceId, service_name: name, sku, item_kind: 'product', billing_method: 'usage', custom_service_type_id: serviceTypeId,
    unit_of_measure: 'each', default_rate: rate, cost: 5000, cost_currency: 'USD', is_active: true,
  });
  await table('service_prices').insert({ tenant, service_id: serviceId, currency_code: 'USD', rate, effective_date: '1970-01-01', display_order: 0 });
  return serviceId;
}
async function addOpportunity(clientId: string, title: string, patch: Record<string, unknown> = {}) {
  const opportunityId = id();
  await table('opportunities').insert({
    tenant, opportunity_id: opportunityId, opportunity_number: `OPP-${opportunityId.slice(0, 8)}`, client_id: clientId, title, opportunity_type: 'project',
    owner_id: owner.user_id, created_by: owner.user_id, currency_code: 'USD', last_activity_at: new Date(), mrr_cents: 1000, nrr_cents: 50000, ...patch,
  });
  return opportunityId;
}
const opportunity = async (opportunityId: string) => {
  const row = await table('opportunities').where({ opportunity_id: opportunityId }).first();
  return { ...row, mrr_cents: Number(row.mrr_cents), nrr_cents: Number(row.nrr_cents), hardware_cents: Number(row.hardware_cents) };
};
const remoteOf = (opportunityId: string) => core.findByExt('opportunity', `alga-${opportunityId}`)!;
const remoteId = async (entity: string, algaId: string): Promise<string> => (await link(entity, algaId)).external_entity_id;
const changeAlga = (opportunityId: string, patch: Record<string, unknown>) => table('opportunities').where({ opportunity_id: opportunityId }).update({ updated_at: new Date(), ...patch });
const changeRemote = (opportunityId: string, patch: Record<string, unknown>) => core.patch('opportunity', remoteOf(opportunityId).id, patch);

/** Connected, set up, and with the features turned on. */
async function start(features: { intake?: Record<string, unknown>; opportunities?: Record<string, unknown> } = {}) {
  await call('saveSalesbuildrConnectionAction', { host: HOST, apiKey: SALESBUILDR_DEFAULT_API_KEY });
  await call('testSalesbuildrConnection');
  const { settings } = await call('getSalesbuildrStatus');
  const stageMap = { identified: stages.identified, proposed: stages.proposed, verbal: stages.verbal };
  await call('saveSalesbuildrSettingsAction', {
    ...settings, defaultCategoryId: [...core.categories.keys()][0],
    intake: { ...settings.intake, enabled: true, ...features.intake },
    opportunities: { ...settings.opportunities, enabled: true, stageMap, ...features.opportunities },
  });
  h.queued.length = 0;
  await run();
  await call('finishSalesbuildrSetup');
  h.queued.length = 0;
  await run();
}
async function connectWebhook() {
  const { webhook } = await call('getSalesbuildrStatus');
  const { secret } = await call('getSalesbuildrWebhookSecret');
  return core.setWebhook({ id: 'hook', url: receiverUrl, headers: { [webhook.header]: secret }, subscribedEvents: webhook.events });
}
async function order(quoteId: string) {
  return sendEvent(core, 'quote.ordered', 'quote', core.orderQuote(quoteId, { name: 'Alice Liddell', email: 'alice@wonderland.test' }));
}
const orders = async () => (await call('listSalesbuildrOrders', {})).rows;
const orderOf = async (quoteId: string) => (await orders()).find((row: any) => row.externalId === quoteId);

beforeAll(async () => {
  db = await createTestDbConnection();
  h.db = db;
  registerJobRunnerAccessor(async () => ({ scheduleJob }));
  registerOpportunityCloseGate({ id: 'test', canClose: async () => { if (h.gateBroken) throw new Error('The gate fell down the rabbit hole'); return h.gate ? { ok: false, ...h.gate } : { ok: true }; } });
  host = new EmulatorHost({ emulators: [salesbuildr], controlPort: 0, ports: { salesbuildr: 0 } });
  const started = await host.start();
  core = host.instance('salesbuildr').core as SalesbuildrEmulatorCore;
  previousBase = process.env.SALESBUILDR_API_BASE_URL;
  process.env.SALESBUILDR_API_BASE_URL = `http://127.0.0.1:${started.ports.salesbuildr}`;

  owner = await db('users').where({ user_type: 'internal', is_inactive: false }).first();
  tenant = owner.tenant;
  chooser = { ...owner, user_id: id(), username: 'chooser@example.test', email: 'chooser@example.test' };
  await table('users').insert({
    tenant, user_id: chooser.user_id, username: chooser.username, email: chooser.email, hashed_password: 'x', user_type: 'internal', first_name: 'Cheshire', last_name: 'Cat', is_inactive: false,
  });
  await grantUserPermissions(db, tenant, chooser.user_id, [{ resource: 'ticket', action: 'create' }]);
  await db('tenants').where({ tenant }).update({ plan: 'pro' });
  serviceTypeId = (await table('service_types').first('id')).id;
  boardId = (await table('statuses').where({ status_type: 'ticket', is_default: true }).whereNotNull('board_id').first('board_id')).board_id;

  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const answer = await POST(new Request(`http://receiver.test${req.url}`, { method: 'POST', headers: req.headers as Record<string, string>, body: Buffer.concat(chunks) }));
      res.statusCode = answer.status;
      res.end(await answer.text());
    });
  });
  await new Promise<void>((resolve) => { receiver.listen(0, '127.0.0.1', resolve); });
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/api/webhooks/salesbuildr?tenant=${tenant}`;
}, 300_000);

afterAll(async () => {
  if (previousBase === undefined) delete process.env.SALESBUILDR_API_BASE_URL;
  else process.env.SALESBUILDR_API_BASE_URL = previousBase;
  await host?.stop();
  await new Promise((resolve) => { receiver ? receiver.close(resolve) : resolve(null); });
  await db?.destroy();
});

beforeEach(async () => {
  core.reset();
  core.clear();
  core.createCategory({ name: 'Hardware' });
  stages = {
    identified: core.createStage({ name: 'Qualification' }).id, proposed: core.createStage({ name: 'Proposal' }).id,
    verbal: core.createStage({ name: 'Negotiation' }).id, unmapped: core.createStage({ name: 'On hold' }).id,
  };
  h.secrets.clear();
  h.denied.clear();
  h.queued.length = 0;
  h.gate = null;
  h.gateBroken = false;
  await table('quotes').update({ opportunity_id: null });
  for (const name of ['tenant_external_entity_mappings', 'salesbuildr_inbound_records', 'salesbuildr_integrations', 'opportunity_evidence', 'opportunities']) {
    await table(name).delete();
  }
}, 60_000);

describe('ordered quotes', () => {
  /** A client, two products and an opportunity on both sides, and a quote for them. */
  async function wonderland(features: Parameters<typeof start>[0] = {}) {
    const suffix = id().slice(0, 8);
    const client = await addClient(`Wonderland ${suffix}`);
    const dock = await addProduct(`Dock ${suffix}`, `DOCK-${suffix}`, 18000);
    const care = await addProduct(`Care ${suffix}`, `CARE-${suffix}`, 4500);
    const deal = await addOpportunity(client, `Tea party ${suffix}`);
    await start(features);
    const quote = core.seed('quote', {
      number: `Q-${suffix}`, title: 'Tea party', companyId: await remoteId('client', client), opportunityId: remoteOf(deal).id, poNumber: 'PO-77',
      items: [
        { productId: await remoteId('service', dock), quantity: 3, price: 180 },
        { name: 'On-site installation', price: 350, cost: 200, quantity: 1 },
        { productId: await remoteId('service', care), quantity: 2, price: 45, term: 'month' },
      ],
    });
    return { client, dock, care, deal, quoteId: quote.id };
  }

  it('turns a delivered order into an accepted quote, a sales order, a draft contract and a won deal', async () => {
    const { client, dock, care, deal, quoteId } = await wonderland();
    await connectWebhook();
    expect(await order(quoteId)).toMatchObject([{ status: 200, outcome: 'delivered' }]);
    expect(h.queued).toMatchObject([{ name: 'salesbuildr-sync', data: { trigger: 'webhook' } }]);
    await drain();

    const row = await orderOf(quoteId);
    expect(row).toMatchObject({ status: 'imported', error: null, result: { warnings: [], not_done: [], products_created: 0 } });
    expect(await table('quotes').where({ quote_id: row.result.quote_id }).first()).toMatchObject({ client_id: client, po_number: 'PO-77', created_by: owner.user_id, opportunity_id: deal });
    expect(await table('quote_items').where({ quote_id: row.result.quote_id })).toHaveLength(3);
    const lines = await table('sales_order_lines').where({ so_id: row.result.so_id });
    expect(lines.map((line) => [line.service_id, Number(line.quantity_ordered), Number(line.unit_price)])).toEqual([[dock, 3, 18000]]);
    expect(await table('contracts').where({ contract_id: row.result.contract_id }).first()).toMatchObject({ status: 'draft' });
    expect(await table('contract_line_services').whereIn('contract_line_id', table('contract_lines').where({ contract_id: row.result.contract_id }).select('contract_line_id')).pluck('service_id')).toEqual([care]);
    expect(await opportunity(deal)).toMatchObject({ status: 'won' });
    expect(await call('getSalesbuildrStatus')).toMatchObject({ webhook: { enabled: true, lastEvent: 'quote.ordered' } });

    // The next run tells Salesbuildr, whose own events about it change nothing here.
    await run();
    expect(core.syncStates.get(`quote/${quoteId}`)).toEqual({ state: 'ok', error: '', externalIdentifier: `alga-${row.result.quote_id}` });
    expect(remoteOf(deal).statusId).toBe('won');
    await vi.waitFor(() => expect(core.deliveries.filter((entry) => entry.event === 'opportunity.status_changed')).toHaveLength(1));
    await drain();
    core.requests.length = 0;
    await run();
    expect(core.requests.filter((request) => request.method !== 'GET')).toEqual([]);
  });

  it('drafts a quarterly contract from a line per quarter', async () => {
    const { client, care } = await wonderland();
    const quote = core.seed('quote', {
      number: 'Q-quarter', title: 'Tea each quarter', companyId: await remoteId('client', client), items: [{ productId: await remoteId('service', care), quantity: 1, price: 45, term: 'quarter' }],
    });
    core.orderQuote(quote.id);
    await run();
    const row = await orderOf(quote.id);
    expect(row).toMatchObject({ status: 'imported', error: null, result: { warnings: [], not_done: [] } });
    expect(await table('contract_lines').where({ contract_id: row.result.contract_id }).pluck('billing_frequency')).toEqual(['quarterly']);
  });

  it('puts the products of an order on a new ticket when set so', async () => {
    const { client, dock, deal, quoteId } = await wonderland({ intake: { oneTimeProducts: 'ticket_materials', ticketBoardId: boardId, recurringLines: 'none', winOpportunity: false } });
    core.orderQuote(quoteId);
    await run();
    const row = await orderOf(quoteId);
    expect(row).toMatchObject({ status: 'imported', result: { so_id: null, contract_id: null, materials: 1 } });
    expect(await opportunity(deal)).toMatchObject({ status: 'open' });
    const [ticket] = await table('tickets').where({ client_id: client });
    expect(ticket).toMatchObject({ ticket_id: row.result.ticket_id, board_id: boardId, title: `${row.number}: Tea party` });
    expect(await table('ticket_materials').where({ ticket_id: ticket.ticket_id })).toMatchObject([{ service_id: dock, quantity: 3 }]);
  });

  it('imports an order once, however often it is announced or found', async () => {
    const { client, quoteId } = await wonderland();
    await connectWebhook();
    await order(quoteId);
    await order(quoteId);
    await drain();
    await order(quoteId);
    await drain();
    await run();
    expect(await table('quotes').where({ client_id: client })).toHaveLength(1);
    expect(await table('sales_orders').where({ client_id: client })).toHaveLength(1);
    expect(await orders()).toHaveLength(1);
  });

  it('finds an order whose webhook never arrived, and waits for one that is only approved', async () => {
    const { client, quoteId } = await wonderland();
    await connectWebhook();
    core.patch('quote', quoteId, { status: 'approved', approvedAt: new Date().toISOString() });
    await run();
    expect(await orders()).toEqual([]);
    core.dropDeliveries = 1;
    expect(await order(quoteId)).toMatchObject([{ outcome: 'dropped' }]);
    expect(h.queued).toEqual([]);
    await run();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'imported' });
    expect(await table('quotes').where({ client_id: client })).toHaveLength(1);
  });

  it('learns from a webhook what this account calls an ordered quote', async () => {
    const { quoteId } = await wonderland();
    core.configure({ orderedStatus: 'purchased' });
    await connectWebhook();
    const missed = core.seed('quote', { ...core.get('quote', quoteId), id: 'quo-missed', number: 'Q-missed' });
    core.orderQuote(missed.id);
    await run();
    expect(await orders()).toEqual([]);
    await order(quoteId);
    await drain();
    expect((await orders()).map((row: any) => row.status)).toEqual(['imported', 'imported']);
  });

  it('refuses a delivery with the wrong secret and keeps nothing of it', async () => {
    const { quoteId } = await wonderland();
    const hook = await connectWebhook();
    hook.headers = Object.fromEntries(Object.keys(hook.headers).map((name) => [name, 'off-with-his-head']));
    hook.retryAttempts = 0;
    expect(await order(quoteId)).toMatchObject([{ status: 401, outcome: 'refused' }]);
    expect([h.queued, await table('salesbuildr_inbound_records').where({ kind: 'quote' })]).toEqual([[], []]);
    expect((await call('getSalesbuildrStatus')).webhook).toMatchObject({ lastReceivedAt: null, lastRefusedAt: expect.any(String) });
  });

  it('names an unknown company or product, on both screens, and imports after the fix', async () => {
    const { client, quoteId } = await wonderland();
    const stranger = core.seed('company', { name: 'Looking Glass Ltd', type: 'customer' });
    const unknown = core.seed('product', { name: 'Vorpal sword', mpn: 'SNICKER-SNACK', listed: true });
    const foreign = core.seed('quote', { ...core.get('quote', quoteId), id: 'quo-foreign', companyId: stranger.id, opportunityId: null });
    const odd = core.seed('quote', { ...core.get('quote', quoteId), id: 'quo-odd', opportunityId: null, items: [{ productId: unknown.id, quantity: 1, price: 9 }] });
    core.orderQuote(foreign.id);
    core.orderQuote(odd.id);
    await run();
    expect(await orderOf(foreign.id)).toMatchObject({ status: 'attention', error: { code: 'unknown_company', detail: 'Looking Glass Ltd' } });
    expect(await orderOf(odd.id)).toMatchObject({ status: 'attention', error: { code: 'unknown_product', detail: 'Vorpal sword' } });
    expect(await table('quotes').where({ client_id: client })).toEqual([]);
    await run();
    expect(core.syncStates.get('quote/quo-foreign')).toMatchObject({ state: 'error', error: expect.stringContaining('Looking Glass Ltd') });
    expect(core.syncStates.get('quote/quo-odd')).toMatchObject({ state: 'error', error: 'AlgaPSA: A product is not linked to an AlgaPSA product. (Vorpal sword)' });

    const other = await addClient(`Glass ${id().slice(0, 8)}`);
    await run();
    await call('decideSalesbuildrRecord', { entity: 'client', algaId: other, decision: { type: 'link', externalId: stranger.id, externalName: 'Looking Glass Ltd' } });
    await run();
    h.queued.length = 0;
    await call('retrySalesbuildrOrder', { externalId: foreign.id });
    await drain();
    expect(await orderOf(foreign.id)).toMatchObject({ status: 'imported' });
    await call('ignoreSalesbuildrOrder', { externalId: odd.id });
    expect((await call('getSalesbuildrStatus')).orders.attention).toBe(0);
    await run();
    expect(core.syncStates.get('quote/quo-foreign')).toMatchObject({ state: 'ok' });
  });

  it('explains every refusal of the import with a code, and keeps its English text to the log', async () => {
    const { client, deal, quoteId } = await wonderland({ intake: { oneTimeProducts: 'ticket_materials', ticketBoardId: boardId } });
    // Two services may share a SKU, so a product that matches it could be either.
    const twins = `TWIN-${id().slice(0, 8)}`;
    for (const name of ['Tweedledum', 'Tweedledee']) {
      await table('service_catalog').where({ service_id: await addProduct(name, twins, 100) }).update({ item_kind: 'service' });
    }
    const refused = async (patch: Record<string, unknown> = {}) => {
      const quote = core.seed('quote', { ...core.get('quote', quoteId), id: `quo-${id()}`, ...patch });
      core.orderQuote(quote.id);
      await run();
      const { status, error } = await orderOf(quote.id);
      return [status, error.code, error.detail];
    };
    h.denied.add('ticket:create');
    expect(await refused()).toEqual(['attention', 'forbidden', null]);
    h.denied.clear();
    await table('boards').where({ board_id: boardId }).update({ is_inactive: true });
    try {
      expect(await refused()).toEqual(['attention', 'settings_outdated', null]);
    } finally {
      await table('boards').where({ board_id: boardId }).update({ is_inactive: false });
    }
    const twin = core.seed('product', { name: 'Tweedle rattle', mpn: twins, listed: true });
    expect(await refused({ items: [{ productId: twin.id, quantity: 1, price: 9 }] })).toEqual(['attention', 'ambiguous_product', 'Tweedle rattle']);
    expect(await refused({ tenantCurrency: 'ZZZ' })).toEqual(['attention', 'unsupported_currency', 'ZZZ']);
    expect(await table('quotes').where({ client_id: client })).toEqual([]);
    expect(await opportunity(deal)).toMatchObject({ status: 'open' });
  });

  it('imports an order whose deal a close gate keeps open, and says why', async () => {
    const { deal, quoteId } = await wonderland();
    h.gate = { reason: 'Resolve 2 teapots first', refusal: { code: 'open_commitments', count: 2 } };
    core.orderQuote(quoteId);
    await run();
    expect(await orderOf(quoteId)).toMatchObject({
      status: 'imported', result: { contract_id: expect.any(String), not_done: [{ step: 'opportunity', code: 'close_gate_refused', refusal: { code: 'open_commitments', count: 2 } }] },
    });
    expect(await opportunity(deal)).toMatchObject({ status: 'open' });
  });

  it.each([true, false])('wins a deal with the contract and the amounts of its order when both arrive together (win setting: %s)', async (winOpportunity) => {
    const { deal, quoteId } = await wonderland({ intake: { winOpportunity } });
    core.orderQuote(quoteId);
    changeRemote(deal, { statusId: 'won' });
    await run();
    const { result, status } = await orderOf(quoteId);
    expect(status).toBe('imported');
    const won = await opportunity(deal);
    expect(won).toMatchObject({ status: 'won', converted_contract_id: result.contract_id, mrr_cents: 9000, hardware_cents: 54000, nrr_cents: 35000 });
    // Set to win its deal, the order goes first and has made the contract by then.
    const contract = await table('contracts').where({ contract_id: result.contract_id }).first('created_at');
    expect(new Date(won.won_at).getTime() >= new Date(contract.created_at).getTime()).toBe(winOpportunity);
    await run();
    expect((await link('opportunity', deal)).metadata.conflict?.items ?? []).not.toContain('progress');
  });

  it('gives the contract to a deal that Salesbuildr won in an earlier run', async () => {
    const { deal, quoteId } = await wonderland();
    changeRemote(deal, { statusId: 'won' });
    await run();
    expect(await opportunity(deal)).toMatchObject({ status: 'won', converted_contract_id: null });
    core.orderQuote(quoteId);
    await run();
    const { result } = await orderOf(quoteId);
    expect(result).toMatchObject({ contract_id: expect.any(String), not_done: [] });
    expect(await opportunity(deal)).toMatchObject({ converted_contract_id: result.contract_id, mrr_cents: 9000 });
  });

  it('gives the contract to a deal that Salesbuildr wins after the order was imported', async () => {
    const { deal, quoteId } = await wonderland({ intake: { winOpportunity: false } });
    core.orderQuote(quoteId);
    await run();
    const { result } = await orderOf(quoteId);
    expect(await opportunity(deal)).toMatchObject({ status: 'open', converted_contract_id: null });
    await run();
    changeRemote(deal, { statusId: 'won' });
    await run();
    expect(await opportunity(deal)).toMatchObject({ status: 'won', converted_contract_id: result.contract_id });
  });

  it('creates a product once, links it, and leaves Salesbuildr\'s own product on sale', async () => {
    const { quoteId } = await wonderland({ intake: { createMissingProducts: true, productServiceTypeId: serviceTypeId } });
    const name = `Cheshire grin ${id().slice(0, 8)}`;
    // No part number: only the link can tell that it is the same product.
    const grin = core.seed('product', { name, listed: true, price: 9 });
    const orderGrin = async () => {
      const quote = core.seed('quote', {
        ...core.get('quote', quoteId), id: `quo-${id()}`, opportunityId: null,
        items: [{ name: 'Delivery', price: 5, quantity: 1 }, { productId: grin.id, quantity: 1, price: 9 }],
      });
      core.orderQuote(quote.id);
      await run();
      return orderOf(quote.id);
    };
    const products = () => table('service_catalog').where({ service_name: name });
    expect(await orderGrin()).toMatchObject({ status: 'imported', result: { products_created: 1 } });
    const [created] = await products();
    expect(await link('service', created.service_id)).toMatchObject({ external_entity_id: grin.id, metadata: { matchSource: 'order', externalName: name } });
    expect(await orderGrin()).toMatchObject({ status: 'imported', result: { products_created: 0 } });
    expect(await link('service', created.service_id)).toMatchObject({ sync_status: 'error', metadata: { issue: 'no_price_yet' } });
    expect(core.records.product.get(grin.id)).toMatchObject({ listed: true, price: 9 });

    // Excluded means that it is not sent; an order still finds it.
    await call('decideSalesbuildrRecord', { entity: 'service', algaId: created.service_id, decision: { type: 'exclude' } });
    expect(await orderGrin()).toMatchObject({ status: 'imported', result: { products_created: 0 } });
    expect(await products()).toHaveLength(1);

    // Once it has a price it is kept up to date like any other linked product.
    await table('service_prices').insert({ tenant, service_id: created.service_id, currency_code: 'USD', rate: 1200, effective_date: '1970-01-01', display_order: 0 });
    await call('decideSalesbuildrRecord', { entity: 'service', algaId: created.service_id, decision: { type: 'link', externalId: grin.id } });
    await run();
    expect(core.records.product.get(grin.id)).toMatchObject({ listed: true, price: 12, externalIdentifier: `alga-${created.service_id}` });
    expect([...core.records.product.values()].filter((product) => product.name === name)).toHaveLength(1);
  });

  it('holds orders when their owner has left, until another admin saves the settings', async () => {
    const { quoteId } = await wonderland();
    await table('users').where({ user_id: owner.user_id }).update({ is_inactive: true });
    try {
      core.orderQuote(quoteId);
      await run();
      expect(await orderOf(quoteId)).toMatchObject({ status: 'attention', error: { code: 'no_acting_user' } });
      const { settings, users } = await as(chooser, 'getSalesbuildrStatus');
      expect(users.intake).toMatchObject({ usable: false });
      await as(chooser, 'saveSalesbuildrSettingsAction', settings);
      h.queued.length = 0;
      await as(chooser, 'retrySalesbuildrOrder', { externalId: quoteId });
      await drain();
      const row = await orderOf(quoteId);
      expect(row).toMatchObject({ status: 'imported' });
      expect(await table('quotes').where({ quote_id: row.result.quote_id }).first()).toMatchObject({ created_by: chooser.user_id });
    } finally {
      await table('users').where({ user_id: owner.user_id }).update({ is_inactive: false });
    }
  });

  it.each([
    ['ticket:create', () => ({ oneTimeProducts: 'ticket_materials', ticketBoardId: boardId })],
    ['service:create', () => ({ createMissingProducts: true, productServiceTypeId: serviceTypeId })],
    ['opportunities:update', () => ({ winOpportunity: false })],
  ])('lets another admin take over from an owner without %s, and loses no order meanwhile', async (permission, intake) => {
    const { quoteId } = await wonderland({ intake: intake() });
    h.denied.add(`${owner.user_id} ${permission}`);
    core.orderQuote(quoteId);
    await run();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'attention', error: { code: 'forbidden' } });
    const before = await as(chooser, 'getSalesbuildrStatus');
    expect(before.users.intake).toMatchObject({ usable: false });
    await as(chooser, 'saveSalesbuildrSettingsAction', before.settings);
    const after = await as(chooser, 'getSalesbuildrStatus');
    expect(after.settings.intake).toEqual({ ...before.settings.intake, userId: chooser.user_id });
    expect(after.users.intake).toMatchObject({ usable: true });
    h.queued.length = 0;
    await as(chooser, 'retrySalesbuildrOrder', { externalId: quoteId });
    await drain();
    const row = await orderOf(quoteId);
    expect(row).toMatchObject({ status: 'imported' });
    expect(await table('quotes').where({ quote_id: row.result.quote_id }).first()).toMatchObject({ created_by: chooser.user_id });
  });

  it('refuses to turn the import on for an admin who may not do what it is set to do', async () => {
    await wonderland({ intake: { enabled: false } });
    h.denied.add(`${owner.user_id} ticket:create`);
    const { settings } = await call('getSalesbuildrStatus');
    const save = (intake: Record<string, unknown>) => actions.saveSalesbuildrSettingsAction(owner, { tenant }, { ...settings, intake: { ...settings.intake, enabled: true, ...intake } });
    expect(await save({ oneTimeProducts: 'ticket_materials', ticketBoardId: boardId })).toEqual({ success: false, error: 'forbidden' });
    expect(await save({})).toMatchObject({ success: true });
  });

  it('starts over with another account: both features are off, and its old orders stay there', async () => {
    const { client, dock, care, quoteId } = await wonderland();
    // Turned on long ago for the first account.
    const old = { ...(await call('getSalesbuildrStatus')).settings };
    old.intake.since = new Date(Date.now() - 40 * 86_400_000).toISOString();
    await table('salesbuildr_integrations').update({ settings: JSON.stringify(old) });

    expect(await call('saveSalesbuildrConnectionAction', { host: 'https://looking-glass.salesbuildr.com', apiKey: SALESBUILDR_DEFAULT_API_KEY })).toMatchObject({ turnedOff: true });
    core.orderQuote(quoteId);
    core.patch('quote', quoteId, { approvedAt: new Date(Date.now() - 20 * 86_400_000).toISOString() });
    await call('testSalesbuildrConnection');
    h.queued.length = 0;
    const off = { enabled: false, userId: null, since: null };
    const { settings } = await call('getSalesbuildrStatus');
    expect(settings).toMatchObject({ intake: { ...off, oneTimeProducts: 'sales_order' }, opportunities: { ...off, stageMap: {} } });
    await call('saveSalesbuildrSettingsAction', { ...settings, defaultCategoryId: [...core.categories.keys()][0] });
    await run();
    // The one emulator is both accounts, so the same records are found and linked again.
    for (const entity of ['client', 'service']) await call('confirmSalesbuildrMatches', { entity });
    await call('finishSalesbuildrSetup');
    h.queued.length = 0;
    await run();
    const relinked = await table('tenant_external_entity_mappings').where({ integration_type: 'salesbuildr', external_realm_id: 'https://looking-glass.salesbuildr.com', sync_status: 'synced' }).pluck('alga_entity_id');
    expect(relinked).toEqual(expect.arrayContaining([client, dock, care]));
    expect(await orders()).toEqual([]);

    // Turned on here, it starts from now.
    const again = (await call('getSalesbuildrStatus')).settings;
    await call('saveSalesbuildrSettingsAction', { ...again, intake: { ...again.intake, enabled: true } });
    await run();
    expect(await orders()).toEqual([]);
    expect(await table('quotes').where({ client_id: client })).toEqual([]);
  });

  it('names a setup fee in the language of the customer', async () => {
    const { client, dock } = await wonderland();
    await table('clients').where({ client_id: client }).update({ properties: JSON.stringify({ defaultLocale: 'de' }) });
    const quote = core.seed('quote', {
      number: 'Q-setup', title: 'Dock', companyId: await remoteId('client', client), items: [{ productId: await remoteId('service', dock), name: 'Dock', quantity: 1, price: 180, setupPrice: 40 }],
    });
    core.orderQuote(quote.id);
    await run();
    const row = await orderOf(quote.id);
    expect(row).toMatchObject({ status: 'imported' });
    expect(await table('quote_items').where({ quote_id: row.result.quote_id }).orderBy('display_order').pluck('description')).toEqual(['Dock', 'Einrichtung: Dock']);
  });

  it('takes a fractional percentage off the whole order to the cent', async () => {
    const { client, dock, care } = await wonderland();
    const quote = core.seed('quote', {
      number: 'Q-eighth', title: 'Tea for eight', companyId: await remoteId('client', client),
      items: [{ productId: await remoteId('service', dock), quantity: 1, price: 180 }, { productId: await remoteId('service', care), quantity: 1, price: 45, term: 'month' }],
      discount: { name: 'Partner', type: 'percentage', amount: 0.125, finalAmount: 28.13, finalPercentage: 0.125 },
    });
    core.orderQuote(quote.id);
    await run();
    const row = await orderOf(quote.id);
    expect(row).toMatchObject({ status: 'imported', error: null });
    const imported = await table('quotes').where({ quote_id: row.result.quote_id }).first();
    expect([Number(imported.subtotal), Number(imported.discount_total)]).toEqual([22500, 2813]);
    expect((await table('sales_order_lines').where({ so_id: row.result.so_id })).map((line) => Number(line.unit_price))).toEqual([15750]);
  });

  it('takes the discount of an order off the amounts of its deal, in both systems', async () => {
    const { deal, quoteId } = await wonderland();
    core.patch('quote', quoteId, { discount: { name: 'Partner', type: 'percentage', amount: 0.1, finalAmount: 98, finalPercentage: 0.1 } });
    core.orderQuote(quoteId);
    await run();
    const row = await orderOf(quoteId);
    expect(row).toMatchObject({ status: 'imported', error: null, result: { warnings: [] } });
    const imported = await table('quotes').where({ quote_id: row.result.quote_id }).first();
    expect([Number(imported.subtotal), Number(imported.discount_total)]).toEqual([98000, 9800]);
    expect(await opportunity(deal)).toMatchObject({ status: 'won', values_locked_by_quote: true, mrr_cents: 8100, hardware_cents: 48600, nrr_cents: 31500 });
    await run();
    expect(remoteOf(deal)).toMatchObject({ statusId: 'won', useQuoteTotals: false, monthlyRevenue: 81, onetimeRevenue: 801 });
    await run();
    expect(opportunityWrites()).toEqual([]);
  });

  it.each([
    { term: 'year', price: 1200, frequency: 'annually', monthly: 90 },
    { term: 'quarter', price: 90, frequency: 'quarterly', monthly: 27 },
  ])('counts the monthly share of a line per $term on its deal, in both systems', async ({ term, price, frequency, monthly }) => {
    const { care, deal, quoteId } = await wonderland();
    core.patch('quote', quoteId, {
      items: [{ productId: await remoteId('service', care), quantity: 1, price, term }],
      discount: { name: 'Partner', type: 'percentage', amount: 0.1, finalAmount: price / 10, finalPercentage: 0.1 },
    });
    core.orderQuote(quoteId);
    await run();
    const row = await orderOf(quoteId);
    expect(row).toMatchObject({ status: 'imported', error: null, result: { warnings: [] } });
    expect(await table('contract_lines').where({ contract_id: row.result.contract_id }).pluck('billing_frequency')).toEqual([frequency]);
    expect(await opportunity(deal)).toMatchObject({ status: 'won', values_locked_by_quote: true, mrr_cents: monthly * 100, hardware_cents: 0, nrr_cents: 0 });
    await run();
    expect(remoteOf(deal)).toMatchObject({ statusId: 'won', monthlyRevenue: monthly, onetimeRevenue: 0 });
    await run();
    expect(opportunityWrites()).toEqual([]);
  });

  it.each(['cancelled', 'declined', 'expired', 'approved'])('imports nothing when the order is %s by the time it is read', async (status) => {
    const { client, quoteId } = await wonderland();
    await connectWebhook();
    await order(quoteId);
    core.patch('quote', quoteId, { status });
    await drain();
    await run();
    expect(await orders()).toEqual([]);
    expect(await table('quotes').where({ client_id: client })).toEqual([]);
  });

  it('imports an announced order whose status says nothing', async () => {
    const { quoteId } = await wonderland();
    await connectWebhook();
    await order(quoteId);
    core.patch('quote', quoteId, { status: '' });
    await drain();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'imported' });
  });

  it('drops a held order that was cancelled meanwhile, on Retry and when it is tried again by itself', async () => {
    const { client, quoteId } = await wonderland();
    await connectWebhook();
    const items = core.get('quote', quoteId)!.items as any[];
    core.patch('quote', quoteId, { items: [{ ...items[0], quantity: 1.5 }] });
    await order(quoteId);
    await drain();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'attention', error: { code: 'fractional_quantity' } });
    core.patch('quote', quoteId, { items, status: 'cancelled' });
    await call('retrySalesbuildrOrder', { externalId: quoteId });
    await drain();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'ignored', error: null, result: null });

    // Failed for a technical reason, with the copy of the day it was ordered.
    await table('salesbuildr_inbound_records').where({ kind: 'quote', external_id: quoteId }).update({ status: 'failed', attempts: 1 });
    await run();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'ignored' });
    expect(await table('quotes').where({ client_id: client })).toEqual([]);

    // Placed again, it comes in only when an admin says so.
    await order(quoteId);
    await drain();
    await run();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'ignored' });
    await call('retrySalesbuildrOrder', { externalId: quoteId });
    await drain();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'imported' });
  });

  it('gives up on an order that keeps failing, though it is read again before every try', async () => {
    const { quoteId } = await wonderland();
    await db.raw(`ALTER TABLE quote_items ADD CONSTRAINT rabbit_hole CHECK (tenant <> '${tenant}') NOT VALID`);
    try {
      core.orderQuote(quoteId);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await run();
        expect(await orderOf(quoteId)).toMatchObject({ status: 'failed', triedAgain: attempt < 5 });
      }
    } finally {
      await db.raw('ALTER TABLE quote_items DROP CONSTRAINT rabbit_hole');
    }
    await run();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'failed' });
    await call('retrySalesbuildrOrder', { externalId: quoteId });
    await drain();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'imported' });
  });

  it.each([[['client']], [['billing']], [['client', 'billing']]])('shows and lets decide only the orders of the clients in scope (rules for %j)', async (resources) => {
    const { client, quoteId } = await wonderland();
    const other = await addClient(`Looking Glass ${id().slice(0, 8)}`);
    await run();
    const seed = async (externalId: string, companyId: string, quantity: number) => core.orderQuote(core.seed('quote', {
      ...core.get('quote', quoteId), id: externalId, number: externalId, companyId, opportunityId: null, items: [{ name: 'Labour', price: 10, quantity }],
    }).id);
    const [ours, theirs] = [await remoteId('client', client), await remoteId('client', other)];
    await seed('quo-ours', ours, 1);
    await seed('quo-ours-held', ours, 1.5);
    await seed('quo-theirs', theirs, 1);
    await seed('quo-theirs-held', theirs, 1.5);
    await seed('quo-unlinked', core.seed('company', { name: 'Nobody Ltd', type: 'customer' }).id, 1);
    await run();
    expect(await orders()).toHaveLength(5);

    const limited = { ...owner, user_id: id(), username: `${id()}@example.test`, email: `${id()}@example.test`, roles: [] };
    await table('users').insert({ tenant, user_id: limited.user_id, username: limited.username, email: limited.email, hashed_password: 'x', user_type: 'internal', first_name: 'March', last_name: 'Hare', is_inactive: false });
    const bundle = await createAuthorizationBundle(db, { tenant, name: `one-client-${id()}`, actorUserId: owner.user_id });
    for (const resourceType of resources) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType, action: 'read', templateKey: 'selected_clients',
        config: { selectedClientIds: [client] }, actorUserId: owner.user_id,
      });
    }
    await publishBundleRevision(db as any, { tenant, ...bundle, actorUserId: owner.user_id });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: limited.user_id, actorUserId: owner.user_id });

    const seen = await as(limited, 'listSalesbuildrOrders', {});
    expect([seen.rows.map((row: any) => row.externalId).sort(), seen.total]).toEqual([['quo-ours', 'quo-ours-held'], 2]);
    expect((await as(limited, 'getSalesbuildrStatus')).orders).toMatchObject({ imported: 1, attention: 1, lastImported: { number: 'quo-ours' } });
    for (const name of ['retrySalesbuildrOrder', 'ignoreSalesbuildrOrder']) {
      for (const externalId of ['quo-theirs-held', 'quo-unlinked']) {
        expect(await actions[name](limited, { tenant }, { externalId })).toEqual({ success: false, error: 'not_found' });
      }
    }
    expect(await as(limited, 'ignoreSalesbuildrOrder', { externalId: 'quo-ours-held' })).toEqual({ ignored: true });
    // The company now belongs to the client in scope, but the quote it became does not.
    await table('tenant_external_entity_mappings').where({ integration_type: 'salesbuildr', alga_entity_type: 'client', alga_entity_id: client }).delete();
    await table('tenant_external_entity_mappings').where({ integration_type: 'salesbuildr', alga_entity_type: 'client', alga_entity_id: other }).update({ alga_entity_id: client });
    expect((await as(limited, 'listSalesbuildrOrders', {})).rows.map((row: any) => row.externalId).sort()).toEqual(['quo-ours', 'quo-theirs-held']);
    expect((await call('getSalesbuildrStatus')).orders).toMatchObject({ imported: 2, attention: 2 });
  });

  it.each([
    ['GET /quote/approved', 'rejected', 400], ['GET /quote/approved', 'forbidden', 403], ['GET /opportunity', 'rejected', 400],
  ])('goes on sending the catalog when %s is refused (%s), and still ends as failed', async (operation, reason, status) => {
    const { dock, deal } = await wonderland();
    const product = await remoteId('service', dock);
    await table('service_prices').where({ service_id: dock }).update({ rate: 19000 });
    changeRemote(deal, { onetimeRevenue: 777 });
    await changeAlga(deal, { title: 'Mad tea party' });
    core.armFault({ operation, status, message: 'Not today', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    expect(await run()).toMatchObject({ outcome: 'failed', reason });
    expect(core.records.product.get(product)).toMatchObject({ price: 190 });
    const after = await call('getSalesbuildrStatus');
    expect(after).toMatchObject({ syncStatus: 'failed', syncError: reason, results: { incoming: { outcome: 'failed' }, service: { outcome: 'ok' } } });
    // Nothing is written to opportunities that could not be read; a refused quote list does not hold them up.
    const read = operation !== 'GET /opportunity';
    expect(remoteOf(deal).name === 'Mad tea party').toBe(read);
    expect((await opportunity(deal)).nrr_cents).toBe(read ? 77700 : 50000);
    await run();
    expect(await call('getSalesbuildrStatus')).toMatchObject({ syncStatus: 'completed', syncError: null });
    expect((await opportunity(deal)).nrr_cents).toBe(77700);
  });

  it('keeps showing a failed full run after a webhook brought an order in', async () => {
    const { dock, quoteId } = await wonderland();
    await connectWebhook();
    await table('service_prices').where({ service_id: dock }).update({ rate: 19000 });
    core.armFault({ operation: 'PUT /product/:id', status: 401, message: 'Unauthorized', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    expect(await run()).toMatchObject({ outcome: 'failed' });
    await order(quoteId);
    await drain();
    expect(await orderOf(quoteId)).toMatchObject({ status: 'imported' });
    expect(await call('getSalesbuildrStatus')).toMatchObject({ syncStatus: 'failed', syncError: 'unauthorized' });
    await run();
    expect(await call('getSalesbuildrStatus')).toMatchObject({ syncStatus: 'completed', syncError: null });
  });

  it('keeps what it has read when a run is cut short', async () => {
    const { dock } = await wonderland();
    const cursors = async () => (await table('salesbuildr_integrations').first('cursors')).cursors;
    await run();
    const before = await cursors();
    expect(before).toEqual({ incoming: { approvedFrom: expect.any(String), opportunitiesFrom: expect.any(String) } });
    await table('service_prices').where({ service_id: dock }).update({ rate: 19000 });
    core.armFault({ operation: 'PUT /product/:id', status: 401, message: 'Unauthorized', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    expect(await run()).toMatchObject({ outcome: 'failed', reason: 'unauthorized' });
    expect(await cursors()).toEqual({ incoming: { approvedFrom: expect.any(String), opportunitiesFrom: before.incoming.opportunitiesFrom }, resume: expect.objectContaining({ phase: 'service' }) });
    await run();
    expect(await cursors()).not.toHaveProperty('resume');
  });

  it('imports nothing while the setting is off, and nothing ordered before it was on', async () => {
    const { client, quoteId } = await wonderland({ intake: { enabled: false } });
    await connectWebhook();
    await order(quoteId);
    await drain();
    await run();
    expect(await orders()).toEqual([]);
    const { settings } = await call('getSalesbuildrStatus');
    await call('saveSalesbuildrSettingsAction', { ...settings, intake: { ...settings.intake, enabled: true } });
    await run();
    expect(await table('quotes').where({ client_id: client })).toEqual([]);
  });
});

describe('opportunities in step', () => {
  async function deal(patch: Record<string, unknown> = {}, features: Parameters<typeof start>[0] = {}) {
    const client = await addClient(`Tea ${id().slice(0, 8)}`);
    const opportunityId = await addOpportunity(client, 'Croquet lawn', patch);
    await start({ intake: { enabled: false }, ...features });
    return { client, opportunityId };
  }

  it('creates it in Salesbuildr, then carries each side\'s change across once', async () => {
    const { opportunityId } = await deal({ hardware_cents: 20000 });
    expect(remoteOf(opportunityId)).toMatchObject({ name: 'Croquet lawn', pipelineStageId: stages.identified, monthlyRevenue: 10, onetimeRevenue: 700 });
    await connectWebhook();

    await changeAlga(opportunityId, { stage: 'proposed' });
    await run();
    expect(remoteOf(opportunityId).pipelineStageId).toBe(stages.proposed);
    expect(opportunityWrites()).toHaveLength(1);
    // Our own write is announced back to us and changes nothing.
    await vi.waitFor(() => expect(core.deliveries).toMatchObject([{ event: 'opportunity.updated', outcome: 'delivered' }]));
    core.requests.length = 0;
    await drain();
    expect(opportunityWrites()).toEqual([]);

    const changed = changeRemote(opportunityId, { pipelineStageId: stages.verbal, onetimeRevenue: 500.5, monthlyRevenue: 25 });
    await sendEvent(core, changed.event, 'opportunity', changed.record, changed.metadata);
    await drain();
    // The hardware share stays; the rest of the one-time amount moves.
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'verbal', mrr_cents: 2500, nrr_cents: 30050, hardware_cents: 20000 });
    expect(await table('opportunity_evidence').where({ opportunity_id: opportunityId, checkpoint: 'verbal' }).first()).toMatchObject({ recorded_by: owner.user_id });
    await run();
    expect(opportunityWrites()).toEqual([]);
  });

  it('wins in either direction, and takes a loss over with its reason in the notes', async () => {
    const { client, opportunityId: ours } = await deal();
    const theirs = await addOpportunity(client, 'Rose painting');
    const lost = await addOpportunity(client, 'Flamingo lease');
    await run();
    await changeAlga(ours, { status: 'won', stage: 'won' });
    changeRemote(theirs, { statusId: 'won' });
    changeRemote(lost, { statusId: 'lost', lossReason: { id: 'l1', name: 'price' }, lossReasonDetails: 'Hedgehogs were cheaper.' });
    await run();
    expect(remoteOf(ours).statusId).toBe('won');
    expect(await opportunity(theirs)).toMatchObject({ status: 'won', won_at: expect.any(Date) });
    expect(await opportunity(lost)).toMatchObject({ status: 'lost', loss_reason: 'other', loss_notes: 'price\nHedgehogs were cheaper.' });
    await run();
    expect(opportunityWrites()).toEqual([]);
  });

  it('shows one that AlgaPSA keeps failing to save, and tries it again when told to', async () => {
    const { opportunityId } = await deal();
    h.gateBroken = true;
    changeRemote(opportunityId, { statusId: 'won' });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await call('getSalesbuildrStatus')).stuckOpportunities).toEqual({ total: 0, names: [] });
      await run();
    }
    const { title } = await opportunity(opportunityId);
    expect((await call('getSalesbuildrStatus')).stuckOpportunities).toEqual({ total: 1, names: [title] });
    h.gateBroken = false;
    await run();
    expect(await opportunity(opportunityId)).toMatchObject({ status: 'open' });
    await call('retrySalesbuildrOpportunities');
    await drain();
    expect(await opportunity(opportunityId)).toMatchObject({ status: 'won' });
    expect((await call('getSalesbuildrStatus')).stuckOpportunities).toEqual({ total: 0, names: [] });
  });

  it('creates an opportunity that starts in Salesbuildr, for a linked company only', async () => {
    const { client } = await deal();
    const born = core.seed('opportunity', { name: 'Caterpillar lounge', companyId: await remoteId('client', client), pipelineStageId: stages.proposed, monthlyRevenue: 12, onetimeRevenue: 99.99 });
    core.seed('opportunity', { name: 'Nobody', companyId: core.seed('company', { name: 'Unlinked' }).id });
    await run();
    const [created, ...rest] = await table('opportunities').where({ title: 'Caterpillar lounge' });
    expect(rest).toEqual([]);
    expect(created).toMatchObject({ client_id: client, status: 'open', stage: 'proposed', owner_id: owner.user_id });
    expect([Number(created.mrr_cents), Number(created.nrr_cents)]).toEqual([1200, 9999]);
    expect(await table('opportunities').where({ title: 'Nobody' })).toEqual([]);
    await run();
    expect(core.records.opportunity.get(born.id)!.externalIdentifier).toBe(`alga-${created.opportunity_id}`);
    await run();
    expect(opportunityWrites()).toEqual([]);
    expect(await table('opportunities').where({ title: 'Caterpillar lounge' })).toHaveLength(1);
  });

  it('names what it adds to an opportunity in the language of the user it belongs to', async () => {
    const { client } = await deal();
    await table('user_preferences').insert({ tenant, user_id: owner.user_id, setting_name: 'locale', setting_value: JSON.stringify('de') });
    try {
      core.seed('opportunity', { name: null, companyId: await remoteId('client', client), pipelineStageId: stages.proposed });
      await run();
      expect(await table('opportunities').where({ client_id: client, title: 'Verkaufschance aus Salesbuildr' }).first())
        .toMatchObject({ next_action: 'Verkaufschance aus Salesbuildr prüfen' });
    } finally {
      await table('user_preferences').where({ user_id: owner.user_id, setting_name: 'locale' }).delete();
    }
  });

  describe('while Salesbuildr refuses what AlgaPSA sends', () => {
    const refuse = () => core.armFault({ operation: 'PUT /opportunity/:id', status: 400, message: 'Not this name', retryAfterSeconds: null, loseResponse: false, remaining: 1 });
    const state = async (opportunityId: string) => { const { sync_status, metadata } = await link('opportunity', opportunityId); return [sync_status, metadata.error?.code ?? null]; };

    it('still takes over what changes there, and keeps showing the refusal', async () => {
      const { opportunityId } = await deal();
      await changeAlga(opportunityId, { title: 'Croquet, but louder' });
      refuse();
      await run();
      expect(await state(opportunityId)).toEqual(['error', 'rejected']);
      changeRemote(opportunityId, { pipelineStageId: stages.verbal, monthlyRevenue: 33 });
      await run();
      expect(await opportunity(opportunityId)).toMatchObject({ stage: 'verbal', mrr_cents: 3300 });
      expect(await state(opportunityId)).toEqual(['error', 'rejected']);
      expect(opportunityWrites()).toEqual([]);
      changeRemote(opportunityId, { statusId: 'won' });
      await run();
      expect(await opportunity(opportunityId)).toMatchObject({ status: 'won' });
      expect(await state(opportunityId)).toEqual(['error', 'rejected']);
      await call('decideSalesbuildrRecord', { entity: 'opportunity', algaId: opportunityId, decision: { type: 'retry' } });
      await run();
      expect(remoteOf(opportunityId).name).toBe('Croquet, but louder');
      expect(await state(opportunityId)).toEqual(['synced', null]);
    });

    it('still asks when both sides changed the same thing, without sending again', async () => {
      const { opportunityId } = await deal();
      await changeAlga(opportunityId, { title: 'Croquet, but louder' });
      refuse();
      await run();
      await changeAlga(opportunityId, { mrr_cents: 2000 });
      changeRemote(opportunityId, { monthlyRevenue: 30 });
      await run();
      expect(await state(opportunityId)).toEqual(['conflict', 'rejected']);
      await run();
      expect([await state(opportunityId), opportunityWrites()]).toEqual([['conflict', 'rejected'], []]);
      const { id: linkId } = await link('opportunity', opportunityId);
      const { items } = await call('getSalesbuildrOpportunityConflict', { linkId });
      h.queued.length = 0;
      await call('resolveSalesbuildrOpportunityConflict', { linkId, choices: { value: 'salesbuildr' }, seen: { value: items.find((entry: any) => entry.item === 'value').seen } });
      await drain();
      expect(await opportunity(opportunityId)).toMatchObject({ mrr_cents: 3000 });
      expect(await state(opportunityId)).toEqual(['error', 'rejected']);
    });
  });

  it('sends every field to an account that clears what an update leaves out', async () => {
    const { opportunityId } = await deal();
    core.configure({ opportunityWritesClearOmitted: true });
    await changeAlga(opportunityId, { title: 'Croquet field' });
    await run();
    expect(remoteOf(opportunityId)).toMatchObject({ name: 'Croquet field', pipelineStageId: stages.identified, monthlyRevenue: 10, onetimeRevenue: 500 });
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'identified', mrr_cents: 1000, nrr_cents: 50000 });
    await changeAlga(opportunityId, { title: 'Croquet court' });
    await run();
    expect(opportunityWrites()).toHaveLength(1);
    expect((await link('opportunity', opportunityId)).sync_status).toBe('synced');
  });

  it('lets the side with an accepted quote decide the amounts, and asks nobody', async () => {
    const { opportunityId } = await deal();
    await changeAlga(opportunityId, { mrr_cents: 7700, values_locked_by_quote: true });
    changeRemote(opportunityId, { monthlyRevenue: 1 });
    await run();
    expect(remoteOf(opportunityId).monthlyRevenue).toBe(77);
    changeRemote(opportunityId, { useQuoteTotals: true, monthlyRevenue: 5 });
    await run();
    expect(await opportunity(opportunityId)).toMatchObject({ mrr_cents: 7700 });
    expect(await link('opportunity', opportunityId)).toMatchObject({ sync_status: 'synced', metadata: { issue: 'both_quote_driven' } });
    await changeAlga(opportunityId, { values_locked_by_quote: false, mrr_cents: 8800 });
    await run();
    expect(await opportunity(opportunityId)).toMatchObject({ mrr_cents: 500 });
  });

  it('leaves a stage without a counterpart alone', async () => {
    const { opportunityId } = await deal();
    changeRemote(opportunityId, { pipelineStageId: stages.unmapped, monthlyRevenue: 11 });
    await run();
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'identified', mrr_cents: 1100 });
    expect(await link('opportunity', opportunityId)).toMatchObject({ sync_status: 'synced', metadata: { issue: 'stage_unmapped' } });
  });
});

describe('a deal that exists on both sides already', () => {
  const NAME = 'Unbirthday';
  const algaDeals = async () => (await table('opportunities').where({ title: NAME }).orderBy('status')).map((row) => row.status);
  const remoteDeals = () => [...core.records.opportunity.values()].filter((record) => record.name === NAME);
  const decide = (algaId: string, decision: Record<string, unknown>) => call('decideSalesbuildrRecord', { entity: 'opportunity', algaId, decision });
  const rowOf = async (algaId: string) => (await call('listSalesbuildrRecords', { entity: 'opportunity', filter: 'all', search: '', page: 1, pageSize: 25 })).rows.find((row: any) => row.algaId === algaId);

  /** The same deal typed into both systems before opportunities were synced. */
  async function twice(alga: Record<string, unknown>, remote: Record<string, unknown>) {
    const client = await addClient(`Hatter ${id().slice(0, 8)}`);
    await start({ intake: { enabled: false }, opportunities: { enabled: false } });
    const opportunityId = await addOpportunity(client, NAME, alga);
    const seed = async (patch: Record<string, unknown> = remote) => core.seed('opportunity', {
      name: NAME, companyId: await remoteId('client', client), pipelineStageId: stages.identified, monthlyRevenue: 10, onetimeRevenue: 500, ...patch,
    }).id;
    const existing = await seed();
    const { settings } = await call('getSalesbuildrStatus');
    await call('saveSalesbuildrSettingsAction', { ...settings, opportunities: { ...settings.opportunities, enabled: true } });
    h.queued.length = 0;
    await run();
    await run();
    return { client, opportunityId, existing, seed };
  }
  const WON = { status: 'won', stage: 'won', won_at: new Date() };

  it('asks about one that was won in AlgaPSA only, and wins it in Salesbuildr once confirmed', async () => {
    const { opportunityId, existing } = await twice(WON, {});
    expect([await algaDeals(), remoteDeals().length]).toEqual([['won'], 1]);
    expect(await rowOf(opportunityId)).toMatchObject({ status: 'proposed', outcome: 'won', candidates: [{ id: existing, outcome: null }] });
    expect(core.records.opportunity.get(existing)!.externalIdentifier ?? null).toBeNull();

    await decide(opportunityId, { type: 'link', externalId: existing, externalName: NAME });
    await run();
    const { id: linkId, sync_status } = await link('opportunity', opportunityId);
    expect([sync_status, await algaDeals(), remoteDeals().length]).toEqual(['conflict', ['won'], 1]);
    const { items } = await as(chooser, 'getSalesbuildrOpportunityConflict', { linkId });
    await as(chooser, 'resolveSalesbuildrOpportunityConflict', { linkId, choices: { progress: 'alga' }, seen: { progress: items[0].seen } });
    await drain();
    expect([await algaDeals(), remoteDeals().map((record) => record.statusId)]).toEqual([['won'], ['won']]);
  });

  it('asks about one that was won in Salesbuildr only, and creates no second one there', async () => {
    const { opportunityId, existing } = await twice({}, { statusId: 'won' });
    expect([await algaDeals(), remoteDeals().length]).toEqual([['open'], 1]);
    expect(await rowOf(opportunityId)).toMatchObject({ status: 'proposed', outcome: null, candidates: [{ id: existing, outcome: 'won' }] });
    await decide(opportunityId, { type: 'link', externalId: existing, externalName: NAME });
    await run();
    expect(await link('opportunity', opportunityId)).toMatchObject({ sync_status: 'conflict', metadata: { conflict: { items: ['progress'] } } });
    expect([await algaDeals(), remoteDeals().length]).toEqual([['open'], 1]);
  });

  it('offers an open match before a closed one', async () => {
    const { client, seed, existing } = await twice(WON, { statusId: 'lost' });
    const current = await seed({});
    const open = await addOpportunity(client, NAME);
    await run();
    expect((await rowOf(open)).candidates).toMatchObject([{ id: current, outcome: null }, { id: existing, outcome: 'lost' }]);
    // The closed deal is not asked about while the open one may be the match.
    expect([await algaDeals(), remoteDeals().length, await rowOf(await table('opportunities').where({ title: NAME, status: 'won' }).first('opportunity_id').then((row) => row.opportunity_id))])
      .toEqual([['open', 'won'], 2, undefined]);
  });

  it('leaves one alone that is closed on both sides', async () => {
    const { opportunityId } = await twice(WON, { statusId: 'lost' });
    expect([await algaDeals(), remoteDeals().length, await link('opportunity', opportunityId)]).toEqual([['won'], 1, undefined]);
  });

  it('creates the Salesbuildr deal once the closed one is kept separate, and asks about the latest only', async () => {
    const { client, opportunityId, existing } = await twice({ ...WON, updated_at: new Date() }, {});
    const older = await addOpportunity(client, NAME, { ...WON, updated_at: new Date('2025-01-01') });
    await run();
    expect(await link('opportunity', older)).toBeUndefined();
    await decide(opportunityId, { type: 'create' });
    expect(await rowOf(opportunityId)).toMatchObject({ status: 'excluded', candidates: [] });
    await run();
    await run();
    expect([await algaDeals(), remoteDeals()]).toMatchObject([['open', 'won', 'won'], [{ id: existing, statusId: 'open' }]]);
  });

  it('copies neither of two when the AlgaPSA one is excluded, until they are said to be different', async () => {
    const { opportunityId, seed } = await twice({}, { monthlyRevenue: 9 });
    expect(await rowOf(opportunityId)).toMatchObject({ status: 'proposed' });
    await decide(opportunityId, { type: 'exclude' });
    await run();
    // One of that name added later may just as well be the excluded one.
    await seed({ monthlyRevenue: 8 });
    await run();
    await run();
    expect([await algaDeals(), remoteDeals().length]).toEqual([['open'], 2]);
    await decide(opportunityId, { type: 'create' });
    await run();
    await run();
    expect([await algaDeals(), remoteDeals().length]).toEqual([['open', 'open', 'open'], 3]);
  });

  it('does not create one that was added by hand while it waited for a user', async () => {
    const { client } = await twice(WON, { statusId: 'lost' });
    core.seed('opportunity', { name: 'Caterpillar lounge', companyId: await remoteId('client', client), pipelineStageId: stages.identified });
    h.denied.add(`${owner.user_id} opportunities:create`);
    await run();
    expect(await table('salesbuildr_inbound_records').where({ title: 'Caterpillar lounge' }).first()).toMatchObject({ status: 'pending_apply' });
    const byHand = await addOpportunity(client, 'Caterpillar lounge');
    h.denied.clear();
    await run();
    await run();
    expect(await table('opportunities').where({ title: 'Caterpillar lounge' })).toHaveLength(1);
    expect(await rowOf(byHand)).toMatchObject({ status: 'proposed' });
  });
});

describe('both sides changed', () => {
  /** AlgaPSA says proposed and 20.00 a month, Salesbuildr says verbal and 30.00. */
  async function parked(alga: Record<string, unknown> = { stage: 'proposed', mrr_cents: 2000 }, remote?: Record<string, unknown>) {
    const client = await addClient(`Duel ${id().slice(0, 8)}`);
    const opportunityId = await addOpportunity(client, 'Tweedle duel');
    await start({ intake: { enabled: false } });
    await changeAlga(opportunityId, alga);
    changeRemote(opportunityId, remote ?? { pipelineStageId: stages.verbal, monthlyRevenue: 30 });
    const result = await run();
    const { id: linkId, sync_status } = await link('opportunity', opportunityId);
    return { opportunityId, linkId, status: sync_status, result, client };
  }
  const view = (linkId: string) => as(chooser, 'getSalesbuildrOpportunityConflict', { linkId });
  async function decision(linkId: string, choices: Record<string, string>, loss?: unknown) {
    const { items } = await view(linkId);
    return { linkId, choices, seen: Object.fromEntries(items.filter((item: any) => item.needsChoice).map((item: any) => [item.item, item.seen])), ...(loss ? { loss } : {}) };
  }
  async function choose(linkId: string, choices: Record<string, string>, loss?: unknown) {
    core.requests.length = 0;
    await as(chooser, 'resolveSalesbuildrOpportunityConflict', await decision(linkId, choices, loss));
    expect(h.queued).toMatchObject([{ name: 'salesbuildr-sync', data: { trigger: 'retry' } }]);
    await drain();
  }

  it('applies changes of different items and asks nothing', async () => {
    const { opportunityId, status } = await parked({ stage: 'proposed' }, { monthlyRevenue: 30 });
    expect(status).toBe('synced');
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'proposed', mrr_cents: 3000 });
    expect(remoteOf(opportunityId)).toMatchObject({ pipelineStageId: stages.proposed, monthlyRevenue: 30 });
  });

  it('accepts the same change made on both sides', async () => {
    const { opportunityId, status, result } = await parked({ stage: 'verbal', mrr_cents: 3000 });
    expect([status, result.results.opportunity.conflicts ?? 0, opportunityWrites()]).toEqual(['synced', 0, []]);
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'verbal', mrr_cents: 3000 });
  });

  it('writes to neither side when they disagree, counts it, and keeps the rest in step', async () => {
    const { opportunityId, linkId, status, result } = await parked();
    expect([status, result.results.opportunity.conflicts]).toEqual(['conflict', 1]);
    const untouched = async () => {
      expect(await opportunity(opportunityId)).toMatchObject({ stage: 'proposed', mrr_cents: 2000 });
      expect(remoteOf(opportunityId)).toMatchObject({ pipelineStageId: stages.verbal, monthlyRevenue: 30 });
    };
    await untouched();
    expect((await call('getSalesbuildrStatus')).counts.opportunity).toMatchObject({ review: 1 });
    expect(await view(linkId)).toMatchObject({
      alga: { stage: 'proposed', monthly: 2000 }, remote: { stage: 'Negotiation', monthly: 3000 }, changedAgain: false,
      items: [{ item: 'progress', needsChoice: true, refusals: { alga: null, salesbuildr: null } }, { item: 'value', needsChoice: true }],
    });
    await changeAlga(opportunityId, { title: 'Tweedle duel, renamed' });
    await run();
    expect(remoteOf(opportunityId).name).toBe('Tweedle duel, renamed');
    await untouched();
    await run();
    expect(opportunityWrites()).toEqual([]);
  });

  it('writes AlgaPSA\'s values to Salesbuildr when they are kept', async () => {
    const { opportunityId, linkId } = await parked();
    await choose(linkId, { progress: 'alga', value: 'alga' });
    expect(remoteOf(opportunityId)).toMatchObject({ pipelineStageId: stages.proposed, monthlyRevenue: 20 });
    const row = await link('opportunity', opportunityId);
    expect([row.sync_status, row.metadata.conflict ?? null, row.metadata.resolution ?? null]).toEqual(['synced', null, null]);
    await run();
    expect(opportunityWrites()).toEqual([]);
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'proposed', mrr_cents: 2000 });
  });

  it('writes Salesbuildr\'s values to AlgaPSA under the name of who chose', async () => {
    const { opportunityId, linkId } = await parked();
    await choose(linkId, { progress: 'salesbuildr', value: 'salesbuildr' });
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'verbal', mrr_cents: 3000 });
    expect(await table('opportunity_evidence').where({ opportunity_id: opportunityId, checkpoint: 'verbal' }).first()).toMatchObject({ recorded_by: chooser.user_id });
    expect((await link('opportunity', opportunityId)).sync_status).toBe('synced');
    await run();
    expect(opportunityWrites()).toEqual([]);
  });

  it('takes a different side for each item', async () => {
    const { opportunityId, linkId } = await parked();
    await choose(linkId, { progress: 'alga', value: 'salesbuildr' });
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'proposed', mrr_cents: 3000 });
    expect(remoteOf(opportunityId)).toMatchObject({ pipelineStageId: stages.proposed, monthlyRevenue: 30 });
    await run();
    expect([(await link('opportunity', opportunityId)).sync_status, opportunityWrites()]).toEqual(['synced', []]);
  });

  it('leaves both as they are until one moves, then follows that one', async () => {
    const { opportunityId, linkId } = await parked();
    await choose(linkId, { progress: 'leave', value: 'leave' });
    await run();
    expect((await link('opportunity', opportunityId)).sync_status).toBe('synced');
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'proposed', mrr_cents: 2000 });
    expect(remoteOf(opportunityId)).toMatchObject({ pipelineStageId: stages.verbal, monthlyRevenue: 30 });
    changeRemote(opportunityId, { monthlyRevenue: 31 });
    await run();
    expect(await opportunity(opportunityId)).toMatchObject({ stage: 'proposed', mrr_cents: 3100 });
  });

  it('drops a choice when a side moved after it, and asks again', async () => {
    const { opportunityId, linkId } = await parked({ mrr_cents: 2000 }, { monthlyRevenue: 30 });
    const stale = await decision(linkId, { value: 'salesbuildr' });
    changeRemote(opportunityId, { monthlyRevenue: 40 });
    await as(chooser, 'resolveSalesbuildrOpportunityConflict', stale);
    await drain();
    expect(await opportunity(opportunityId)).toMatchObject({ mrr_cents: 2000 });
    expect(await view(linkId)).toMatchObject({ changedAgain: true, remote: { monthly: 4000 } });
    // What the dialog showed before is refused outright once the page's own data is old.
    expect(await actions.resolveSalesbuildrOpportunityConflict(chooser, { tenant }, stale)).toMatchObject({ success: false, error: 'configuration_changed' });
    await choose(linkId, { value: 'salesbuildr' });
    expect(await opportunity(opportunityId)).toMatchObject({ mrr_cents: 4000 });
  });

  it('refuses to reopen a deal that is closed in AlgaPSA', async () => {
    const { opportunityId, linkId } = await parked({ status: 'won', stage: 'won' }, { pipelineStageId: stages.verbal });
    expect((await view(linkId)).items[0]).toMatchObject({ refusals: { alga: null, salesbuildr: 'alga_closed' } });
    expect(await actions.resolveSalesbuildrOpportunityConflict(chooser, { tenant }, await decision(linkId, { progress: 'salesbuildr' }))).toMatchObject({ success: false, error: 'invalid_settings' });
    await choose(linkId, { progress: 'alga' });
    expect(remoteOf(opportunityId).statusId).toBe('won');
    expect((await link('opportunity', opportunityId)).sync_status).toBe('synced');
  });

  it('asks for the loss reason when a loss in Salesbuildr is kept', async () => {
    const { opportunityId, linkId } = await parked({ stage: 'proposed' }, { statusId: 'lost', lossReasonDetails: 'Off with it.' });
    expect(await actions.resolveSalesbuildrOpportunityConflict(chooser, { tenant }, await decision(linkId, { progress: 'salesbuildr' }))).toMatchObject({ success: false });
    await choose(linkId, { progress: 'salesbuildr' }, { loss_reason: 'price', loss_notes: 'The Queen said no.' });
    expect(await opportunity(opportunityId)).toMatchObject({ status: 'lost', loss_reason: 'price', loss_notes: 'The Queen said no.' });
  });

  it('shows what a refused win waits for and tries again when told to', async () => {
    h.gate = { reason: 'Resolve 1 teapot first', refusal: { code: 'open_commitments', count: 1 } };
    const { opportunityId, linkId, status } = await parked({}, { statusId: 'won' });
    expect(status).toBe('conflict');
    expect(await opportunity(opportunityId)).toMatchObject({ status: 'open' });
    expect((await view(linkId)).items[0]).toMatchObject({ needsChoice: true, block: { code: 'close_gate', refusal: { code: 'open_commitments', count: 1 } } });
    await run();
    expect((await link('opportunity', opportunityId)).sync_status).toBe('conflict');
    h.gate = null;
    await choose(linkId, { progress: 'salesbuildr' });
    expect(await opportunity(opportunityId)).toMatchObject({ status: 'won' });
    expect((await link('opportunity', opportunityId)).sync_status).toBe('synced');
  });

  it('asks when two linked records differ from the start', async () => {
    const client = await addClient(`First ${id().slice(0, 8)}`);
    await start({ intake: { enabled: false } });
    const existing = core.seed('opportunity', { name: 'Unbirthday', companyId: await remoteId('client', client), pipelineStageId: stages.verbal, monthlyRevenue: 9, onetimeRevenue: 500 });
    const opportunityId = await addOpportunity(client, 'Unbirthday');
    await run();
    expect(await link('opportunity', opportunityId)).toMatchObject({ sync_status: 'proposed' });
    expect(await table('opportunities').where({ title: 'Unbirthday' })).toHaveLength(1);
    await call('confirmSalesbuildrMatches', { entity: 'opportunity' });
    await run();
    const row = await link('opportunity', opportunityId);
    expect(row).toMatchObject({ sync_status: 'conflict', external_entity_id: existing.id, metadata: { conflict: { items: ['progress', 'value'] } } });
    expect(core.records.opportunity.get(existing.id)).toMatchObject({ pipelineStageId: stages.verbal, monthlyRevenue: 9, externalIdentifier: `alga-${opportunityId}` });
  });

  it('lets an order win a deal that waits for a choice', async () => {
    const client = await addClient(`Order ${id().slice(0, 8)}`);
    const dock = await addProduct('Dock', `D-${id().slice(0, 8)}`, 1000);
    const opportunityId = await addOpportunity(client, 'Ordered duel');
    await start();
    await changeAlga(opportunityId, { stage: 'proposed' });
    changeRemote(opportunityId, { pipelineStageId: stages.verbal });
    await run();
    expect((await link('opportunity', opportunityId)).sync_status).toBe('conflict');
    const quote = core.seed('quote', {
      number: 'Q-duel', companyId: await remoteId('client', client), opportunityId: remoteOf(opportunityId).id, items: [{ productId: await remoteId('service', dock), quantity: 1, price: 10 }],
    });
    core.orderQuote(quote.id);
    changeRemote(opportunityId, { statusId: 'won' });
    await run();
    expect(await opportunity(opportunityId)).toMatchObject({ status: 'won' });
    await run();
    expect((await link('opportunity', opportunityId)).metadata.conflict?.items ?? []).not.toContain('progress');
  });
});
