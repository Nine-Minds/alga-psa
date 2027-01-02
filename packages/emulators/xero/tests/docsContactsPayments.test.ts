import { describe, expect, it } from 'vitest';
import { DOCS, message, setupXero } from './harness';

const xero = setupXero();
const contacts = async (query = '') => (await xero.api('GET', `/Contacts${query}`)).body.Contacts;
const save = (contact: Record<string, unknown>, method = 'POST', path = '/Contacts') =>
  xero.api(method, path, { Contacts: [contact] });
const where = (clause: string) => contacts(`?where=${encodeURIComponent(clause)}`);

describe(`contacts (${DOCS}api/accounting/contacts)`, () => {
  it('keeps the elements an update omits', async () => {
    const created = (await save({ Name: 'Acme', EmailAddress: 'a@example.test', AccountNumber: 'A-1' })).body.Contacts[0];
    const updated = (await save({ ContactID: created.ContactID, FirstName: 'Ann' })).body.Contacts[0];
    expect(updated).toMatchObject({ Name: 'Acme', EmailAddress: 'a@example.test', AccountNumber: 'A-1', FirstName: 'Ann' });
    const byPath = await xero.api('POST', `/Contacts/${created.ContactID}`, { LastName: 'Lee' });
    expect(byPath.body.Contacts[0]).toMatchObject({ Name: 'Acme', FirstName: 'Ann', LastName: 'Lee' });
  });

  it('PUT refuses a Name or ContactNumber that exists and saves none of the batch', async () => {
    await save({ Name: 'Taken', ContactNumber: 'N-1' }, 'PUT');
    for (const duplicate of [{ Name: 'Taken' }, { Name: 'Other', ContactNumber: 'N-1' }]) {
      const reply = await xero.api('PUT', '/Contacts', { Contacts: [{ Name: 'Fresh' }, duplicate] });
      expect(reply.status).toBe(400);
      expect(message(reply)).toContain('already exists');
    }
    expect((await contacts()).map((contact: any) => contact.Name).sort()).toEqual(['Docs Customer', 'Taken']);
  });

  it.each(['', '?summarizeErrors=false'])('saves no contact when a batch%s fails outright', async (query) => {
    const reply = await xero.api('POST', `/Contacts${query}`, { Contacts: [{ Name: 'Half' }, null] });
    expect(reply.status).toBe(500);
    expect((await contacts()).map((contact: any) => contact.Name)).toEqual(['Docs Customer']);
  });

  it('refuses a name over 255 characters', async () => {
    expect((await save({ Name: 'n'.repeat(255) })).status).toBe(200);
    expect((await save({ Name: 'n'.repeat(256) })).status).toBe(400);
  });

  it('filters Name, EmailAddress and AccountNumber ignoring case and accents', async () => {
    await save({ Name: 'Café Zoë', EmailAddress: 'Zoe@Example.test', AccountNumber: 'AB-9' });
    for (const clause of ['Name=="cafe zoe"', 'EmailAddress=="zoe@example.TEST"', 'AccountNumber=="ab-9"']) {
      expect(await where(clause), clause).toHaveLength(1);
    }
  });

  it('lists archived contacts only with includeArchived', async () => {
    await save({ Name: 'Gone', ContactStatus: 'ARCHIVED' });
    expect((await contacts()).map((contact: any) => contact.Name)).toEqual(['Docs Customer']);
    expect(await contacts('?includeArchived=true')).toHaveLength(2);
  });
});

// Payments, credit notes and allocations come from PR #5303; these pin their documented shape.
describe(`payments and credit notes (${DOCS}api/accounting/payments, ${DOCS}api/accounting/creditnotes)`, () => {
  const payment = (invoiceId: string, Amount: number) => xero.api('PUT', '/Payments', {
    Payments: [{ Invoice: { InvoiceID: invoiceId }, Account: { Code: '090' }, Amount, Date: '2026-05-01' }],
  });

  it('records a payment in the invoice currency, which it reports on the invoice', async () => {
    const invoice = await xero.invoice({ Status: 'AUTHORISED', CurrencyCode: 'USD' });
    const reply = await payment(invoice.InvoiceID, 25);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const [saved] = reply.body.Payments;
    expect(saved).not.toHaveProperty('CurrencyCode');
    expect(saved).toMatchObject({ Amount: 25, Status: 'AUTHORISED', Invoice: { CurrencyCode: 'USD' } });
    expect(saved.Date).toMatch(/^\/Date\(/);
    const read = (await xero.api('GET', `/Invoices/${invoice.InvoiceID}`)).body.Invoices[0];
    expect(read).toMatchObject({ AmountPaid: 25, AmountDue: 75, Payments: [{ PaymentID: saved.PaymentID }] });
  });

  it('pays only an AUTHORISED invoice', async () => {
    const draft = await xero.invoice();
    expect((await payment(draft.InvoiceID, 25)).status).toBe(400);
  });

  it('creates, numbers and allocates a credit note, and shows the amount credited', async () => {
    const invoice = await xero.invoice({ Status: 'AUTHORISED' });
    const note = await xero.api('PUT', '/CreditNotes', { CreditNotes: [{
      Type: 'ACCRECCREDIT', CreditNoteNumber: 'CN-1', Status: 'AUTHORISED', Contact: { ContactID: xero.contactId },
      LineItems: [{ Description: 'Credit', Quantity: 1, UnitAmount: 30, AccountCode: '200' }],
    }] });
    expect(note.status, JSON.stringify(note.body)).toBe(200);
    // Allocations are documented by CreditNoteID; a single note is also readable by its number.
    const noteId = note.body.CreditNotes[0].CreditNoteID;
    const allocated = await xero.api('PUT', `/CreditNotes/${noteId}/Allocations`, {
      Allocations: [{ Invoice: { InvoiceID: invoice.InvoiceID }, Amount: 10, Date: '2026-05-01' }],
    });
    expect(allocated.status, JSON.stringify(allocated.body)).toBe(200);
    const read = (await xero.api('GET', '/CreditNotes/CN-1')).body.CreditNotes[0];
    expect(read).toMatchObject({ RemainingCredit: 20, Total: 30 });
    const credited = (await xero.api('GET', `/Invoices/${invoice.InvoiceID}`)).body.Invoices[0];
    expect(credited).toMatchObject({ AmountCredited: 10, AmountDue: 90 });
  });
});
