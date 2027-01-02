import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import axios from 'axios';
import xero from '../src/index';
import { XeroClientService, type XeroInvoicePayload } from '../../../integrations/src/lib/xero/xeroClientService';

// The shipped XeroClientService against the emulator over HTTP, for behaviour
// that only shows up when both sides follow Xero's documentation.
const state = vi.hoisted(() => ({ secrets: new Map<string, string>() }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({
  getAppSecret: async () => undefined,
  getTenantSecret: async (tenant: string, name: string) => state.secrets.get(`${tenant}:${name}`),
  setTenantSecret: async (tenant: string, name: string, value: string) => { state.secrets.set(`${tenant}:${name}`, value); },
}) }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: {}, tenant: 'consumer-tenant' }) }));
vi.mock('../../../integrations/src/lib/providerDisconnect/lock', () => ({
  withProviderCredentialLock: async (_db: unknown, _tenant: string, _provider: string, fn: (db: unknown) => unknown) => fn({}),
  getProviderCredentialWriteDisposition: async () => 'allowed',
}));
vi.mock('../../../integrations/src/lib/providerDisconnect/retire', () => ({ retireTerminalDisconnectRecord: async () => undefined }));

const TENANT = 'consumer-tenant';
const ORG = 'consumer-org';
let host: EmulatorHost;
let vendor: string;
let control: string;
let client: XeroClientService;
let contactId: string;
let removeGuard = () => {};
const previous: Record<string, string | undefined> = {};

async function command(path: string, body: unknown = {}): Promise<any> {
  const response = await fetch(`${control}/control/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  expect(data.ok, JSON.stringify(data)).toBe(true);
  return data.result;
}
const view = async (name: string) => (await (await fetch(`${control}/control/xero/state/${name}`)).json()).result;

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [xero], controlPort: 0, ports: { xero: 0 } });
  const running = await host.start();
  vendor = `http://127.0.0.1:${running.ports.xero}`;
  control = `http://127.0.0.1:${running.controlPort}`;
  for (const key of ['XERO_OAUTH_TOKEN_URL', 'XERO_API_BASE_URL']) previous[key] = process.env[key];
  process.env.XERO_OAUTH_TOKEN_URL = `${vendor}/connect/token`;
  process.env.XERO_API_BASE_URL = `${vendor}/api.xro/2.0`;
  const guard = axios.interceptors.request.use(config => {
    if (new URL(config.url!, config.baseURL).origin !== vendor) throw new Error('Blocked external provider destination');
    config.maxRedirects = 0;
    return config;
  });
  removeGuard = () => axios.interceptors.request.eject(guard);
});

afterAll(async () => {
  removeGuard();
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await host.stop();
});

