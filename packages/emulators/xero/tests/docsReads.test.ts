import { describe, expect, it } from 'vitest';
import { sortRecords } from '../src/present';
import { DOCS, epoch, httpDate, setupXero } from './harness';

const xero = setupXero();
const get = (path: string, headers?: Record<string, string>) => xero.api('GET', path, undefined, headers);
const numbers = (reply: { body: any }) => reply.body.Invoices.map((invoice: any) => invoice.InvoiceNumber);
const seed = (count: number, extra: Record<string, unknown> = {}) => Promise.all(Array.from({ length: count }, (_, index) =>
  xero.control('xero/seed/invoice', {
    contactId: xero.contactId, amountCents: 100 + index, xeroTenantId: xero.tenantId, ...extra,
  })));

describe(`invoice lists (${DOCS}api/accounting/invoices#get-invoices)`, () => {
  it('returns a contact summary and no line items when unpaged, and lines with page, Statuses or a single read', async () => {
    const created = await xero.invoice({ InvoiceNumber: 'LIST-1' });
    const [plain] = (await get('/Invoices')).body.Invoices;
    expect(plain.Contact).toEqual({ ContactID: xero.contactId, Name: 'Docs Customer' });
    expect(plain).not.toHaveProperty('LineItems');
    const [filtered] = (await get('/Invoices?where=InvoiceNumber=="LIST-1"')).body.Invoices;
    expect(filtered).not.toHaveProperty('LineItems');
    for (const path of ['/Invoices?page=1', '/Invoices?Statuses=DRAFT', `/Invoices/${created.InvoiceID}`, '/Invoices/LIST-1']) {
      expect((await get(path)).body.Invoices[0].LineItems, path).toHaveLength(1);
    }
    const summary = (await get('/Invoices?summaryOnly=true')).body;
    expect(summary.pagination.page).toBe(1);
    expect(summary.Invoices[0]).not.toHaveProperty('LineItems');
  });

  it('filters by IDs, InvoiceNumbers, ContactIDs, Statuses and SearchTerm, combined with where and page', async () => {
    const first = await xero.invoice({ InvoiceNumber: 'F-1', Reference: 'Order ABC' });
    await xero.invoice({ InvoiceNumber: 'F-2', Status: 'AUTHORISED' });
    expect(numbers(await get(`/Invoices?IDs=${first.InvoiceID}`))).toEqual(['F-1']);
    expect(numbers(await get('/Invoices?InvoiceNumbers=F-2,F-9'))).toEqual(['F-2']);
    expect(numbers(await get(`/Invoices?ContactIDs=${xero.contactId}&Statuses=AUTHORISED`))).toEqual(['F-2']);
    expect(numbers(await get('/Invoices?SearchTerm=order%20abc'))).toEqual(['F-1']);
    expect(numbers(await get('/Invoices?page=1&where=Status=="DRAFT"'))).toEqual(['F-1']);
    const future = { 'If-Modified-Since': httpDate(Date.now() + 60_000) };
    expect((await get('/Invoices?page=1&where=Status=="DRAFT"', future)).status).toBe(304);
  });
});

describe(`paging and ordering (${DOCS}api/accounting/requests-and-responses#retrieving-paged-resources)`, () => {
  it('returns a pagination object, 100 by default, and moves an out-of-range pageSize to the nearest', async () => {
    await seed(101);
    const first = (await get('/Invoices?page=1')).body;
    expect(first.pagination).toEqual({ page: 1, pageSize: 100, pageCount: 2, itemCount: 101 });
    expect(first.Invoices).toHaveLength(100);
    expect((await get('/Invoices?page=2')).body.Invoices).toHaveLength(1);
    expect((await get('/Invoices?page=3')).body.Invoices).toEqual([]);
    expect((await get('/Invoices?page=1&pageSize=5000')).body.pagination.pageSize).toBe(1000);
    expect((await get('/Invoices?page=1&pageSize=0')).body.pagination.pageSize).toBe(1);
  });

  it('reports one page for exactly one full page', async () => {
    await seed(100);
    expect((await get('/Invoices?page=1')).body.pagination).toMatchObject({ pageCount: 1, itemCount: 100 });
  });

  it('orders by UpdatedDateUTC then ID by default, and by the order parameter', async () => {
    await xero.invoice({ InvoiceNumber: 'B' });
    await xero.invoice({ InvoiceNumber: 'A' });
    expect(numbers(await get('/Invoices'))).toEqual(['B', 'A']);
    expect(numbers(await get('/Invoices?order=InvoiceNumber'))).toEqual(['A', 'B']);
    expect(numbers(await get('/Invoices?order=UpdatedDateUTC%20DESC'))).toEqual(['A', 'B']);
  });

  it('orders records with equal timestamps by ID', () => {
    const at = '2026-05-01T00:00:00.000Z';
    const records = ['c', 'a', 'b'].map(InvoiceID => ({ InvoiceID, UpdatedDateUTC: at }));
    expect(sortRecords(records, undefined, 'InvoiceID').map(record => record.InvoiceID)).toEqual(['a', 'b', 'c']);
  });
});

