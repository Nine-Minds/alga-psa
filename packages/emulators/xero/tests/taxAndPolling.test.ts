import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import xeroEmulator from '../src/index';

let host: EmulatorHost;
let base: string;
let control: string;
let accessToken: string;
let tenantId: string;
let contactId: string;

const SCOPE = 'offline_access accounting.invoices accounting.contacts';

async function controlPost(path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${control}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

function authed(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    'xero-tenant-id': tenantId,
    'content-type': 'application/json',
    ...extra,
  };
}

function api(path: string): string {
  return `${base}/api.xro/2.0${path}`;
}

/** Epoch milliseconds of the documented `/Date(ms+0000)/` form, or of ISO text from the control surface. */
function epoch(value: string): number {
  const wrapped = /^\/Date\((\d+)\+0000\)\/$/.exec(value);
  return wrapped ? Number(wrapped[1]) : Date.parse(value);
}

async function createInvoice(body: Record<string, unknown>): Promise<any> {
  const response = await fetch(api('/Invoices'), {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({ Invoices: [{ Type: 'ACCREC', Contact: { ContactID: contactId }, ...body }] }),
  });
  expect(response.status).toBe(200);
  return (await response.json()).Invoices[0];
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [xeroEmulator], controlPort: 0, ports: { xero: 0 } });
  const { controlPort, ports } = await host.start();
  base = `http://127.0.0.1:${ports.xero}`;
  control = `http://127.0.0.1:${controlPort}`;

  expect((await controlPost('/control/xero/seed/application', {
    type: 'confidential', clientId: 'tax-app', clientSecret: 'tax-secret',
    redirectUris: ['http://localhost/callback'],
  })).ok).toBe(true);
  const org = (await controlPost('/control/xero/seed/organisation', { tenantName: 'Tax Org' })).result;
  tenantId = org.tenantId;
  expect((await controlPost('/control/xero/actions/set-connections', {
    clientId: 'tax-app', xeroTenantIds: [tenantId],
  })).ok).toBe(true);

  const authorize = new URL(`${base}/identity/connect/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code', client_id: 'tax-app', redirect_uri: 'http://localhost/callback', scope: SCOPE,
  }).toString();
  const redirect = await fetch(authorize, { redirect: 'manual' });
  const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!;
  const tokenResponse = await fetch(`${base}/connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: 'http://localhost/callback',
      client_id: 'tax-app', client_secret: 'tax-secret',
    }),
  });
  accessToken = (await tokenResponse.json()).access_token;

  const contact = await fetch(api('/Contacts'), {
    method: 'POST', headers: authed(), body: JSON.stringify({ Contacts: [{ Name: 'Tax Contact' }] }),
  });
  contactId = (await contact.json()).Contacts[0].ContactID;
});

afterAll(async () => {
  await host.stop();
});

