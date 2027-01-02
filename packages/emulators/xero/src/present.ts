/**
 * Response shapes for the accounting API. The emulator stores ISO timestamps and
 * `YYYY-MM-DD` dates; the wire form is produced here.
 * https://developer.xero.com/documentation/api/accounting/requests-and-responses
 */
import { presentCreditNote, presentInvoice, type XeroAccountingStore, type XeroRecord } from './adjustments';

/** Microsoft .NET JSON date, e.g. `/Date(1439434356790+0000)/`. */
export function msDate(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : `/Date(${ms}+0000)/`;
}

const isoSeconds = (value: string) => value.replace(/\.\d+Z$/, 'Z');

/** Adds the wrapped form and the readable `...String` companion of a calendar date. */
function calendarDate(record: XeroRecord, field: string): XeroRecord {
  const value = record[field];
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return {};
  return { [field]: msDate(value), [`${field}String`]: `${value.slice(0, 10)}T00:00:00` };
}

function updated(record: XeroRecord): XeroRecord {
  const value = record.UpdatedDateUTC;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return {};
  return { UpdatedDateUTC: msDate(value), UpdatedDateUTCString: isoSeconds(value) };
}

const dates = (record: XeroRecord, ...fields: string[]) => Object.assign({}, ...fields.map(field => calendarDate(record, field)));

const round = (value: unknown, places: number) =>
  typeof value === 'number' ? Math.round((value + Number.EPSILON) * 10 ** places) / 10 ** places : value;

/** https://developer.xero.com/documentation/guides/how-to-guides/rounding-in-xero#unit-prices */
const unitAmounts = (lines: unknown, unitdp: number) => (Array.isArray(lines)
  ? lines.map((line: XeroRecord) => ({ ...line, UnitAmount: round(line.UnitAmount, unitdp) }))
  : lines);

export function serializeContact(contact: XeroRecord): XeroRecord {
  return { ...contact, ...updated(contact) };
}

export interface InvoiceShape {
  /** Line items, payments and credit notes: single reads, paged reads and `Statuses`. */
  detail: boolean;
  unitdp: number;
}

/**
 * Takes the computed view of an invoice (see `presentInvoice`).
 * https://developer.xero.com/documentation/api/accounting/invoices#get-invoices
 */
export function serializeInvoice(store: XeroAccountingStore, view: XeroRecord, shape: InvoiceShape): XeroRecord {
  const { LineItems, ...rest } = view;
  const out: XeroRecord = { ...rest, ...dates(view, 'Date', 'DueDate'), ...updated(view) };
  if (!shape.detail) return out;
  const payments = [...store.payments.values()]
    .filter(payment => payment.Status === 'AUTHORISED' && payment.Invoice?.InvoiceID === view.InvoiceID)
    .map(({ PaymentID, Amount, Date, Reference }) => ({ PaymentID, Amount, Date: msDate(Date), Reference }));
  const creditNotes = [...store.creditNotes.values()].flatMap(note => (note.Allocations as XeroRecord[])
    .filter(allocation => !allocation.IsDeleted && allocation.Invoice.InvoiceID === view.InvoiceID)
    .map(allocation => ({
      CreditNoteID: note.CreditNoteID, CreditNoteNumber: note.CreditNoteNumber, AppliedAmount: allocation.Amount,
    })));
  return { ...out, LineItems: unitAmounts(LineItems, shape.unitdp), Payments: payments, CreditNotes: creditNotes };
}

export function serializeCreditNote(store: XeroAccountingStore, note: XeroRecord, unitdp = 2): XeroRecord {
  const view = presentCreditNote(store, note);
  return {
    ...view,
    ...dates(view, 'Date'),
    ...updated(view),
    LineItems: unitAmounts(view.LineItems, unitdp),
    Allocations: (view.Allocations as XeroRecord[]).map(serializeAllocation),
    Payments: (view.Payments as XeroRecord[]).map(payment => ({ ...payment, Date: msDate(payment.Date) })),
  };
}

export function serializeAllocation(allocation: XeroRecord): XeroRecord {
  return { ...allocation, Date: msDate(allocation.Date) };
}

/**
 * A payment carries its currency on `Invoice.CurrencyCode`, not on itself.
 * https://developer.xero.com/documentation/api/accounting/payments
 */
export function serializePayment(store: XeroAccountingStore, payment: XeroRecord): XeroRecord {
  // Payments saved by earlier emulator versions carried a top-level currency.
  const { CurrencyCode: _stored, ...rest } = payment;
  const id = payment.Invoice?.InvoiceID;
  const target = store.creditNotes.get(id) ?? store.invoices.get(id);
  return {
    ...rest,
    Invoice: { ...payment.Invoice, CurrencyCode: target?.CurrencyCode ?? 'USD' },
    ...dates(payment, 'Date'),
    ...updated(payment),
  };
}

export { presentInvoice };

export const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;

/** Out-of-range sizes are moved to the nearest supported one. */
export function paginate<T>(records: T[], page: number, pageSize: number | undefined) {
  const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const size = pageSize === undefined || !Number.isFinite(pageSize)
    ? DEFAULT_PAGE_SIZE
    : Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(pageSize)));
  const start = (safePage - 1) * size;
  return {
    items: records.slice(start, start + size),
    pagination: { page: safePage, pageSize: size, pageCount: Math.ceil(records.length / size), itemCount: records.length },
  };
}

/**
 * `order=Field [DESC]`, then the ID. The default is `UpdatedDateUTC ASC, ID ASC`.
 */
export function sortRecords(records: XeroRecord[], order: string | undefined, idField: string): XeroRecord[] {
  const [requested = 'UpdatedDateUTC', direction = 'ASC'] = (order?.trim() || 'UpdatedDateUTC').split(/\s+/);
  const sign = direction.toUpperCase() === 'DESC' ? -1 : 1;
  const value = (record: XeroRecord) => {
    const key = Object.keys(record).find(name => name.toLowerCase() === requested.toLowerCase());
    return key === undefined ? '' : record[key];
  };
  const compare = (a: unknown, b: unknown) => (typeof a === 'number' && typeof b === 'number'
    ? a - b
    : String(a ?? '').localeCompare(String(b ?? '')));
  return [...records].sort((a, b) =>
    sign * compare(value(a), value(b)) || String(a[idField]).localeCompare(String(b[idField])));
}

/**
 * Accurate to the second. Whether a change in the same second as the
 * timestamp is returned is not documented; it is here, so a poll cannot lose it.
 * A timestamp without a zone is UTC.
 */
export function modifiedSince(records: XeroRecord[], header: string | undefined): XeroRecord[] {
  if (!header) return records;
  const utc = /^\d{4}-\d\d-\d\dT[\d:.]+$/.test(header) ? `${header}Z` : header;
  const since = Date.parse(utc);
  if (Number.isNaN(since)) return records;
  const seconds = (ms: number) => Math.floor(ms / 1000);
  return records.filter(record => seconds(Date.parse(record.UpdatedDateUTC)) >= seconds(since));
}
