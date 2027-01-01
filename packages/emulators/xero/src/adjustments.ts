/**
 * Credit notes, payments and allocations, modelled on Xero's Accounting API
 * documentation and OpenAPI file. See the README for what has not been checked
 * against a real Xero organisation. Money is compared in hundredths.
 */
import { XeroWireError } from './core';

export type XeroRecord = Record<string, any>;

/** Xero documents that it keeps an Idempotency-Key for six minutes. */
export const IDEMPOTENCY_TTL_MS = 6 * 60 * 1000;

export interface XeroAccountingStore {
  invoices: Map<string, XeroRecord>;
  creditNotes: Map<string, XeroRecord>;
  payments: Map<string, XeroRecord>;
}

export interface XeroAccountingHost {
  newId(prefix: string): string;
  nextUpdatedAt(): string;
  accounts(): XeroRecord[];
  /** Whether a removed allocation stays on its note, marked IsDeleted. */
  keepsDeletedAllocations(): boolean;
  calculateNote(payload: XeroRecord): { LineAmountTypes: string; LineItems: XeroRecord[]; SubTotal: number; TotalTax: number; Total: number };
}

export function validationError(message: string): XeroWireError {
  return new XeroWireError(400, {
    Type: 'ValidationException',
    Title: 'A validation exception occurred',
    Status: 400,
    Detail: message,
    Elements: [{ ValidationErrors: [{ Message: message }] }],
  });
}

function notFound(what: string): XeroWireError {
  return new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `${what} not found` });
}

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
const money = (value: number) => value / 100;
/** A removed allocation can stay listed with IsDeleted; it uses no credit. */
const liveAllocations = (note: XeroRecord) => (note.Allocations as XeroRecord[]).filter(item => !item.IsDeleted);

function invoiceBalance(store: XeroAccountingStore, invoice: XeroRecord) {
  const paid = [...store.payments.values()]
    .filter(payment => payment.Status === 'AUTHORISED' && payment.Invoice?.InvoiceID === invoice.InvoiceID)
    .reduce((sum, payment) => sum + cents(payment.Amount), 0);
  const credited = [...store.creditNotes.values()].flatMap(liveAllocations)
    .filter(allocation => allocation.Invoice.InvoiceID === invoice.InvoiceID)
    .reduce((sum, allocation) => sum + cents(allocation.Amount), 0);
  const voided = invoice.Status === 'VOIDED' || invoice.Status === 'DELETED';
  return { paid, credited, due: voided ? 0 : cents(invoice.Total) - paid - credited };
}

export function presentInvoice(store: XeroAccountingStore, invoice: XeroRecord): XeroRecord {
  const { paid, credited, due } = invoiceBalance(store, invoice);
  return {
    CurrencyCode: 'USD',
    ...invoice,
    AmountPaid: money(paid),
    AmountCredited: money(credited),
    AmountDue: money(due),
    Status: invoice.Status === 'AUTHORISED' && due === 0 && paid + credited > 0 ? 'PAID' : invoice.Status,
  };
}

function refunds(store: XeroAccountingStore, creditNoteId: string) {
  return [...store.payments.values()].filter(payment => payment.Invoice?.InvoiceID === creditNoteId);
}

export function presentCreditNote(store: XeroAccountingStore, note: XeroRecord): XeroRecord {
  const payments = refunds(store, note.CreditNoteID).filter(payment => payment.Status === 'AUTHORISED');
  const used = [...payments, ...liveAllocations(note)].reduce((sum, item) => sum + cents(item.Amount), 0);
  const remaining = note.Status === 'VOIDED' ? 0 : cents(note.Total) - used;
  return {
    ...note,
    Status: note.Status === 'AUTHORISED' && remaining === 0 ? 'PAID' : note.Status,
    RemainingCredit: money(remaining),
    Payments: payments.map(({ PaymentID, Amount, Date, Reference }) => ({ PaymentID, Amount, Date, Reference })),
  };
}

