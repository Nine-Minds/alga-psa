import { it, expect } from 'vitest';
import { draftTermPatch, invoiceTermSnapshot } from '../invoiceTermSnapshot';
import type { InvoiceBillingTerms } from '../invoiceBillingTerms';

const terms: InvoiceBillingTerms = {
  term: { id: 'f0c7824d-2757-4db5-9b35-57954344617e', name: 'First', rule: { kind: 'next_month_day', days: 1 }, active: true },
  dueDate: '2027-03-01', source: 'invoice', paymentMethod: null, billingProfileId: 'a',
};
const changed: InvoiceBillingTerms = {
  ...terms, source: 'profile', billingProfileId: 'b', dueDate: '2027-03-07',
  term: { ...terms.term, name: 'Net 20', rule: { kind: 'days', days: 20 } },
};

it('keeps the selected snapshot on profile changes and recalculates dates from the frozen rule', () => {
  const original = invoiceTermSnapshot(terms);
  expect(draftTermPatch(original, '2027-02-15', { dateChanged: false }, changed)).toEqual({});
  expect(draftTermPatch(original, '2028-03-15', { dateChanged: true }, changed).due_date).toBe('2028-04-01');
  expect(draftTermPatch(original, '2027-02-15', { dateChanged: false, selectionChanged: true }, changed))
    .toEqual(invoiceTermSnapshot(changed));
  expect(original.payment_term_name).toBe('First');
});

it('refreshes inherited terms while keeping the manual date until restored', () => {
  const original = invoiceTermSnapshot({ ...terms, source: 'client' }, '2027-02-19');
  const patch = draftTermPatch(original, '2027-02-15', { dateChanged: true }, changed);
  const next = { ...original, ...patch };
  expect(next).toMatchObject({ payment_term_name: 'Net 20', due_date: '2027-02-19', due_date_overridden: true });
  expect(draftTermPatch(next, '2027-02-15', { dateChanged: false, restore: true }))
    .toEqual({ due_date: '2027-03-07', due_date_overridden: false });
});