beforeEach(async () => {
  await command('xero/reset');
  state.secrets.clear();
  const redirectUri = 'http://localhost/consumer';
  await command('xero/seed/application', { type: 'confidential', clientId: 'consumer-app', clientSecret: 'fixture-secret', redirectUris: [redirectUri] });
  await command('xero/seed/organisation', { tenantId: ORG, tenantName: ORG });
  await command('xero/actions/set-connections', { clientId: 'consumer-app', xeroTenantIds: [ORG] });
  contactId = (await command('xero/seed/contact', { name: 'Consumer contact', xeroTenantId: ORG })).ContactID;
  const authorize = await fetch(`${vendor}/identity/connect/authorize?${new URLSearchParams({
    client_id: 'consumer-app', redirect_uri: redirectUri, response_type: 'code',
    scope: 'offline_access accounting.invoices accounting.contacts accounting.payments',
  })}`, { redirect: 'manual' });
  const tokens = await (await fetch(`${vendor}/connect/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', redirect_uri: redirectUri, client_id: 'consumer-app', client_secret: 'fixture-secret',
      code: new URL(authorize.headers.get('location')!).searchParams.get('code')!,
    }),
  })).json();
  state.secrets.set(`${TENANT}:xero_credentials`, JSON.stringify({ connection: {
    connectionId: 'connection', xeroTenantId: ORG, scope: tokens.scope,
    accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  } }));
  state.secrets.set(`${TENANT}:xero_client_id`, 'consumer-app');
  state.secrets.set(`${TENANT}:xero_client_secret`, 'fixture-secret');
  client = await XeroClientService.create(TENANT, 'connection');
});

const payload = (reference: string): XeroInvoicePayload => ({
  invoiceId: `alga-${reference}`, contactId, currency: 'USD', reference, amountCents: 12_345,
  lines: [{ lineId: 'line-1', amountCents: 12_345, unitAmountCents: 12_345, quantity: 1, description: 'Support' }],
});

describe('XeroClientService against the documented behaviour', () => {
  // https://developer.xero.com/documentation/api/accounting/invoices#get-invoices
  // "When you retrieve multiple invoices ... no line details are returned".
  it('P1: finds a provisional-number invoice together with its line ids', async () => {
    const [created] = await client.createInvoices([payload('INV-7')]);
    const [found] = await client.findInvoicesByProvisionalNumber(['INV-7']);
    expect(found.invoiceId).toBe(created.invoiceId);
    expect(found.lineItems.map(line => line.lineItemId)).toEqual([(created.raw as any).LineItems[0].LineItemID]);
  });

  it('P1: pages past the first 100 matches', async () => {
    for (let index = 0; index < 101; index += 1) {
      await command('xero/seed/invoice', { contactId, amountCents: 100, reference: 'INV-8', xeroTenantId: ORG });
    }
    const found = await client.findInvoicesByProvisionalNumber(['INV-8']);
    expect(found).toHaveLength(101);
    expect(found.every(invoice => invoice.lineItems.length === 1)).toBe(true);
  });

  // https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering
  // "If nothing has changed, you'll get a 304 Not Modified response".
  it('P3: treats an unchanged poll as no changes, for all three feeds', async () => {
    const since = new Date(Date.now() + 60_000).toISOString();
    await expect(client.listChangedInvoices(since, 1)).resolves.toEqual({ records: [], hasMore: false });
    await expect(client.listChangedPayments(since, 1)).resolves.toEqual({ records: [], hasMore: false });
    await expect(client.listChangedCreditNotes(since, 1)).resolves.toEqual({ records: [], hasMore: false });
  });

  // https://developer.xero.com/documentation/guides/idempotent-requests/idempotency
  it('recovers a create whose response was lost by repeating the same key', async () => {
    await command('xero/actions/arm-lost-response', { method: 'POST', pathPrefix: '/Invoices' });
    const key = { idempotencyKey: 'create-INV-9' };
    await expect(client.createInvoices([payload('INV-9')], key)).rejects.toThrow();
    const [retried] = await client.createInvoices([payload('INV-9')], key);
    const stored = await view('invoices');
    expect(stored.map((invoice: any) => invoice.InvoiceID)).toEqual([retried.invoiceId]);
  });

  it('recovers a lost create by Reference once the key has expired', async () => {
    await command('xero/actions/arm-lost-response', { method: 'POST', pathPrefix: '/Invoices' });
    await expect(client.createInvoices([payload('INV-10')])).rejects.toThrow();
    const [found] = await client.findInvoicesByProvisionalNumber(['INV-10']);
    expect(found.lineItems[0].lineItemId).toEqual(expect.any(String));
    await client.createInvoices([{ ...payload('INV-10'), externalInvoiceId: found.invoiceId,
      lines: [{ ...payload('INV-10').lines[0], externalLineItemId: found.lineItems[0].lineItemId }] }]);
    expect(await view('invoices')).toHaveLength(1);
  });

  // https://developer.xero.com/documentation/guides/oauth2/limits
  // "You should pause requests to that tenant until that time."
  const rateLimitedCalls = async () => {
    await command('xero/actions/set-rate-limits', { minute: 0 });
    await expect(client.listAccounts()).rejects.toThrow();
    await expect(client.listAccounts()).rejects.toThrow();
    const journal = (await (await fetch(`${control}/control/xero/requests`)).json()).result.requests;
    return journal.filter((request: any) => request.status === 429).length;
  };

  it('P4 (today): the client calls again straight after a 429 with Retry-After', async () => {
    expect(await rateLimitedCalls()).toBe(2);
  });

  // P4, unfixed: XeroClientService ignores Retry-After. This test starts passing,
  // and so flags itself, once the client holds back.
  it.fails('P4: the client does not call that tenant again before Retry-After has passed', async () => {
    expect(await rateLimitedCalls()).toBe(1);
  });
});
