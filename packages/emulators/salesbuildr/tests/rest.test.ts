/**
 * The emulator's wire contract over real HTTP, from Salesbuildr's published
 * OpenAPI document. AlgaPSA's own client and sync are driven against this
 * emulator from ee/packages/salesbuildr/tests and the Enterprise integration
 * suite; importing product code here would make the Nx graph circular.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import salesbuildr from '../src/index';
import { SALESBUILDR_DEFAULT_API_KEY, type SalesbuildrEmulatorCore } from '../src/core';

let host: EmulatorHost;
let core: SalesbuildrEmulatorCore;
let vendor: string;
let control: string;

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [salesbuildr], controlPort: 0, ports: { salesbuildr: 0 } });
  const started = await host.start();
  control = `http://127.0.0.1:${started.controlPort}/control/salesbuildr`;
  vendor = `http://127.0.0.1:${started.ports.salesbuildr}/public-api`;
  core = host.instance('salesbuildr').core as SalesbuildrEmulatorCore;
});
afterAll(() => host.stop());
beforeEach(() => core.reset());

async function call(method: string, path: string, body?: unknown, key = SALESBUILDR_DEFAULT_API_KEY) {
  const response = await fetch(`${vendor}${path}`, {
    method, headers: { 'api-key': key, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}
const company = (patch: Record<string, unknown> = {}) => ({ name: 'Tin Man Ltd', number: 'T1', type: 'customer', ...patch });

describe('authentication and limits', () => {
  it('accepts only the configured api-key header', async () => {
    expect((await call('GET', '/company', undefined, 'wrong-key')).status).toBe(401);
    expect((await call('GET', '/company')).status).toBe(200);
  });

  it('counts down the window and answers 429 with Retry-After past it', async () => {
    core.configure({ requestsPerWindow: 2, windowSeconds: 60 });
    const first = await call('GET', '/category');
    expect(first.headers.get('x-ratelimit-limit')).toBe('2');
    expect(first.headers.get('x-ratelimit-remaining')).toBe('1');
    await call('GET', '/category');
    const refused = await call('GET', '/category');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('switches a 429 on for a number of requests through the control API', async () => {
    await fetch(`${control}/faults/rate-limit/arm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ remaining: 1, retryAfterSeconds: 3 }),
    });
    const refused = await call('GET', '/company');
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '3']);
    expect((await call('GET', '/company')).status).toBe(200);
  });
});

describe('companies', () => {
  it('upserts by external identifier and never returns the number', async () => {
    const created = await call('PUT', '/company/ext/alga-1', company());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Tin Man Ltd', externalIdentifier: 'alga-1', externalIdentifiers: { 'public-api': 'alga-1' } });
    expect(created.body.number).toBeUndefined();
    const updated = await call('PUT', '/company/ext/alga-1', company({ name: 'Tin Man GmbH' }));
    expect([updated.status, updated.body.id]).toEqual([200, created.body.id]);
  });

  it('links an existing record by id, keeping the other system\'s identifier', async () => {
    const [existing] = [...core.records.company.values()];
    const linked = await call('PUT', `/company/${existing.id}`, company({ externalIdentifier: 'alga-2' }));
    expect(linked.body.externalIdentifiers).toEqual({ autotask: '29683515', 'public-api': 'alga-2' });
  });

  it('refuses missing required fields, unknown fields, partial addresses and a taken identifier', async () => {
    expect((await call('PUT', '/company/ext/alga-3', { name: 'x' })).body.message).toMatch(/number/);
    expect((await call('PUT', '/company/ext/alga-3', company({ nope: 1 }))).body.message).toMatch(/nope/);
    expect((await call('PUT', '/company/ext/alga-3', company({ address: { street: 'a' } }))).status).toBe(400);
    await call('PUT', '/company/ext/alga-3', company());
    const [existing] = [...core.records.company.values()];
    expect((await call('PUT', `/company/${existing.id}`, company({ externalIdentifier: 'alga-3' }))).status).toBe(409);
  });

  it('pages, sorts and searches, in either list shape', async () => {
    core.clear();
    for (const name of ['b', 'c', 'a']) core.seed('company', { name });
    const names = (body: any) => (Array.isArray(body) ? body : body.results).map((row: any) => row.name);
    expect(names((await call('GET', '/company?sort=%2Bname&size=2')).body)).toEqual(['a', 'b']);
    expect(names((await call('GET', '/company?sort=-name&size=2&from=1')).body)).toEqual(['b', 'a']);
    expect(names((await call('GET', '/company?query=c')).body)).toEqual(['c']);
    core.configure({ companyListShape: 'object', maxPageSize: 1 });
    const page = (await call('GET', '/company?size=100')).body;
    expect([page.results.length, page.total]).toEqual([1, 3]);
  });
});

describe('contacts', () => {
  const contact = (companyId: string, patch: Record<string, unknown> = {}) => ({
    firstName: 'A', middleName: '', lastName: 'B', email: 'a@b.test', phone: '', mobilePhone: '', companyId, companyExtId: '', isActive: true, ...patch,
  });

  it('upserts without a body, reads back by identifier, and marks an inactive contact deleted', async () => {
    const [owner] = [...core.records.company.values()];
    const written = await call('PUT', '/contact/ext/alga-c1', contact(owner.id));
    expect([written.status, written.body]).toEqual([200, null]);
    const read = await call('GET', '/contact/ext/alga-c1');
    expect(read.body).toMatchObject({ email: 'a@b.test', deleted: null });
    await call('PUT', `/contact/${read.body.id}`, contact(owner.id, { isActive: false, externalIdentifier: 'alga-c1' }));
    expect((await call('GET', `/contact/${read.body.id}`)).body.deleted).toEqual(expect.any(String));
  });
});

describe('products', () => {
  it('creates up to 100 in a batch, all or nothing', async () => {
    const categoryId = [...core.categories.keys()][0];
    const product = (index: number) => ({ name: `P${index}`, categoryId, externalIdentifier: `alga-p${index}` });
    const before = core.records.product.size;
    expect((await call('POST', '/product/batch', { products: [product(1), { name: 'no category' }] })).status).toBe(400);
    expect(core.records.product.size).toBe(before);
    const created = await call('POST', '/product/batch', { products: Array.from({ length: 100 }, (_, index) => product(index)) });
    expect([created.status, created.body.products.length]).toEqual([201, 100]);
    expect((await call('POST', '/product/batch', { products: Array.from({ length: 101 }, (_, index) => product(index + 200)) })).status).toBe(400);
  });

  it('replaces inventories by product id only', async () => {
    const [product] = [...core.records.product.values()];
    await call('PUT', `/product/${product.id}/inventory`, { inventories: [{ costPrice: 1.5, quantity: 3 }, { costPrice: 1.5, quantity: 4, locationId: 'x' }] });
    await call('PUT', `/product/${product.id}/inventory`, { inventories: [{ costPrice: 2, quantity: 9 }] });
    expect(core.inventories.get(product.id)).toEqual([{ costPrice: 2, quantity: 9 }]);
    expect((await call('PUT', '/product/nope/inventory', { inventories: [] })).status).toBe(404);
  });

  it('performs the write and drops the connection for a lost response', async () => {
    const categoryId = [...core.categories.keys()][0];
    core.armFault({ operation: 'POST /product/batch', status: 0, message: '', retryAfterSeconds: null, loseResponse: true, remaining: 1 });
    await expect(call('POST', '/product/batch', { products: [{ name: 'L', categoryId, externalIdentifier: 'alga-l' }] })).rejects.toThrow();
    expect(core.findByExt('product', 'alga-l')).toBeDefined();
  });
});

it('answers 501 for an operation it does not model', async () => {
  expect((await call('GET', '/quote')).status).toBe(501);
});

it('survives a snapshot round trip', () => {
  core.seed('company', { name: 'Persisted' });
  const snapshot = JSON.parse(JSON.stringify(core.snapshot()));
  core.reset();
  core.restore(snapshot);
  expect([...core.records.company.values()].map((row) => row.name)).toContain('Persisted');
});
