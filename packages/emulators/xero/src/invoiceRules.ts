/**
 * What the Accounting API accepts on an invoice write.
 * https://developer.xero.com/documentation/api/accounting/invoices
 *
 * The error messages are the emulator's own; Xero's exact wording for these
 * refusals is not documented.
 */
import type { XeroRecord } from './adjustments';

export const MAX_NUMBER_LENGTH = 255;
export const MAX_DESCRIPTION_LENGTH = 4000;

const CREATE_STATUSES = ['DRAFT', 'SUBMITTED', 'AUTHORISED'];

/** "Invoice status changes" on the invoices page. PAID is reached only by payment. */
const TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'DELETED'],
  SUBMITTED: ['SUBMITTED', 'AUTHORISED', 'DRAFT', 'DELETED'],
  AUTHORISED: ['AUTHORISED', 'VOIDED'],
  PAID: ['PAID'],
};

const linesOf = (record: XeroRecord | undefined): XeroRecord[] =>
  Array.isArray(record?.LineItems) ? record.LineItems : [];

/** Rules that depend on the request alone. */
export function payloadErrors(payload: XeroRecord, type: unknown): string[] {
  const errors: string[] = [];
  for (const field of ['InvoiceNumber', 'Reference']) {
    if (typeof payload[field] === 'string' && payload[field].length > MAX_NUMBER_LENGTH) {
      errors.push(`${field} must not be longer than ${MAX_NUMBER_LENGTH} characters`);
    }
  }
  for (const line of linesOf(payload)) {
    if (typeof line.Description === 'string') {
      if (line.Description.length === 0) errors.push('Description must be at least 1 character');
      if (line.Description.length > MAX_DESCRIPTION_LENGTH) {
        errors.push(`Description must not be longer than ${MAX_DESCRIPTION_LENGTH} characters`);
      }
    }
    if ((line.DiscountRate != null || line.DiscountAmount != null) && type !== 'ACCREC') {
      errors.push('Discounts are only supported on ACCREC invoices');
    }
  }
  return errors;
}

export function createErrors(payload: XeroRecord): string[] {
  const errors = payloadErrors(payload, payload.Type);
  if (payload.Type !== 'ACCREC' && payload.Type !== 'ACCPAY') errors.push('Type must be ACCREC or ACCPAY');
  const contact = payload.Contact;
  if (!contact?.ContactID && !contact?.ContactNumber && !contact?.Name) errors.push('Contact is required');
  if (linesOf(payload).length === 0) errors.push('At least one line item is required');
  if (payload.Status !== undefined && !CREATE_STATUSES.includes(payload.Status)) {
    errors.push(`A new invoice cannot have status ${payload.Status}`);
  }
  return errors;
}

/** The money-bearing part of a line, which a paid invoice will not let change. */
const amounts = (line: XeroRecord) => JSON.stringify([
  line.LineItemID, line.Quantity, line.UnitAmount, line.LineAmount, line.TaxType, line.TaxAmount,
  line.DiscountRate ?? null, line.DiscountAmount ?? null, line.ItemCode ?? null,
]);

/**
 * `view` is the stored invoice with its computed amounts; `next` is what the
 * request would save.
 */
export function updateErrors(payload: XeroRecord, view: XeroRecord, next: XeroRecord): string[] {
  const errors = payloadErrors(payload, view.Type);
  const status = String(view.Status ?? 'DRAFT');
  if (status === 'VOIDED' || status === 'DELETED') return [...errors, `A ${status} invoice cannot be updated`];
  const requested = payload.Status ?? status;
  if (!TRANSITIONS[status]?.includes(requested)) {
    errors.push(`Invoice status cannot change from ${status} to ${requested}`);
  }
  // "Updating Invoices": once paid in part or in full only descriptive fields move.
  if (status === 'PAID' || Number(view.AmountPaid) > 0 || Number(view.AmountCredited) > 0) {
    const changed = ['Type', 'Date', 'LineAmountTypes', 'CurrencyCode']
      .filter(field => payload[field] !== undefined && payload[field] !== view[field]);
    if (requested !== status) changed.push('Status');
    const before = linesOf(view).map(amounts).sort();
    const after = linesOf(next).map(amounts).sort();
    if (JSON.stringify(before) !== JSON.stringify(after)) changed.push('LineItems');
    if (changed.length) {
      errors.push(`An invoice with payments or credit applied cannot change ${[...new Set(changed)].join(', ')}`);
    }
  }
  return errors;
}
