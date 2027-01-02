import { describe, expect, it } from 'vitest';
import type { HostEnv } from '@alga-psa/emulator-host';
import { XeroEmulatorCore } from '../src/core';
import { DOCS, setupXero } from './harness';

const xero = setupXero();
const body = (extra: Record<string, unknown> = {}) => ({ Invoices: [{
  Type: 'ACCREC', Contact: { ContactID: xero.contactId },
  LineItems: [{ Description: 'Line', Quantity: 1, UnitAmount: 100 }], ...extra,
}] });
const create = (key: string, payload: unknown = body(), method = 'POST', path = '/Invoices') =>
  xero.api(method, path, payload, { 'Idempotency-Key': key });
const count = async () => (await xero.state('invoices')).length;
const limits = (values: Record<string, number>) => xero.control('xero/actions/set-rate-limits', values);
const ping = () => xero.api('GET', '/Organisation');

describe(`Idempotency-Key (${DOCS}guides/idempotent-requests/idempotency)`, () => {
  it('replays the first response to a repeated invoice or contact write, for six minutes', async () => {
    const first = await create('k');
    await xero.advance('5m');
    const again = await create('k');
    expect(again.body).toEqual(first.body);
    expect(await count()).toBe(1);
    const contact = { Contacts: [{ Name: 'Once' }] };
    const saved = await create('c', contact, 'PUT', '/Contacts');
    expect(await create('c', contact, 'PUT', '/Contacts')).toMatchObject({ status: 200, body: saved.body });
    // Six minutes after the first call the key is forgotten.
    await xero.advance('2m');
    expect((await create('k')).body.Invoices[0].InvoiceID).not.toBe(first.body.Invoices[0].InvoiceID);
    expect(await count()).toBe(2);
  });

  it('refuses the key with a different body, method or URL', async () => {
    const payload = body();
    await create('k', payload);
    for (const [changed, method, path] of [
      [body({ Reference: 'changed' }), 'POST', '/Invoices'],
      [payload, 'PUT', '/Invoices'],
      [payload, 'POST', '/Invoices?unitdp=4'],
    ] as const) {
      const reply = await create('k', changed, method, path);
      expect(reply.status).toBe(400);
      expect(reply.body.Detail).toBe('Idempotency Key: k is used with a different request.');
    }
    expect(await count()).toBe(1);
  });

  it('refuses a key over 128 characters without cutting it', async () => {
    const shared = 'k'.repeat(128);
    expect((await create(shared)).status).toBe(200);
    for (const key of [`a${shared}`, `b${shared}`]) {
      const reply = await create(key);
      expect(reply.status).toBe(400);
      expect(reply.body.Detail).toBe(`Idempotency Key: ${key} with length 129 is too long.`);
    }
    expect(await count()).toBe(1);
  });

  it('replays a cached error even once the request would succeed', async () => {
    const draft = (await create('draft')).body.Invoices[0];
    const payment = { Payments: [{ Invoice: { InvoiceID: draft.InvoiceID }, Account: { Code: '090' }, Amount: 5, Date: '2026-05-01' }] };
    const pay = () => create('early', payment, 'PUT', '/Payments');
    const refused = await pay();
    expect(refused.status).toBe(400);
    await xero.api('POST', '/Invoices', { Invoices: [{ InvoiceID: draft.InvoiceID, Status: 'AUTHORISED' }] });
    expect(await pay()).toMatchObject({ status: 400, body: refused.body });
    expect(await xero.state('payments')).toHaveLength(0);
  });

  it('runs two requests made at once only once', async () => {
    const payload = body();
    const [first, second] = await Promise.all([create('twice', payload), create('twice', payload)]);
    expect(second.body).toEqual(first.body);
    expect(await count()).toBe(1);
  });

  it('ignores the header on DELETE', async () => {
    const missing = () => xero.api('DELETE', '/CreditNotes/none/Allocations/none', undefined, { 'Idempotency-Key': 'd' });
    await create('d');
    // The key is already used by a different request; a DELETE is not held to it.
    expect((await missing()).status).toBe(404);
  });

  it('keeps keys per app and results per tenant', async () => {
    const first = await create('shared');
    const other = (await xero.control('xero/seed/organisation', { tenantName: 'Second' })).tenantId;
    await xero.control('xero/actions/set-connections', { clientId: xero.clientId, xeroTenantIds: [xero.tenantId, other] });
    xero.accessToken = (await xero.exchange(await xero.authorize())).body.access_token;
    const tenantId = xero.tenantId;
    const contactId = (await xero.control('xero/seed/contact', { name: 'There', xeroTenantId: other })).ContactID;
    const payload = body({ Contact: { ContactID: contactId } });
    xero.tenantId = other;
    // A different body under the same key is refused whichever tenant it is for.
    expect((await create('shared', payload)).status).toBe(400);
    xero.tenantId = tenantId;
    expect((await create('shared')).body).toEqual(first.body);
  });
});

