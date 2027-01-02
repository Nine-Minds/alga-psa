import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import xeroEmulator from '../src/index';

export const DOCS = 'https://developer.xero.com/documentation/';
const SCOPE = 'offline_access accounting.invoices accounting.payments accounting.contacts accounting.settings.read';

export interface Reply { status: number; body: any; headers: Headers }

export interface XeroHarness {
  clientId: string;
  tenantId: string;
  contactId: string;
  accessToken: string;
  base: string;
  /** A call to the accounting API of the connected organisation. */
  api(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
  control(path: string, body?: unknown): Promise<any>;
  state(name: string): Promise<any>;
  advance(duration: number | string): Promise<void>;
  /** Runs the authorization-code flow for the registered app. */
  authorize(): Promise<string>;
  exchange(code: string): Promise<Reply>;
  /** POSTs one valid ACCREC invoice, overridden by `extra`, and expects success. */
  invoice(extra?: Record<string, unknown>): Promise<any>;
}

const read = async (response: Response): Promise<Reply> => {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
};

/** One emulator per file, reset and connected afresh for each test. */
export function setupXero(): XeroHarness {
  let host: EmulatorHost;
  let admin: string;
  const harness = { clientId: 'docs-app' } as XeroHarness;
  const redirectUri = 'http://localhost/docs-callback';

  harness.control = async (path, body = {}) => {
    const response = await fetch(`${admin}/control/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    expect(data.ok, JSON.stringify(data)).toBe(true);
    return data.result;
  };
  harness.state = async name => (await (await fetch(`${admin}/control/xero/state/${name}`)).json()).result;
  harness.advance = async duration => { await harness.control('clock/advance', { duration }); };
  harness.api = async (method, path, body, headers = {}) => read(await fetch(`${harness.base}/api.xro/2.0${path}`, {
    method,
    headers: {
      authorization: `Bearer ${harness.accessToken}`, 'xero-tenant-id': harness.tenantId,
      'content-type': 'application/json', ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  harness.authorize = async () => {
    const query = new URLSearchParams({ response_type: 'code', client_id: harness.clientId, redirect_uri: redirectUri, scope: SCOPE });
    const response = await fetch(`${harness.base}/identity/connect/authorize?${query}`, { redirect: 'manual' });
    return new URL(response.headers.get('location')!).searchParams.get('code')!;
  };
  harness.exchange = async code => read(await fetch(`${harness.base}/connect/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: harness.clientId, client_secret: 'docs-secret',
    }),
  }));
  harness.invoice = async (extra = {}) => {
    const reply = await harness.api('POST', '/Invoices', { Invoices: [{
      Type: 'ACCREC', Contact: { ContactID: harness.contactId },
      LineItems: [{ Description: 'Line', Quantity: 1, UnitAmount: 100 }], ...extra,
    }] });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body.Invoices[0];
  };

  beforeAll(async () => {
    host = new EmulatorHost({ emulators: [xeroEmulator], controlPort: 0, ports: { xero: 0 } });
    const { controlPort, ports } = await host.start();
    harness.base = `http://127.0.0.1:${ports.xero}`;
    admin = `http://127.0.0.1:${controlPort}`;
  });
  afterAll(async () => { await host.stop(); });
  beforeEach(async () => {
    await harness.control('xero/reset');
    await harness.control('xero/seed/application', {
      type: 'confidential', clientId: harness.clientId, clientSecret: 'docs-secret', redirectUris: [redirectUri],
    });
    harness.tenantId = (await harness.control('xero/seed/organisation', { tenantName: 'Docs Org' })).tenantId;
    await harness.control('xero/actions/set-connections', { clientId: harness.clientId, xeroTenantIds: [harness.tenantId] });
    harness.accessToken = (await harness.exchange(await harness.authorize())).body.access_token;
    harness.contactId = (await harness.control('xero/seed/contact', { name: 'Docs Customer', xeroTenantId: harness.tenantId })).ContactID;
  });
  return harness;
}

export const message = (reply: Reply): string => reply.body.Elements[0].ValidationErrors[0].Message;
export const epoch = (wrapped: string): number => Number(/^\/Date\((\d+)\+0000\)\/$/.exec(wrapped)![1]);
export const httpDate = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, '');