describe(`If-Modified-Since (${DOCS}best-practices/api-call-efficiencies/filtering)`, () => {
  it('answers 304 when nothing changed, on every feed that supports it', async () => {
    await xero.invoice();
    const since = { 'If-Modified-Since': httpDate(Date.now() + 60_000) };
    for (const path of ['/Invoices?page=1', '/Contacts', '/CreditNotes', '/Payments']) {
      const reply = await get(path, since);
      expect(reply.status, path).toBe(304);
      expect(reply.body).toBeNull();
    }
  });

  it('can be switched to an empty 200', async () => {
    await xero.control('xero/actions/set-not-modified-response', { status: 200 });
    const reply = await get('/Payments', { 'If-Modified-Since': httpDate(Date.now()) });
    expect(reply).toMatchObject({ status: 200, body: { Payments: [] } });
  });

  // "accurate to the second": api/accounting/requests-and-responses#retrieving-modified-resources
  it('compares to the second, returns a change made within that second, and reads the timestamp as UTC', async () => {
    const created = await xero.invoice();
    const updated = epoch(created.UpdatedDateUTC);
    const second = Math.floor(updated / 1000) * 1000;
    for (const header of [httpDate(second), new Date(second + 999).toISOString(), new Date(second).toUTCString()]) {
      expect((await get('/Invoices', { 'If-Modified-Since': header })).body.Invoices, header).toHaveLength(1);
    }
    expect((await get('/Invoices', { 'If-Modified-Since': httpDate(second + 1000) })).status).toBe(304);
  });
});

describe(`dates (${DOCS}api/accounting/requests-and-responses#json-responses-and-date-formats)`, () => {
  it('writes .NET JSON dates with their readable companions', async () => {
    const created = await xero.invoice({ Date: '2026-03-04', DueDate: '2026-04-03' });
    expect(created).toMatchObject({
      Date: `/Date(${Date.UTC(2026, 2, 4)}+0000)/`, DateString: '2026-03-04T00:00:00',
      DueDate: `/Date(${Date.UTC(2026, 3, 3)}+0000)/`, DueDateString: '2026-04-03T00:00:00',
      UpdatedDateUTC: expect.stringMatching(/^\/Date\(\d+\+0000\)\/$/),
      UpdatedDateUTCString: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    });
    expect((await get('/Contacts')).body.Contacts[0].UpdatedDateUTC).toMatch(/^\/Date\(\d+\+0000\)\/$/);
  });
});

describe(`where (${DOCS}best-practices/api-call-efficiencies/filtering)`, () => {
  const found = async (where: string) => numbers(await get(`/Invoices?where=${encodeURIComponent(where)}`));

  it('supports the documented operators, functions and literals', async () => {
    const small = await xero.invoice({ InvoiceNumber: 'W-1', Date: '2026-01-10', Reference: 'alpha-1' });
    await xero.invoice({
      InvoiceNumber: 'W-2', Date: '2026-02-10', Reference: 'beta-2', Status: 'AUTHORISED',
      LineItems: [{ Description: 'Big', UnitAmount: 9000 }],
    });
    expect(await found('Status="AUTHORISED"')).toEqual(['W-2']);
    expect(await found('AmountDue > 5000 and Date > DateTime(2026, 01, 31)')).toEqual(['W-2']);
    expect(await found('Date >= DateTime(2026, 01, 10) && Date < DateTime(2026, 01, 11)')).toEqual(['W-1']);
    expect(await found('AmountDue<=100 || Reference.EndsWith("-2")')).toEqual(['W-1', 'W-2']);
    expect(await found('Reference.Contains("lph") AND Status!="PAID"')).toEqual(['W-1']);
    expect(await found(`InvoiceId=guid("${small.InvoiceID.toUpperCase()}")`)).toEqual(['W-1']);
    expect(await found(`Contact.ContactID=GUID("${xero.contactId}") AND Type=="ACCREC"`)).toEqual(['W-1', 'W-2']);
    expect(await found('AmountPaid=0 AND Contact.Name="Docs Customer"')).toEqual(['W-1', 'W-2']);
  });

  it('refuses a clause it does not model, and filters accounts', async () => {
    expect((await get('/Invoices?where=Total%2B1')).status).toBe(400);
    const banks = (await get('/Accounts?where=Type=="BANK"')).body.Accounts;
    expect(banks.map((account: any) => account.Code)).toEqual(['090']);
  });
});