describe(`rate limits (${DOCS}guides/oauth2/limits)`, () => {
  it('starts at the documented limits and reports what remains', async () => {
    const reply = await ping();
    expect(Object.fromEntries(['x-daylimit-remaining', 'x-minlimit-remaining', 'x-appminlimit-remaining']
      .map(name => [name, reply.headers.get(name)]))).toEqual({
      'x-daylimit-remaining': '4999', 'x-minlimit-remaining': '59', 'x-appminlimit-remaining': '9999',
    });
  });

  it('answers the 61st call in a minute with 429 and Retry-After, then recovers', async () => {
    for (let call = 0; call < 60; call += 1) expect((await ping()).status).toBe(200);
    const refused = await ping();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('x-rate-limit-problem')).toBe('minute');
    const retryAfter = Number(refused.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    await xero.advance('1m');
    expect((await ping()).status).toBe(200);
  });

  it.each([['day', { day: 1 }], ['appminute', { appMinute: 1 }]])('enforces the %s limit', async (problem, values) => {
    await limits(values);
    expect((await ping()).status).toBe(200);
    const refused = await ping();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('x-rate-limit-problem')).toBe(problem);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('allows five calls in progress and refuses the sixth', async () => {
    await limits({ responseDelayMs: 200 });
    const replies = await Promise.all(Array.from({ length: 6 }, ping));
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await ping()).status).toBe(200);
  });

  it('counts each tenant on its own', async () => {
    const other = (await xero.control('xero/seed/organisation', { tenantName: 'Second' })).tenantId;
    await xero.control('xero/actions/set-connections', { clientId: xero.clientId, xeroTenantIds: [xero.tenantId, other] });
    await limits({ minute: 1 });
    expect((await ping()).status).toBe(200);
    expect((await ping()).status).toBe(429);
    xero.tenantId = other;
    expect((await ping()).status).toBe(200);
  });

  it('refuses before idempotency and validation, changing and caching nothing', async () => {
    await limits({ minute: 0 });
    expect((await create('limited')).status).toBe(429);
    expect((await create('limited', { nonsense: true })).status).toBe(429);
    await xero.control('xero/actions/reset-rate-limits');
    expect((await create('limited')).status).toBe(200);
    expect(await count()).toBe(1);
    await limits({ minute: 0 });
    xero.accessToken = 'bad';
    expect((await ping()).status).toBe(401);
  });
});

describe(`authorization and connections (${DOCS}guides/oauth2/auth-flow)`, () => {
  const connections = async (query = '') => {
    const response = await fetch(`${xero.base}/connections${query}`, { headers: { authorization: `Bearer ${xero.accessToken}` } });
    return response.json() as Promise<any[]>;
  };

  it('expires an authorization code after five minutes', async () => {
    const early = await xero.authorize();
    await xero.advance('4m');
    expect((await xero.exchange(early)).status).toBe(200);
    const late = await xero.authorize();
    await xero.advance('6m');
    expect((await xero.exchange(late)).body).toMatchObject({ error: 'invalid_grant' });
  });

  it('describes a connection and filters by authEventId', async () => {
    const [connection] = await connections();
    expect(connection).toMatchObject({ tenantId: xero.tenantId, tenantType: 'ORGANISATION' });
    for (const key of ['id', 'authEventId', 'createdDateUtc', 'updatedDateUtc']) expect(connection[key], key).toBeTruthy();
    expect(await connections(`?authEventId=${connection.authEventId}`)).toHaveLength(1);
    expect(await connections('?authEventId=none')).toEqual([]);
    await xero.advance('1m');
    for (const xeroTenantIds of [[], [xero.tenantId]]) {
      await xero.control('xero/actions/set-connections', { clientId: xero.clientId, xeroTenantIds });
    }
    const [reconnected] = await connections();
    expect(reconnected.createdDateUtc).toBe(connection.createdDateUtc);
    expect(reconnected.updatedDateUtc).not.toBe(connection.updatedDateUtc);
    expect(reconnected.authEventId).not.toBe(connection.authEventId);
  });

  // OpenAPI xero-identity.yaml: DELETE /Connections/{id} is 204, or 404.
  it('removes a connection, after which the tenant is not reachable', async () => {
    const [connection] = await connections();
    const remove = () => fetch(`${xero.base}/connections/${connection.id}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${xero.accessToken}` },
    });
    expect((await remove()).status).toBe(204);
    expect(await connections()).toEqual([]);
    expect((await ping()).status).not.toBe(200);
    expect((await remove()).status).toBe(404);
  });
});

describe('saved state', () => {
  it('loads a state file written before the new fields existed', async () => {
    const env = { clock: { now: () => new Date('2026-05-01T00:00:00Z') }, rng: Math.random } as unknown as HostEnv;
    const source = new XeroEmulatorCore(env);
    const tenantId = source.seedOrganisation({ tenantName: 'Old' }).tenantId;
    source.upsertInvoice(tenantId, { InvoiceNumber: 'OLD-1', Total: 5, Status: 'PAID', LineItems: [] });
    const saved = source.snapshot() as unknown as Record<string, unknown>;
    delete saved.connectionRecords;
    delete saved.accountTaxTypes;
    const restored = new XeroEmulatorCore(env);
    restored.restore(JSON.parse(JSON.stringify(saved)));
    expect(restored.invoices()).toEqual([expect.objectContaining({ InvoiceNumber: 'OLD-1', Status: 'PAID' })]);
    expect(restored.accounts().find(account => account.Code === '200')!.TaxType).toBe('NONE');
  });
});
