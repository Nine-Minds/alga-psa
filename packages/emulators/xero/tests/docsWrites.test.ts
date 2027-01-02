import { describe, expect, it } from 'vitest';
import { DOCS, message, setupXero } from './harness';

const xero = setupXero();
const line = (extra: Record<string, unknown> = {}) => ({ Description: 'Line', Quantity: 1, UnitAmount: 100, ...extra });
const body = (extra: Record<string, unknown> = {}) => ({
  Type: 'ACCREC', Contact: { ContactID: xero.contactId }, LineItems: [line()], ...extra,
});
const post = (invoice: Record<string, unknown>, query = '') => xero.api('POST', `/Invoices${query}`, { Invoices: [invoice] });
const single = async (id: string) => (await xero.api('GET', `/Invoices/${id}?unitdp=4`)).body.Invoices[0];
const pay = (invoiceId: string, Amount: number) => xero.api('PUT', '/Payments', {
  Payments: [{ Invoice: { InvoiceID: invoiceId }, Account: { Code: '090' }, Amount, Date: '2026-05-01' }],
});

// Not documented, so unchanged and unverified: whether automatic numbering skips a number already in use.
describe('automatic numbering (unverified)', () => {
  it('takes the next number in the sequence even if an invoice was given it by hand', async () => {
    await xero.invoice({ InvoiceNumber: 'INV-0001' });
    expect((await xero.invoice()).InvoiceNumber).toBe('INV-0001');
  });
});

describe(`statuses (${DOCS}api/accounting/invoices#invoice-status-codes)`, () => {
  it('creates only DRAFT (the default), SUBMITTED or AUTHORISED', async () => {
    expect((await xero.invoice()).Status).toBe('DRAFT');
    for (const Status of ['SUBMITTED', 'AUTHORISED']) expect((await xero.invoice({ Status })).Status).toBe(Status);
    for (const Status of ['PAID', 'VOIDED', 'DELETED']) expect((await post(body({ Status }))).status, Status).toBe(400);
    expect(await xero.state('invoices')).toHaveLength(3);
  });

  const table: Record<string, string[]> = {
    DRAFT: ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'DELETED'],
    SUBMITTED: ['SUBMITTED', 'AUTHORISED', 'DRAFT', 'DELETED'],
    AUTHORISED: ['AUTHORISED', 'VOIDED'],
    VOIDED: [],
    DELETED: [],
  };
  it.each(Object.entries(table))('allows exactly the documented changes from %s', async (from, allowed) => {
    for (const to of ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID', 'VOIDED', 'DELETED']) {
      // Seeders may place an invoice in any status.
      const seeded = await xero.control('xero/seed/invoice', {
        contactId: xero.contactId, amountCents: 100, status: from, xeroTenantId: xero.tenantId,
      });
      const reply = await post({ InvoiceID: seeded.InvoiceID, Status: to });
      expect(reply.status, `${from} to ${to}`).toBe(allowed.includes(to) ? 200 : 400);
    }
  });

  it('limits a part-paid or paid invoice to its descriptive fields', async () => {
    const created = await xero.invoice({ Status: 'AUTHORISED' });
    const [stored] = created.LineItems;
    for (const amount of [40, 60]) {
      expect((await pay(created.InvoiceID, amount)).status).toBe(200);
      const allowed = await post({
        InvoiceID: created.InvoiceID, Reference: 'paid ref', DueDate: '2026-06-01', InvoiceNumber: `R-${amount}`,
        Url: 'https://example.test', LineItems: [{ LineItemID: stored.LineItemID, Description: `after ${amount}` }],
      });
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(allowed.body.Invoices[0]).toMatchObject({ Total: 100, LineItems: [{ Description: `after ${amount}`, LineAmount: 100 }] });
      for (const refused of [
        { Status: 'VOIDED' }, { Date: '2020-01-01' }, { LineItems: [line({ LineItemID: stored.LineItemID, UnitAmount: 5 })] },
        { LineItems: [line()] },
      ]) expect((await post({ InvoiceID: created.InvoiceID, ...refused })).status, JSON.stringify(refused)).toBe(400);
    }
    expect((await single(created.InvoiceID)).Status).toBe('PAID');
  });
});

