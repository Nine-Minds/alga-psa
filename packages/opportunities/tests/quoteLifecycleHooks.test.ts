import { describe, expect, it } from 'vitest';
import type { IQuoteItem } from '@alga-psa/types';
import { deriveAcceptedQuoteValues } from '../src/lib/quoteLifecycleHooks';
import { deriveOpportunityStage } from '../src/lib/stageEngine';

let sequence = 0;
const item = (overrides: Partial<IQuoteItem>): IQuoteItem => ({
  tenant: 'tenant-1', quote_item_id: `item-${++sequence}`, quote_id: 'quote-1', description: 'Line',
  quantity: 1, unit_price: 0, total_price: 0, net_amount: 0, tax_amount: 0, display_order: 0,
  is_optional: false, is_selected: true, is_recurring: false, ...overrides,
});

describe('quote lifecycle behavior', () => {
  it('derives recurring, hardware, and non-recurring values from selected accepted lines', () => {
    expect(deriveAcceptedQuoteValues([
      item({ net_amount: 12000, is_recurring: true, service_item_kind: 'service' }),
      item({ net_amount: 50000, service_item_kind: 'product' }),
      item({ net_amount: 8000, service_item_kind: 'service' }),
      item({ net_amount: 99999, is_selected: false, is_recurring: true }),
    ])).toEqual({ mrr_cents: 12000, nrr_cents: 8000, hardware_cents: 50000 });
  });

  it.each([
    ['annually', 120000, 10000],
    ['semi-annually', 60000, 10000],
    ['quarterly', 9000, 3000],
    ['monthly', 4500, 4500],
    ['weekly', 1000, 4330],
    [null, 4500, 4500],
  ])('counts the monthly share of a line billed %s', (billing_frequency, amount, monthly) => {
    expect(deriveAcceptedQuoteValues([
      item({ net_amount: amount, is_recurring: true, billing_frequency }), item({ net_amount: 8000 }),
    ])).toEqual({ mrr_cents: monthly, nrr_cents: 8000, hardware_cents: 0 });
  });

  describe('subtracts discounts, which are stored as positive one-time rows', () => {
    const line = (amount: number, overrides: Partial<IQuoteItem> = {}) => item({ unit_price: amount, total_price: amount, net_amount: amount, service_item_kind: 'service', ...overrides });
    const discount = (amount: number, overrides: Partial<IQuoteItem>) => item({ is_discount: true, service_item_kind: undefined, total_price: amount, net_amount: amount, ...overrides });

    it('takes a whole-quote discount off hardware and labor alike', () => {
      expect(deriveAcceptedQuoteValues([
        line(60000, { service_item_kind: 'product' }), line(40000),
        discount(10000, { discount_type: 'percentage', discount_percentage: 10 }),
      ])).toEqual({ mrr_cents: 0, nrr_cents: 36000, hardware_cents: 54000 });
    });

    it('takes a single-line discount off that line only', () => {
      const laptop = line(60000, { service_item_kind: 'product' });
      expect(deriveAcceptedQuoteValues([
        laptop, line(40000), line(5000, { is_recurring: true }),
        discount(2500, { discount_type: 'fixed', unit_price: 2500, applies_to_item_id: laptop.quote_item_id }),
      ])).toEqual({ mrr_cents: 5000, nrr_cents: 40000, hardware_cents: 57500 });
    });

    it('splits a mixed discount over recurring, hardware and other one-time lines to the cent', () => {
      expect(deriveAcceptedQuoteValues([
        line(10000, { is_recurring: true }), line(10000, { service_item_kind: 'product' }), line(10000),
        discount(1000, { discount_type: 'fixed', unit_price: 1000 }),
      ])).toEqual({ mrr_cents: 9666, nrr_cents: 9667, hardware_cents: 9667 });
    });

    it('takes the discount off a yearly and a quarterly line before working out their monthly share', () => {
      expect(deriveAcceptedQuoteValues([
        line(120000, { is_recurring: true, billing_frequency: 'annually' }), line(9000, { is_recurring: true, billing_frequency: 'quarterly' }), line(10000),
        discount(13900, { discount_type: 'percentage', discount_percentage: 10 }),
      ])).toEqual({ mrr_cents: 9000 + 2700, nrr_cents: 9000, hardware_cents: 0 });
    });

    it('keeps the discount of one quote away from another, and ignores one that was not selected', () => {
      expect(deriveAcceptedQuoteValues([
        line(20000), line(50000, { quote_id: 'quote-2' }),
        discount(10000, { discount_type: 'percentage', discount_percentage: 50 }),
        discount(0, { quote_id: 'quote-2', is_optional: true, is_selected: false, discount_type: 'fixed', unit_price: 4000 }),
      ])).toEqual({ mrr_cents: 0, nrr_cents: 60000, hardware_cents: 0 });
    });
  });

  it('derives the furthest active checkpoint and permits skipped checkpoints', () => {
    expect(deriveOpportunityStage({ status: 'open' }, [
      { checkpoint: 'proposed', corrected_at: null },
      { checkpoint: 'verbal', corrected_at: new Date().toISOString() },
    ])).toBe('proposed');
    expect(deriveOpportunityStage({ status: 'open' }, [{ checkpoint: 'verbal', corrected_at: null }])).toBe('verbal');
  });
});
