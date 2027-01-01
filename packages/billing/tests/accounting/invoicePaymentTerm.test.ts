import logger from '@alga-psa/core/logger';
import { expect, it, vi } from 'vitest';
import { mappedInvoiceTerm } from '../../src/adapters/accounting/invoicePaymentTerm';
import { quickBooksTermRule } from '@alga-psa/shared/billingClients/paymentTermMapping';

vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn() } }));

const scope = { tenantId: 'tenant-a', adapterType: 'quickbooks_online', targetRealm: 'realm-a' };
const invoice = {
  payment_term_id: '5af55ee8-717a-466d-a1e6-d9be5f712fd6', payment_term_name: 'Twenty',
  payment_term_source: 'profile', payment_term_rule: { kind: 'days', days: 20 },
  due_date_overridden: false, invoice_date: '2027-02-15', due_date: '2027-03-07',
} as const;

it('caches QBO reads but checks each invoice against its own snapshot and dates', async () => {
  const resolvePaymentTermMapping = vi.fn(async () => ({ external_entity_id: '13', source: 'payment_term' as const }));
  const read = vi.fn(async () => quickBooksTermRule({ Type: 'STANDARD', DueDays: 20 }));
  const getTerm = mappedInvoiceTerm({ resolvePaymentTermMapping }, scope, read);
  expect(await getTerm(invoice)).toBe('13');
  expect(resolvePaymentTermMapping).toHaveBeenCalledWith({ ...scope, paymentTermId: invoice.payment_term_id });
  expect(await getTerm({ ...invoice, due_date: '2027-03-08' })).toBe('');
  expect(await getTerm({ ...invoice, payment_term_rule: { kind: 'days', days: 21 }, due_date: '2027-03-08' })).toBe('');
  expect(await getTerm({ ...invoice, due_date_overridden: true })).toBe('');
  expect(await getTerm({ invoice_date: invoice.invoice_date, due_date: invoice.due_date })).toBe('');
  expect(read).toHaveBeenCalledTimes(1);
});

it('drops inactive, unavailable and ambiguous QBO rules', async () => {
  expect(quickBooksTermRule({ Active: false, DueDays: 20 })).toBeNull();
  expect(quickBooksTermRule({ Type: 'DATE_DRIVEN', DayOfMonthDue: 10, DueNextMonthDays: 5 })).toBeNull();
  expect(quickBooksTermRule({ Type: 'DATE_DRIVEN', DayOfMonthDue: 10 })).toEqual({ kind: 'month_day', days: 10 });
  const resolvePaymentTermMapping = vi.fn(async () => ({ external_entity_id: '13', source: 'payment_term' as const }));
  const getTerm = mappedInvoiceTerm({ resolvePaymentTermMapping }, scope, async () => { throw new Error('Unavailable'); });
  expect(await getTerm(invoice)).toBe('');
});

it('shares a mapping without applying the legacy fallback to snapshot invoices', async () => {
  const resolvePaymentTermMapping = vi.fn(async () => ({ external_entity_id: '13', source: 'payment_term' as const }));
  const read = vi.fn(async () => null);
  const getTerm = mappedInvoiceTerm({ resolvePaymentTermMapping }, scope, read);
  const legacy = { payment_term_id: null, due_date: invoice.due_date };
  expect(await getTerm(legacy, invoice.payment_term_id)).toBe('13');
  expect(read).not.toHaveBeenCalled();
  expect(await getTerm(invoice, invoice.payment_term_id)).toBe('');
  expect(await getTerm({ ...invoice, due_date_overridden: true }, invoice.payment_term_id)).toBe('');
  expect(await getTerm(legacy, invoice.payment_term_id)).toBe('13');
  expect(resolvePaymentTermMapping).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(['quickbooks_csv', 'quickbooks_desktop'])('only exports compatible labels in %s', async adapterType => {
  for (const label of ['Net 20', 'Net 30', invoice.payment_term_id, '']) {
    const resolvePaymentTermMapping = vi.fn(async () => ({ external_entity_id: label, source: 'payment_term' as const }));
    expect(await mappedInvoiceTerm({ resolvePaymentTermMapping }, { ...scope, adapterType })(invoice))
      .toBe(label === 'Net 20' ? label : '');
  }
});

it.each(['mapping', 'provider'])('logs and retries a failed %s lookup on the next invoice', async failure => {
  const error = new Error('Temporarily unavailable');
  const resolvePaymentTermMapping = vi.fn(async () => ({ external_entity_id: '13', source: 'payment_term' as const }));
  const read = vi.fn(async () => invoice.payment_term_rule);
  if (failure === 'mapping') resolvePaymentTermMapping.mockRejectedValueOnce(error);
  else read.mockRejectedValueOnce(error);
  const getTerm = mappedInvoiceTerm({ resolvePaymentTermMapping }, scope, read);
  expect(await getTerm(invoice)).toBe('');
  expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    tenantId: scope.tenantId, adapterType: scope.adapterType, paymentTermId: invoice.payment_term_id, error,
  }));
  expect(await getTerm({ ...invoice })).toBe('13');
  expect(resolvePaymentTermMapping).toHaveBeenCalledTimes(failure === 'mapping' ? 2 : 1);
  expect(read).toHaveBeenCalledTimes(failure === 'provider' ? 2 : 1);
});