describe(`updates (${DOCS}api/accounting/invoices#creating-updating-and-deleting-line-items-when-updating-invoices)`, () => {
  const two = () => xero.invoice({ LineAmountTypes: 'Inclusive', Reference: 'keep', LineItems: [line(), line({ Description: 'Second' })] });

  it('keeps omitted fields, including the lines and LineAmountTypes, when no lines are sent', async () => {
    const created = await two();
    const updated = (await post({ InvoiceID: created.InvoiceID, DueDate: '2026-07-01' })).body.Invoices[0];
    expect(updated).toMatchObject({ Reference: 'keep', LineAmountTypes: 'Inclusive', Total: 200, InvoiceNumber: created.InvoiceNumber });
    expect(updated.LineItems.map((item: any) => item.LineItemID)).toEqual(created.LineItems.map((item: any) => item.LineItemID));
  });

  it('updates a line by LineItemID, creates one without it and deletes the ones left out', async () => {
    const created = await two();
    const [first, second] = created.LineItems;
    const updated = (await post({
      InvoiceID: created.InvoiceID, LineItems: [line({ LineItemID: first.LineItemID, UnitAmount: 7 }), line({ Description: 'New' })],
    })).body.Invoices[0];
    const ids = updated.LineItems.map((item: any) => item.LineItemID);
    expect(ids[0]).toBe(first.LineItemID);
    expect(ids[1]).not.toBe(second.LineItemID);
    expect(updated.Total).toBe(107);
  });

  it('deletes and recreates every line when none carries an ID', async () => {
    const created = await two();
    const updated = (await post({ InvoiceID: created.InvoiceID, LineItems: [line()] })).body.Invoices[0];
    expect(updated.LineItems).toHaveLength(1);
    expect(created.LineItems.map((item: any) => item.LineItemID)).not.toContain(updated.LineItems[0].LineItemID);
  });
});

describe(`PUT, POST and request forms (${DOCS}api/accounting/invoices)`, () => {
  it('PUT creates only', async () => {
    const put = (invoice: Record<string, unknown>) => xero.api('PUT', '/Invoices', { Invoices: [invoice] });
    const created = (await put(body({ InvoiceNumber: 'PUT-1' }))).body.Invoices[0];
    expect((await put(body({ InvoiceNumber: 'PUT-1' }))).status).toBe(400);
    expect((await put({ ...body(), InvoiceID: created.InvoiceID })).status).toBe(400);
    expect(await xero.state('invoices')).toHaveLength(1);
  });

  it('takes a bare object and an update addressed by ID or number', async () => {
    const created = (await xero.api('POST', '/Invoices', body({ InvoiceNumber: 'BARE-1' }))).body.Invoices[0];
    for (const identifier of [created.InvoiceID, 'BARE-1']) {
      const updated = await xero.api('POST', `/Invoices/${identifier}`, { Reference: identifier });
      expect(updated.body.Invoices[0]).toMatchObject({ InvoiceID: created.InvoiceID, Reference: identifier });
    }
    expect((await xero.api('POST', '/Invoices/none', {})).status).toBe(400);
  });

  it('refuses a batch that mixes invoice types', async () => {
    const reply = await xero.api('POST', '/Invoices', { Invoices: [body(), body({ Type: 'ACCPAY' })] });
    expect(reply.status).toBe(400);
  });
});

