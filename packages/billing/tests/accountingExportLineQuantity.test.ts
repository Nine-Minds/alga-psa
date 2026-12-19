import { describe, expect, it } from 'vitest';
import { currencyFractionDigits, minorUnitsToUnitPriceText } from '@alga-psa/core';
import { reconcileExportLineQuantity } from '../src/adapters/accounting/exportLineQuantity';

const qbo = (quantity: unknown, unitPriceCents: number | null, amountCents: number) =>
  reconcileExportLineQuantity({ quantity, unitPriceCents, amountCents, maxQuantityDecimals: 6 });
const xero = (quantity: unknown, unitPriceCents: number | null, amountCents: number) =>
  reconcileExportLineQuantity({ quantity, unitPriceCents, amountCents, maxQuantityDecimals: 4 });

const productCents = (line: { quantity: number; unitPriceCents: number }) =>
  line.quantity * line.unitPriceCents;

describe('reconcileExportLineQuantity', () => {
  it('keeps a stored pair that already multiplies to the amount', () => {
    expect(qbo('0.25', 12500, 3125)).toEqual({ quantity: 0.25, unitPriceCents: 12500, strategy: 'stored' });
    expect(qbo(2, 5000, 10000).strategy).toBe('stored');
  });

  it('derives hours at the real rate when stored hours were rounded (5 min at $125/h)', () => {
    const line = qbo('0.08', 12500, 1042);
    expect(line).toEqual({ quantity: 0.08336, unitPriceCents: 12500, strategy: 'derived' });
    expect(Math.abs(productCents(line) - 1042)).toBeLessThanOrEqual(0.1);
  });

  it('derives for other odd-minute entries', () => {
    // 20 min and 10 min at $150/h
    expect(qbo('0.33', 15000, 5000)).toMatchObject({ quantity: 0.33333, strategy: 'derived' });
    expect(qbo('0.17', 15000, 2500)).toMatchObject({ quantity: 0.16667, strategy: 'derived' });
  });

  it('falls back to a single lump line when the target keeps too few decimals', () => {
    expect(xero('0.08', 12500, 1042)).toEqual({ quantity: 1, unitPriceCents: 1042, strategy: 'lump' });
  });

  it('does not invent hours for a blended overtime line', () => {
    // 8h05m, 8h at $100 + 5 min at $150 = $812.50; amount / rate = 8.125 h was never worked
    expect(qbo('8.08', 10000, 81250)).toEqual({ quantity: 1, unitPriceCents: 81250, strategy: 'lump' });
  });

  it('lumps bucket overage stored as quantity 1 and keeps it once hours are stored', () => {
    expect(qbo('1.00', 15000, 37500).strategy).toBe('lump');
    expect(qbo('2.50', 15000, 37500)).toEqual({ quantity: 2.5, unitPriceCents: 15000, strategy: 'stored' });
  });

  it('lumps discounts with no usable unit price', () => {
    expect(qbo('1', 0, -500)).toEqual({ quantity: 1, unitPriceCents: -500, strategy: 'lump' });
    expect(qbo('3', -1000, -1000)).toEqual({ quantity: 1, unitPriceCents: -1000, strategy: 'lump' });
    expect(qbo('1', -1000, -1000).strategy).toBe('stored');
  });

  it('keeps zero-amount informational lines and treats a missing quantity as 1', () => {
    expect(qbo('4.50', 0, 0)).toEqual({ quantity: 4.5, unitPriceCents: 0, strategy: 'stored' });
    expect(qbo(null, 2500, 2500)).toEqual({ quantity: 1, unitPriceCents: 2500, strategy: 'stored' });
    expect(qbo('1', null, 2500)).toEqual({ quantity: 1, unitPriceCents: 2500, strategy: 'lump' });
  });

  it('always returns a pair that reproduces the amount for every whole-minute entry', () => {
    for (const rate of [7500, 12500, 15000, 17550, 29900]) {
      for (let minutes = 1; minutes <= 600; minutes++) {
        const amount = Math.round((minutes / 60) * rate);
        const stored = (Math.round((minutes / 60) * 100) / 100).toFixed(2);
        for (const line of [qbo(stored, rate, amount), xero(stored, rate, amount)]) {
          expect(Math.round(productCents(line))).toBe(amount);
          if (line.strategy === 'derived') {
            expect(Math.abs(productCents(line) - amount)).toBeLessThanOrEqual(0.1);
          }
        }
      }
    }
  });
});


