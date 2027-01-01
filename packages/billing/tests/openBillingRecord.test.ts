import { describe, expect, it } from 'vitest';
import { isBillingRecordOpen } from '../src/components/billing-dashboard/openBillingRecord';

const open = (tab: Parameters<typeof isBillingRecordOpen>[0], query: string) =>
  isBillingRecordOpen(tab, new URLSearchParams(query));

describe('isBillingRecordOpen', () => {
  it('is true while a record of the tab is open', () => {
    expect(open('client-contracts', 'contractId=c1')).toBe(true);
    expect(open('client-contracts', 'clientContractId=cc1')).toBe(true);
    expect(open('quotes', 'quoteId=q1&mode=edit')).toBe(true);
    expect(open('quotes', 'quoteId=q1&mode=detail')).toBe(true);
    expect(open('quotes', 'quoteId=new&isTemplate=true')).toBe(true);
    expect(open('contract-templates', 'contractId=c1')).toBe(true);
    expect(open('contract-lines', 'presetId=p1')).toBe(true);
    expect(open('invoice-templates', 'templateId=t1')).toBe(true);
    expect(open('quote-templates', 'standardCode=standard-detailed')).toBe(true);
  });

  it('is false on the lists themselves', () => {
    expect(open('client-contracts', '')).toBe(false);
    expect(open('quotes', 'subtab=sent')).toBe(false);
    expect(open('quotes', 'quoteId=q1')).toBe(false);
    expect(open('contract-templates', '')).toBe(false);
    expect(open('invoice-templates', 'contractId=c1')).toBe(false);
    expect(isBillingRecordOpen('quotes', null)).toBe(false);
  });
});