describe('xero emulator tax and changed-invoice protocol', { shuffle: false }, () => {
  it('NoTax forces NONE and zero tax, with totals equal to net', async () => {
    const invoice = await createInvoice({
      InvoiceNumber: 'TAX-NOTAX',
      LineAmountTypes: 'NoTax',
      LineItems: [
        { Description: 'A', Quantity: 1, UnitAmount: 100, LineAmount: 100, TaxType: 'OUTPUT' },
        { Description: 'B', Quantity: 2, UnitAmount: 10, LineAmount: 20, TaxType: 'NONE' },
      ],
    });
    expect(invoice.TotalTax).toBe(0);
    expect(invoice.SubTotal).toBe(120);
    expect(invoice.Total).toBe(120);
    expect(invoice.LineItems.map((line: any) => line.TaxType)).toEqual(['NONE', 'NONE']);
    expect(invoice.LineItems.map((line: any) => line.TaxAmount)).toEqual([0, 0]);
  });

  it('a configured TaxType calculates line and invoice totals', async () => {
    const invoice = await createInvoice({
      InvoiceNumber: 'TAX-OUTPUT',
      LineAmountTypes: 'Exclusive',
      LineItems: [
        { Description: 'Taxed', Quantity: 1, UnitAmount: 100, LineAmount: 100, TaxType: 'OUTPUT' },
        { Description: 'Exempt', Quantity: 1, UnitAmount: 50, LineAmount: 50, TaxType: 'NONE' },
      ],
    });
    expect(invoice.LineItems[0].TaxAmount).toBe(8.25);
    expect(invoice.LineItems[1].TaxAmount).toBe(0);
    expect(invoice.TotalTax).toBe(8.25);
    expect(invoice.SubTotal).toBe(150);
    expect(invoice.Total).toBe(158.25);
  });

  // Xero documents that Avalara rate look up "does not work for transactions imported through the API"
  // (https://developer.xero.com/documentation/api/accounting/taxrates); its actual answer is unknown.
  it('refuses AVALARA on a write, says the refusal is the emulator\'s own, and stores nothing', async () => {
    const response = await fetch(api('/Invoices'), {
      method: 'POST',
      headers: authed(),
      body: JSON.stringify({ Invoices: [{
        Type: 'ACCREC', Contact: { ContactID: contactId }, InvoiceNumber: 'TAX-AVALARA',
        LineItems: [{ Description: 'Auto', Quantity: 1, UnitAmount: 200, LineAmount: 200, TaxType: 'AVALARA' }],
      }] }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).Elements[0].ValidationErrors[0].Message).toContain('emulator message');
    const state = await (await fetch(`${control}/control/xero/state/invoices`)).json();
    expect(state.result.map((invoice: any) => invoice.InvoiceNumber)).not.toContain('TAX-AVALARA');
  });

  it('out-of-band tax edit changes only tax and advances UpdatedDateUTC', async () => {
    const invoice = await createInvoice({
      InvoiceNumber: 'TAX-EDIT',
      LineAmountTypes: 'Exclusive',
      LineItems: [{ Description: 'Line', Quantity: 1, UnitAmount: 100, LineAmount: 100, TaxType: 'OUTPUT' }],
    });
    const before = invoice.UpdatedDateUTC;
    const edited = await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: invoice.InvoiceID,
      xeroTenantId: tenantId,
      lineTaxTypes: ['OUTPUT2'],
    });
    expect(edited.ok).toBe(true);
    const after = edited.result;
    expect(after.TotalTax).toBe(5);
    expect(after.Total).toBe(105);
    expect(after.UpdatedDateUTC).not.toBe(before);
    expect(epoch(after.UpdatedDateUTC)).toBeGreaterThan(epoch(before));
  });

  it('records outbound requests, including the TaxType Alga actually sent', async () => {
    await createInvoice({
      InvoiceNumber: 'TAX-INSPECT',
      LineAmountTypes: 'Exclusive',
      LineItems: [{ Description: 'Line', Quantity: 1, UnitAmount: 10, LineAmount: 10, TaxType: 'OUTPUT' }],
    });
    const view = await (await fetch(`${control}/control/xero/state/received-requests`)).json();
    const posts = view.result.filter((request: any) => request.method === 'POST' && request.path.includes('/Invoices'));
    expect(posts.length).toBeGreaterThan(0);
    const last = posts[posts.length - 1];
    expect(last.body.Invoices[0].LineAmountTypes).toBe('Exclusive');
    expect(last.body.Invoices[0].LineItems[0].TaxType).toBe('OUTPUT');
  });

  it('changed-invoice polling honors If-Modified-Since', async () => {
    const created = await createInvoice({
      InvoiceNumber: 'TAX-POLL',
      LineAmountTypes: 'Exclusive',
      LineItems: [{ Description: 'Line', Quantity: 1, UnitAmount: 10, LineAmount: 10, TaxType: 'OUTPUT' }],
    });
    // If-Modified-Since is "accurate to the second"
    // (https://developer.xero.com/documentation/api/accounting/requests-and-responses), and an unchanged
    // poll answers 304 (https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering).
    const since = new Date(epoch(created.UpdatedDateUTC) + 1000).toISOString();

    const none = await fetch(api('/Invoices?page=1'), { headers: authed({ 'If-Modified-Since': since }) });
    expect(none.status).toBe(304);

    // Move past that second so the edit is unambiguously later than `since`.
    expect((await controlPost('/control/clock/advance', { duration: 2000 })).ok).toBe(true);
    await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: created.InvoiceID,
      xeroTenantId: tenantId,
      lineTaxTypes: ['OUTPUT2'],
    });

    const changed = await fetch(api('/Invoices?page=1'), { headers: authed({ 'If-Modified-Since': since }) });
    const changedInvoices = (await changed.json()).Invoices;
    expect(changedInvoices.map((invoice: any) => invoice.InvoiceID)).toContain(created.InvoiceID);
  });

  it('changed-invoice polling pages at the 100 record cap', async () => {
    const marker = new Date(Date.now() - 60_000).toISOString();
    for (let index = 0; index < 101; index += 1) {
      await controlPost('/control/xero/seed/invoice', {
        contactId,
        amountCents: 1000 + index,
        invoiceNumber: `PAGE-${index}`,
        xeroTenantId: tenantId,
      });
    }

    const page1 = await fetch(api('/Invoices?page=1'), { headers: authed({ 'If-Modified-Since': marker }) });
    const page1Invoices = (await page1.json()).Invoices;
    expect(page1Invoices).toHaveLength(100);

    const page2 = await fetch(api('/Invoices?page=2'), { headers: authed({ 'If-Modified-Since': marker }) });
    const page2Invoices = (await page2.json()).Invoices;
    expect(page2Invoices.length).toBeGreaterThan(0);

    const state = await (await fetch(`${control}/control/xero/state/invoices`)).json();
    const totalInTenant = state.result.filter((invoice: any) => invoice.xeroTenantId === tenantId).length;
    expect(totalInTenant).toBeGreaterThanOrEqual(101);
    expect(
      new Set([...page1Invoices, ...page2Invoices].map((invoice: any) => invoice.InvoiceID)).size,
    ).toBe(totalInTenant);
  });

  it('material edit changes net amounts and document number without affecting tax semantics', async () => {
    const invoice = await createInvoice({
      InvoiceNumber: 'TAX-MATERIAL',
      LineAmountTypes: 'Exclusive',
      LineItems: [{ Description: 'Line', Quantity: 1, UnitAmount: 100, LineAmount: 100, TaxType: 'OUTPUT' }],
    });
    const edited = await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: invoice.InvoiceID,
      xeroTenantId: tenantId,
      invoiceNumber: 'TAX-MATERIAL-V2',
      lineAmounts: [200],
    });
    expect(edited.ok).toBe(true);
    expect(edited.result.InvoiceNumber).toBe('TAX-MATERIAL-V2');
    expect(edited.result.SubTotal).toBe(200);
    expect(edited.result.TotalTax).toBe(16.5);
  });

  it('edit-invoice adds and removes lines with new stable LineItemIDs and recomputed totals', async () => {
    const invoice = await createInvoice({
      LineAmountTypes: 'Exclusive',
      LineItems: [
        { Description: 'Keep', Quantity: 1, UnitAmount: 100, LineAmount: 100, TaxType: 'OUTPUT' },
        { Description: 'Drop', Quantity: 1, UnitAmount: 50, LineAmount: 50, TaxType: 'OUTPUT' },
      ],
    });
    const originalKeepId = invoice.LineItems[0].LineItemID;
    const edited = await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: invoice.InvoiceID,
      xeroTenantId: tenantId,
      removeLineIndexes: [1],
      addLines: [{ amount: 25, description: 'Added' }],
    });
    expect(edited.ok).toBe(true);
    const lines = edited.result.LineItems;
    expect(lines).toHaveLength(2);
    expect(lines[0].LineItemID).toBe(originalKeepId);
    expect(lines[1].LineItemID).toBeTruthy();
    expect(lines[1].LineItemID).not.toBe(invoice.LineItems[1].LineItemID);
    expect(edited.result.SubTotal).toBe(125);
  });
});