export function createCreditNote(store: XeroAccountingStore, host: XeroAccountingHost, payload: XeroRecord): XeroRecord {
  if (payload.Type !== 'ACCRECCREDIT') throw validationError('Only receivable credit notes are modelled');
  if (!payload.Contact?.ContactID) throw validationError('Contact is required');
  const number = String(payload.CreditNoteNumber ?? `CN-${store.creditNotes.size + 1}`);
  // PUT creates. A receivable number stays taken even after a void.
  if ([...store.creditNotes.values()].some(note => note.CreditNoteNumber === number)) {
    throw validationError('Credit Note Number must be unique');
  }
  const creditNoteId = host.newId('note');
  const note = {
    ...payload,
    ...host.calculateNote(payload),
    CreditNoteID: creditNoteId,
    CreditNoteNumber: number,
    CurrencyCode: payload.CurrencyCode ?? 'USD',
    Status: payload.Status ?? 'DRAFT',
    Allocations: [] as XeroRecord[],
    UpdatedDateUTC: host.nextUpdatedAt(),
  };
  store.creditNotes.set(creditNoteId, note);
  return presentCreditNote(store, note);
}

export function createPayment(store: XeroAccountingStore, host: XeroAccountingHost, payload: XeroRecord): XeroRecord {
  const account = host.accounts().find(item => item.AccountID === payload.Account?.AccountID ||
    (payload.Account?.Code && item.Code === payload.Account.Code));
  if (!account || account.Status !== 'ACTIVE' || (account.Type !== 'BANK' && account.EnablePaymentsToAccount !== true)) {
    throw validationError('Account type is invalid for making a payment');
  }
  const amount = cents(payload.Amount);
  if (amount <= 0) throw validationError('Payment amount must be positive');
  const noteId = payload.CreditNote?.CreditNoteID;
  const target = noteId ? store.creditNotes.get(noteId) : store.invoices.get(payload.Invoice?.InvoiceID);
  if (!target) throw notFound(noteId ? 'Credit note' : 'Invoice');
  if (!['AUTHORISED'].includes(target.Status)) throw validationError('Payments can only be made against authorised documents');
  const outstanding = noteId
    ? cents(presentCreditNote(store, target).RemainingCredit) : invoiceBalance(store, target).due;
  if (amount > outstanding) throw validationError('Payment amount exceeds the amount outstanding on this document');
  const updatedAt = host.nextUpdatedAt();
  const payment = {
    PaymentID: host.newId('payment'),
    Amount: money(amount),
    Date: payload.Date,
    Reference: payload.Reference,
    Status: 'AUTHORISED',
    PaymentType: noteId ? 'ARCREDITPAYMENT' : 'ACCRECPAYMENT',
    Account: { AccountID: account.AccountID, Code: account.Code },
    Invoice: noteId
      ? { InvoiceID: noteId, Type: 'ACCRECCREDIT', InvoiceNumber: target.CreditNoteNumber }
      : { InvoiceID: target.InvoiceID, Type: 'ACCREC', InvoiceNumber: target.InvoiceNumber },
    CurrencyCode: target.CurrencyCode ?? 'USD',
    UpdatedDateUTC: updatedAt,
  };
  store.payments.set(payment.PaymentID, payment);
  target.UpdatedDateUTC = updatedAt;
  return payment;
}

/** As if a Xero user removed a payment: it stays readable with status DELETED. */
export function deletePayment(store: XeroAccountingStore, host: XeroAccountingHost, paymentId: string): XeroRecord {
  const payment = store.payments.get(paymentId);
  if (!payment) throw notFound('Payment');
  const updatedAt = host.nextUpdatedAt();
  payment.Status = 'DELETED';
  payment.UpdatedDateUTC = updatedAt;
  const id = payment.Invoice.InvoiceID;
  const target = store.creditNotes.get(id) ?? store.invoices.get(id);
  if (target) target.UpdatedDateUTC = updatedAt;
  return payment;
}

