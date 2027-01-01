/** Opportunities, quotes, sync state and webhook delivery over real HTTP. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import salesbuildr from '../src/index';
import { SALESBUILDR_DEFAULT_API_KEY, type SalesbuildrEmulatorCore } from '../src/core';

let host: EmulatorHost;
let core: SalesbuildrEmulatorCore;
let vendor: string;
let control: string;
let receiver: http.Server;
let receiverUrl: string;
let answers: number[] = [];
const received: Array<{ headers: http.IncomingHttpHeaders; body: any }> = [];

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [salesbuildr], controlPort: 0, ports: { salesbuildr: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}/control/salesbuildr`;
  vendor = `http://127.0.0.1:${started.ports.salesbuildr}/public-api`;
  core = host.instance('salesbuildr').core as SalesbuildrEmulatorCore;
  receiver = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(raw) });
      res.statusCode = answers.shift() ?? 200;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => { receiver.listen(0, '127.0.0.1', resolve); });
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});
afterAll(async () => {
  await host.stop();
  await new Promise((resolve) => { receiver.close(resolve); });
});
beforeEach(() => {
  core.reset();
  received.length = 0;
  answers = [];
});

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${vendor}${path}`, {
    method, headers: { 'api-key': SALESBUILDR_DEFAULT_API_KEY, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}
async function act(path: string, params: unknown = {}) {
  const response = await fetch(`${control}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
  expect(response.status).toBe(200);
  return ((await response.json()) as any).result;
}
const first = (resource: 'company' | 'contact' | 'product') => [...core.records[resource].values()][0];
const stage = (index: number) => [...core.stages.values()][index].id;

describe('opportunities', () => {
  const create = (patch: Record<string, unknown> = {}) => call('PUT', '/opportunity/ext/alga-o1', {
    name: 'Croquet lawn', companyId: first('company').id, pipelineStageId: stage(0), monthlyRevenue: 100, onetimeRevenue: 2500.5, ...patch,
  });

  it('upserts by external identifier and returns stage, status and currency', async () => {
    const created = await create();
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      externalIdentifier: 'alga-o1', statusId: 'open', useQuoteTotals: false, currency: 'USD', pipelineStage: { id: stage(0), name: 'Qualification' }, updatedAt: expect.any(String),
    });
    expect((await create({ name: 'Croquet' })).status).toBe(200);
    expect((await call('GET', '/opportunity')).body).toMatchObject({ total: 1, results: [{ name: 'Croquet' }] });
    expect((await create({ statusId: 'won' })).status).toBe(400);
    expect((await create({ pipelineStageId: 'nope' })).status).toBe(400);
  });

  it('keeps what an update leaves out, unless told to clear it', async () => {
    const { body } = await create();
    const kept = await call('PUT', `/opportunity/${body.id}`, { name: 'Renamed' });
    expect(kept.body).toMatchObject({ name: 'Renamed', monthlyRevenue: 100, pipelineStageId: stage(0) });
    core.configure({ opportunityWritesClearOmitted: true });
    const cleared = await call('PUT', `/opportunity/${body.id}`, { name: 'Renamed again' });
    expect(cleared.body).toMatchObject({ monthlyRevenue: null, pipelineStageId: null });
  });

  it('ignores written revenue while the quote decides it', async () => {
    const { body } = await create();
    core.patch('opportunity', body.id, { useQuoteTotals: true });
    expect((await call('PUT', `/opportunity/${body.id}`, { monthlyRevenue: 999 })).body.monthlyRevenue).toBe(100);
  });

  it('wins and loses by external identifier, and refuses a closed one unless switched to accept', async () => {
    const { body } = await create();
    const won = await call('POST', '/opportunity/ext/alga-o1/win');
    expect([won.status, won.body]).toEqual([201, null]);
    expect((await call('GET', `/opportunity/${body.id}`)).body).toMatchObject({ statusId: 'won', closedAt: expect.any(String), lostDate: null });
    expect((await call('POST', '/opportunity/ext/alga-o1/lose')).status).toBe(400);
    core.configure({ closedOpportunityWinLose: 'accept' });
    expect((await call('POST', '/opportunity/ext/alga-o1/lose')).status).toBe(201);
    expect((await call('GET', `/opportunity/${body.id}`)).body).toMatchObject({ statusId: 'lost', lostDate: expect.any(String) });
    expect((await call('POST', '/opportunity/ext/alga-unknown/win')).status).toBe(404);
  });
});

describe('quotes', () => {
  const seedQuote = (patch: Record<string, unknown> = {}) => core.seed('quote', {
    id: 'quo-1', number: 'Q-1', title: 'Docks', companyId: first('company').id, contactId: first('contact').id,
    items: [
      { productId: first('product').id, quantity: 2, setupPrice: 10 },
      { name: 'Support', price: 50, term: 'month', quantity: 1 },
    ],
    ...patch,
  });

  it('returns the records a quote names, its lines and a total per term', async () => {
    seedQuote();
    const { body } = await call('GET', '/quote/quo-1');
    expect(body).toMatchObject({
      status: 'draft', number: 'Q-1', tenantCurrency: 'USD', company: { name: 'Northwind Traders' }, contact: { name: 'Dorothy Gale', email: 'dorothy@northwind.test' }, opportunity: null,
      items: [{ name: 'Ruby Slippers Dock', mpn: 'RSD-100', price: 199, term: 'one-time', product: { id: first('product').id } }, { name: 'Support', product: null, term: 'month' }],
      totals: [{ label: 'one-time', price: 418 }, { label: 'month', price: 50 }],
    });
    expect((await call('GET', '/quote/nope')).status).toBe(404);
  });

  it('lists approved quotes in a time range as a bare array without lines', async () => {
    seedQuote({ status: 'approved', approvedAt: '2026-03-02T10:00:00.000Z' });
    seedQuote({ id: 'quo-2', status: 'approved', approvedAt: '2026-05-02T10:00:00.000Z' });
    seedQuote({ id: 'quo-3' });
    const { body } = await call('GET', '/quote/approved?size=100&from=0&filters=approvedAt:2026-03-02T10:00:00.000Z|2026-04-01T00:00:00.000Z');
    expect(body.map((row: any) => row.id)).toEqual(['quo-1']);
    expect(body[0].items).toBeUndefined();
    expect((await call('GET', '/quote/approved')).body).toHaveLength(2);
    expect((await call('GET', '/quote/approved?filters=status:x')).status).toBe(400);
  });

  it('records the sync state outside the rate limit', async () => {
    seedQuote();
    core.configure({ requestsPerWindow: 1 });
    await call('GET', '/category');
    expect((await call('GET', '/category')).status).toBe(429);
    const state = { state: 'error', error: 'AlgaPSA: no such client', externalIdentifier: '' };
    expect((await call('PUT', '/sync-state/quote/quo-1', state)).status).toBe(200);
    expect(core.syncStates.get('quote/quo-1')).toEqual(state);
    expect((await call('PUT', '/sync-state/quote/quo-1', { state: 'done', error: '', externalIdentifier: '' })).status).toBe(400);
    expect((await call('PUT', '/sync-state/quote/quo-1', { state: 'ok' })).status).toBe(400);
    expect((await call('PUT', '/sync-state/quote/nope', state)).status).toBe(404);
  });
});

describe('webhooks', () => {
  const setWebhook = (patch: Record<string, unknown> = {}) => act('actions/set-webhook', { id: 'hook', url: receiverUrl, headers: { 'X-Webhook-Secret': 'looking-glass' }, ...patch });

  it('sends an order with the configured headers, and the same event again on request', async () => {
    core.seed('quote', { id: 'quo-1', companyId: first('company').id });
    await setWebhook();
    const { deliveries } = await act('actions/order-quote', { id: 'quo-1', approverName: 'Dorothy' });
    expect(deliveries).toMatchObject([{ outcome: 'delivered', status: 200, attempt: 1 }]);
    expect(received[0].headers['x-webhook-secret']).toBe('looking-glass');
    expect(received[0].body).toMatchObject({
      event: 'quote.ordered', eventId: expect.any(String), timestamp: expect.any(String), metadata: { quoteId: 'quo-1' },
      data: { quote: { id: 'quo-1', status: 'ordered', approvedAt: expect.any(String), approvers: [{ name: 'Dorothy' }] } },
    });
    await act('actions/redeliver', { eventId: received[0].body.eventId });
    expect(received[1].body).toEqual(received[0].body);
    const view = (await (await fetch(`${control}/state/webhooks`)).json()) as any;
    expect(JSON.stringify(view)).not.toContain('looking-glass');
  });

  it('announces edits and API writes, but only the subscribed events', async () => {
    await setWebhook({ subscribedEvents: ['opportunity.created', 'opportunity.status_changed'] });
    const { body } = await call('PUT', '/opportunity/ext/alga-o1', { name: 'Tea', companyId: first('company').id });
    await vi.waitFor(() => expect(received.map((entry) => entry.body.event)).toEqual(['opportunity.created']));
    await act('actions/patch-record', { resource: 'opportunity', id: body.id, patch: { monthlyRevenue: 5 } });
    await act('actions/patch-record', { resource: 'opportunity', id: body.id, patch: { statusId: 'lost' } });
    expect(received.slice(1).map((entry) => entry.body)).toMatchObject([
      { event: 'opportunity.status_changed', metadata: { opportunityId: body.id, oldStatusId: 'open', newStatusId: 'lost' } },
    ]);
  });

  it('repeats a refused delivery three times, two, four and eight seconds apart', async () => {
    core.seed('quote', { id: 'quo-1' });
    await setWebhook();
    answers = [500, 500, 500, 500];
    await act('actions/order-quote', { id: 'quo-1' });
    for (const seconds of [2, 4, 8]) {
      expect(core.pendingRetries[0].dueAtMs - Date.parse(core.deliveries.at(-1)!.at)).toBeLessThanOrEqual(seconds * 1000 + 50);
      expect(core.pendingRetries[0].dueAtMs - Date.parse(core.deliveries.at(-1)!.at)).toBeGreaterThan(seconds * 1000 - 50);
      const before = core.deliveries.length;
      host.clock.advance(`${seconds}s`);
      // The background pump may get there first; either way it is sent once.
      await act('actions/flush-retries');
      await vi.waitFor(() => expect(core.deliveries).toHaveLength(before + 1));
    }
    expect(core.pendingRetries).toEqual([]);
    expect(core.deliveries.map((delivery) => delivery.attempt)).toEqual([1, 2, 3, 4]);
    expect(new Set(received.map((entry) => entry.body.eventId)).size).toBe(1);
  });

  it('drops deliveries without repeating them', async () => {
    core.seed('quote', { id: 'quo-1' });
    await setWebhook();
    await act('faults/drop-deliveries/arm', { remaining: 1 });
    const { deliveries } = await act('actions/order-quote', { id: 'quo-1' });
    expect(deliveries).toMatchObject([{ outcome: 'dropped' }]);
    expect([received.length, core.pendingRetries.length]).toEqual([0, 0]);
    expect((await call('GET', '/quote/quo-1')).body.status).toBe('ordered');
  });
});