describe(`validation (${DOCS}api/accounting/invoices#post-invoices)`, () => {
  it.each([
    ['Type', { Type: undefined }],
    ['Contact', { Contact: undefined }],
    ['line item', { LineItems: [] }],
    ['InvoiceNumber', { InvoiceNumber: 'x'.repeat(256) }],
    ['Reference', { Reference: 'x'.repeat(256) }],
    ['Description', { LineItems: [line({ Description: 'x'.repeat(4001) })] }],
    ['at least 1', { LineItems: [line({ Description: '' })] }],
  ])('refuses a create with a bad %s, changing nothing and using no number', async (expected, extra) => {
    const reply = await post(body(extra));
    expect(reply.status).toBe(400);
    expect(message(reply)).toContain(expected);
    expect((await xero.invoice()).InvoiceNumber).toBe('INV-0001');
    expect(await xero.state('invoices')).toHaveLength(1);
  });

  it('accepts the documented maximum lengths', async () => {
    await xero.invoice({ InvoiceNumber: 'n'.repeat(255), Reference: 'r'.repeat(255), LineItems: [line({ Description: 'd'.repeat(4000) })] });
  });

  // api/accounting/requests-and-responses#creating-many-resources
  it('refuses a whole batch by default, and reports each invoice with summarizeErrors=false', async () => {
    const batch = { Invoices: [body(), body({ Contact: undefined, InvoiceNumber: 'BAD' }), body()] };
    const refused = await xero.api('POST', '/Invoices', batch);
    expect(refused.status).toBe(400);
    expect(refused.body.Elements).toEqual([{ InvoiceNumber: 'BAD', ValidationErrors: [{ Message: 'Contact is required' }] }]);
    expect(await xero.state('invoices')).toEqual([]);

    const summarized = await xero.api('POST', '/Invoices?summarizeErrors=false', batch);
    expect(summarized.status).toBe(200);
    expect(summarized.body.Invoices.map((invoice: any) => invoice.StatusAttributeString)).toEqual(['OK', 'ERROR', 'OK']);
    expect(summarized.body.Invoices[1].ValidationErrors).toEqual([{ Message: 'Contact is required' }]);
    expect(summarized.body.Invoices.map((invoice: any) => invoice.InvoiceNumber)).toEqual(['INV-0001', 'BAD', 'INV-0002']);
  });

  // Not documented: how an unknown InvoiceID in a batch is reported. It refuses the request in both modes.
  it.each(['', '?summarizeErrors=false'])('saves nothing and uses no number when a batch%s fails outright', async (query) => {
    const unknown = body({ InvoiceID: '11111111-1111-4111-8111-111111111111' });
    const reply = await xero.api('POST', `/Invoices${query}`, { Invoices: [body(), unknown] });
    expect(reply.status).toBe(404);
    // An unexpected error part of the way through rolls back too.
    const broken = await xero.api('POST', `/Invoices${query}`, { Invoices: [body(), body({ LineItems: [null] })] });
    expect(broken.status).toBe(500);
    expect(await xero.state('invoices')).toEqual([]);
    expect((await xero.invoice()).InvoiceNumber).toBe('INV-0001');
  });

  // guides/oauth2/limits#request-size-limit: 10MB
  it('accepts a request larger than 100kB', async () => {
    await xero.invoice({ LineItems: Array.from({ length: 60 }, () => line({ Description: 'd'.repeat(4000) })) });
  });
});

describe(`amounts (${DOCS}guides/how-to-guides/rounding-in-xero)`, () => {
  it('rounds UnitAmount to two decimals unless unitdp=4', async () => {
    const two = await xero.invoice({ LineItems: [line({ Quantity: 3, UnitAmount: 1.2345 })] });
    expect(two.LineItems[0]).toMatchObject({ UnitAmount: 1.23, LineAmount: 3.69 });
    const four = (await post(body({ LineItems: [line({ Quantity: 3, UnitAmount: 1.2345 })] }), '?unitdp=4')).body.Invoices[0];
    expect(four.LineItems[0]).toMatchObject({ UnitAmount: 1.2345, LineAmount: 3.7 });
    // The same applies to reading it back.
    expect((await xero.api('GET', `/Invoices/${four.InvoiceID}`)).body.Invoices[0].LineItems[0].UnitAmount).toBe(1.23);
    expect((await single(four.InvoiceID)).LineItems[0].UnitAmount).toBe(1.2345);
  });

  // api/accounting/invoices: LineAmount = Quantity * UnitAmount * ((100 – DiscountRate)/100)
  it('includes a discount in the line total, on ACCREC only', async () => {
    const created = await xero.invoice({ LineItems: [line({ Quantity: 1.5, UnitAmount: 10.95, DiscountRate: 10 })] });
    expect(created).toMatchObject({ Total: 14.78, LineItems: [{ LineAmount: 14.78 }] });
    expect((await post(body({ LineItems: [line({ DiscountRate: 10, LineAmount: 100 })] }))).status).toBe(400);
    expect((await post(body({ Type: 'ACCPAY', LineItems: [line({ DiscountRate: 10 })] }))).status).toBe(400);
  });
});