export function createAllocation(
  store: XeroAccountingStore, host: XeroAccountingHost, creditNoteId: string, payload: XeroRecord,
): XeroRecord {
  const note = store.creditNotes.get(creditNoteId);
  if (!note) throw notFound('Credit note');
  const invoice = store.invoices.get(payload.Invoice?.InvoiceID);
  if (!invoice) throw notFound('Invoice');
  if (note.Status !== 'AUTHORISED' || invoice.Status !== 'AUTHORISED') {
    throw validationError('Credit can only be allocated between authorised documents');
  }
  if (note.Contact.ContactID !== invoice.Contact?.ContactID) throw validationError('Contact does not match');
  if ((note.CurrencyCode ?? 'USD') !== (invoice.CurrencyCode ?? 'USD')) throw validationError('Currency does not match');
  const amount = cents(payload.Amount);
  if (amount <= 0) throw validationError('Allocation amount must be positive');
  if (amount > cents(presentCreditNote(store, note).RemainingCredit) || amount > invoiceBalance(store, invoice).due) {
    throw validationError('Allocation amount exceeds the credit or the amount due');
  }
  const updatedAt = host.nextUpdatedAt();
  const allocation = {
    AllocationID: host.newId('alloc'),
    Invoice: { InvoiceID: invoice.InvoiceID, InvoiceNumber: invoice.InvoiceNumber },
    Amount: money(amount),
    Date: payload.Date,
  };
  note.Allocations.push(allocation);
  note.UpdatedDateUTC = updatedAt;
  invoice.UpdatedDateUTC = updatedAt;
  return allocation;
}

export function deleteAllocation(
  store: XeroAccountingStore, host: XeroAccountingHost, creditNoteId: string, allocationId: string,
): XeroRecord {
  const note = store.creditNotes.get(creditNoteId);
  const allocation = note && liveAllocations(note).find(item => item.AllocationID === allocationId);
  if (!note || !allocation) throw notFound('Allocation');
  if (host.keepsDeletedAllocations()) allocation.IsDeleted = true;
  else note.Allocations.splice(note.Allocations.indexOf(allocation), 1);
  const updatedAt = host.nextUpdatedAt();
  note.UpdatedDateUTC = updatedAt;
  const invoice = store.invoices.get(allocation.Invoice.InvoiceID);
  if (invoice) invoice.UpdatedDateUTC = updatedAt;
  return { ...allocation, IsDeleted: true };
}

export function voidCreditNote(store: XeroAccountingStore, host: XeroAccountingHost, creditNoteId: string): XeroRecord {
  const note = store.creditNotes.get(creditNoteId);
  if (!note) throw notFound('Credit note');
  if (liveAllocations(note).length || refunds(store, creditNoteId).some(payment => payment.Status === 'AUTHORISED')) {
    throw validationError('A credit note with payments or allocations cannot be voided');
  }
  note.Status = 'VOIDED';
  note.UpdatedDateUTC = host.nextUpdatedAt();
  return presentCreditNote(store, note);
}

/** The one `where` shape the client sends: Field=="value". */
export function matchingWhere(records: XeroRecord[], where: string, field: string): XeroRecord[] {
  const match = new RegExp(`^${field}=="(.*)"$`, 's').exec(where);
  if (!match) {
    throw new XeroWireError(400, {
      Type: 'QueryParseException', Title: 'Unsupported where clause', Status: 400,
      Detail: `Xero emulator does not model where clause "${where}"`,
    });
  }
  const value = match[1].replace(/\\(.)/g, '$1');
  return records.filter(record => record[field] === value);
}

export function changedPage(records: XeroRecord[], modifiedAfter: string | null, page: number): XeroRecord[] {
  const threshold = Date.parse(modifiedAfter ?? '') || 0;
  const start = (Math.max(1, Math.floor(page) || 1) - 1) * 100;
  return records.filter(record => Date.parse(record.UpdatedDateUTC) > threshold)
    .sort((a, b) => Date.parse(a.UpdatedDateUTC) - Date.parse(b.UpdatedDateUTC))
    .slice(start, start + 100);
}