describe('authoritative fixed-plan seat quantities', () => {
  const seats = (quantity: unknown, rate: number | null, amount: number, digits = 2, amountDigits = 0) =>
    reconcileExportLineQuantity({ quantity, unitPriceCents: rate, amountCents: amount,
      maxQuantityDecimals: 6, authoritativeQuantity: true, maxUnitPriceFractionDigits: digits,
      lineAmountFractionDigits: amountDigits });

  it('keeps divisible allocations and derives a price for non-divisible allocations', () => {
    expect(seats('4', 1400, 5600)).toEqual({ quantity: 4, unitPriceCents: 1400, strategy: 'stored' });
    expect(seats('4', 1400, 5599)).toEqual({ quantity: 4, unitPriceCents: 1399.75, strategy: 'repriced' });
    expect(seats(1, 1400, 5599)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'repriced' });
  });

  it('falls back when the price precision cannot reproduce the amount', () => {
    expect(seats(4, 1400, 5599, 0)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'lump' });
    expect(seats(1000000, 1, 5599, 2)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'lump' });
    expect(seats(1000000, 1, 5599, 5)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'lump' });
    expect(seats(1000000, 1, 5600, 5)).toEqual({ quantity: 1000000, unitPriceCents: 0.0056, strategy: 'repriced' });
  });

  it('uses currency-relative precision, including whole yen', () => {
    expect(seats(4, 1400, 5599, 4, 2)).toEqual({ quantity: 4, unitPriceCents: 1399.75, strategy: 'repriced' });
    expect(seats(3, 1866, 5599, 4, 2)).toEqual({ quantity: 3, unitPriceCents: 1866.3333, strategy: 'repriced' });
  });

  it.each([[105, 2], [1050, 3], [105000, 5]])(
    'lumps ambiguous half-cent products for %i seats at %i fractional minor-unit digits',
    (quantity, digits) => {
      for (const amount of [913, -913]) {
        expect(seats(quantity, null, amount, digits)).toEqual({
          quantity: 1, unitPriceCents: amount, strategy: 'lump',
        });
      }
    },
  );

  it('reconciles JPY at the target two-decimal amount precision', () => {
    // 600 × 9.3317 rounds to 5599 yen, but the target calculates 5599.02.
    expect(seats(600, 9, 5599, 4, 2)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'lump' });
    expect(seats(600, 9, 5599, 5, 2)).toEqual({ quantity: 600, unitPriceCents: 9.33167, strategy: 'repriced' });
    expect(seats(600000, 0, 5599, 7, 2)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'lump' });
  });

  it.each([[99, 1], [990, 2], [99000, 4]])(
    'preserves both BHD precision and target precision for %i seats', (quantity, digits) => {
      for (const amount of [5596, -5596, 5599, -5599]) {
        // 5596 crosses the target rounding boundary; 5599 stays in that
        // interval but still changes the currency's minor-unit allocation.
        expect(seats(quantity, Math.round(amount / quantity), amount, digits, -1))
          .toEqual({ quantity: 1, unitPriceCents: amount, strategy: 'lump' });
      }
      expect(seats(8, 700, 5596, digits, -1))
        .toEqual({ quantity: 8, unitPriceCents: 699.5, strategy: 'repriced' });
    },
  );

  it.each([[11, 5595], [9, -5595]])(
    'rejects a BHD product that preserves minor units but crosses the target boundary (%i seats, %i minor units)',
    (quantity, amount) => {
      expect(seats(quantity, null, amount, 1, -1))
        .toEqual({ quantity: 1, unitPriceCents: amount, strategy: 'lump' });
    },
  );

  it('never substitutes a fractional seat count, but leaves unflagged behavior unchanged', () => {
    expect(qbo(4, 1400, 5599).strategy).toBe('derived');
    expect(seats(4, 1400, 5599).quantity).toBe(4);
    expect(seats(4, null, 5599).quantity).toBe(4);
    for (const quantity of [0, -4, null, 'bad', Infinity]) {
      expect(seats(quantity, 1400, 5599)).toEqual({ quantity: 1, unitPriceCents: 5599, strategy: 'lump' });
    }
  });
});


describe('fractional export rate formatting', () => {
  it.each([
    ['USD', 1399.75, 4, '13.9975'],
    ['USD', -1399.75, 5, '-13.9975'],
    ['JPY', 1399.75, 4, '1399.75'],
    ['BHD', 1399.75, 5, '1.39975'],
  ])('formats %s without losing fractional minor units', (currency, value, precision, expected) => {
    expect(minorUnitsToUnitPriceText(value, currency, precision)).toBe(expected);
    const line = reconcileExportLineQuantity({ quantity: 4, unitPriceCents: 1400, amountCents: 5599,
      maxQuantityDecimals: 4, authoritativeQuantity: true,
      maxUnitPriceFractionDigits: precision - currencyFractionDigits(currency) });
    const rate = Number(minorUnitsToUnitPriceText(line.unitPriceCents, currency, precision));
    expect(Math.round(line.quantity * rate * 10 ** currencyFractionDigits(currency))).toBe(5599);
  });
});