describe(`tax (${DOCS}guides/how-to-guides/tax-in-xero)`, () => {
  const taxed = (items: Array<Record<string, unknown>>, LineAmountTypes = 'Exclusive') =>
    xero.invoice({ LineAmountTypes, LineItems: items.map(item => line(item)) });

  it('uses the default rate of the account when TaxType is omitted', async () => {
    expect((await taxed([{ AccountCode: '200' }])).LineItems[0]).toMatchObject({ TaxType: 'NONE', TaxAmount: 0 });
    await xero.control('xero/actions/set-account-tax-type', { code: '200', taxType: 'OUTPUT' });
    expect((await taxed([{ AccountCode: '200' }])).LineItems[0]).toMatchObject({ TaxType: 'OUTPUT', TaxAmount: 8.25 });
    expect((await taxed([{}])).LineItems[0].TaxType).toBe('NONE');
    const accounts = (await xero.api('GET', '/Accounts')).body.Accounts;
    expect(accounts.find((account: any) => account.Code === '200').TaxType).toBe('OUTPUT');
  });

  // The page's own example: 1.5 x 10.95 less 10% at 10% inclusive is 13.44 net and 1.34 tax.
  it('works inclusive tax from the rounded net', async () => {
    await xero.control('xero/actions/set-tax-rate', { taxType: 'OUTPUT', effectiveRate: 10 });
    const invoice = await taxed([{ Quantity: 1.5, UnitAmount: 10.95, DiscountRate: 10, TaxType: 'OUTPUT' }], 'Inclusive');
    expect(invoice).toMatchObject({ SubTotal: 13.44, TotalTax: 1.34, Total: 14.78 });
  });

  it('rounds each line separately and across several rates', async () => {
    await xero.control('xero/actions/set-tax-rate', { taxType: 'OUTPUT', effectiveRate: 10 });
    expect((await taxed([{ UnitAmount: 45.45, TaxType: 'OUTPUT' }, { UnitAmount: 45.45, TaxType: 'OUTPUT' }])).TotalTax).toBe(9.1);
    const mixed = await taxed([{ TaxType: 'OUTPUT' }, { TaxType: 'OUTPUT2' }, { TaxType: 'EXEMPTOUTPUT' }]);
    expect(mixed).toMatchObject({ SubTotal: 300, TotalTax: 15, Total: 315 });
  });

  it('keeps an explicit TaxAmount and defaults to Exclusive', async () => {
    const invoice = await xero.invoice({ LineItems: [line({ TaxType: 'OUTPUT', TaxAmount: 1.23 })] });
    expect(invoice).toMatchObject({ LineAmountTypes: 'Exclusive', TotalTax: 1.23, Total: 101.23 });
  });
});

describe(`invoice fields (${DOCS}api/accounting/invoices)`, () => {
  it('returns amounts due, paid and credited, the base currency, and GUID identifiers', async () => {
    const created = await xero.invoice();
    expect(created).toMatchObject({ AmountDue: 100, AmountPaid: 0, AmountCredited: 0, CurrencyCode: 'USD' });
    expect(created.LineItems[0]).not.toHaveProperty('NetAmount');
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const id of [created.InvoiceID, created.LineItems[0].LineItemID, xero.contactId, xero.tenantId]) expect(id).toMatch(guid);
    expect(created.Date).toMatch(/^\/Date\(/);
  });

  it('shows nothing due on an invoice seeded as PAID', async () => {
    const seeded = await xero.control('xero/seed/invoice', {
      contactId: xero.contactId, amountCents: 500, status: 'PAID', xeroTenantId: xero.tenantId,
    });
    expect(await single(seeded.InvoiceID)).toMatchObject({ Status: 'PAID', AmountDue: 0, AmountPaid: 5 });
  });
});
