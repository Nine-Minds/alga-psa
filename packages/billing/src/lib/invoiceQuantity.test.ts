import { describe, expect, it } from 'vitest';
import { formatInvoiceQuantity, roundInvoiceQuantity } from './invoiceQuantity';

describe('roundInvoiceQuantity', () => {
  it('rounds fractional quantities to 2 decimal places', () => {
    expect(roundInvoiceQuantity(2.083333)).toBe(2.08);
    expect(roundInvoiceQuantity(125 / 60)).toBe(2.08);
    expect(roundInvoiceQuantity(2.5)).toBe(2.5);
    expect(roundInvoiceQuantity(1.236)).toBe(1.24);
    expect(roundInvoiceQuantity(2.999)).toBe(3);
  });

  it('leaves integers untouched', () => {
    expect(roundInvoiceQuantity(3)).toBe(3);
    expect(roundInvoiceQuantity(0)).toBe(0);
    expect(roundInvoiceQuantity(100)).toBe(100);
  });

  it('normalizes negative zero to positive zero', () => {
    expect(Object.is(roundInvoiceQuantity(-0), 0)).toBe(true);
    expect(Object.is(roundInvoiceQuantity(-0.001), 0)).toBe(true);
    expect(Object.is(roundInvoiceQuantity(0), 0)).toBe(true);
  });

  it('handles negative quantities', () => {
    expect(roundInvoiceQuantity(-2.083333)).toBe(-2.08);
    expect(roundInvoiceQuantity(-2.5)).toBe(-2.5);
    expect(roundInvoiceQuantity(-3)).toBe(-3);
  });

  it('returns 0 for non-finite inputs', () => {
    expect(roundInvoiceQuantity(Number.NaN)).toBe(0);
    expect(roundInvoiceQuantity(Number.POSITIVE_INFINITY)).toBe(0);
    expect(roundInvoiceQuantity(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe('formatInvoiceQuantity', () => {
  it('formats integers without decimals and fractional values with 2 decimals', () => {
    expect(formatInvoiceQuantity(3)).toBe('3');
    expect(formatInvoiceQuantity(0)).toBe('0');
    expect(formatInvoiceQuantity(2.083333)).toBe('2.08');
    expect(formatInvoiceQuantity(2.5)).toBe('2.50');
    expect(formatInvoiceQuantity(2.999)).toBe('3');
  });

  it('normalizes negative zero and handles negative and non-finite inputs safely', () => {
    expect(formatInvoiceQuantity(-0)).toBe('0');
    expect(formatInvoiceQuantity(-0.001)).toBe('0');
    expect(formatInvoiceQuantity(-2.5)).toBe('-2.50');
    expect(formatInvoiceQuantity(-3)).toBe('-3');
    expect(formatInvoiceQuantity(Number.NaN)).toBe('0');
    expect(formatInvoiceQuantity(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatInvoiceQuantity(Number.NEGATIVE_INFINITY)).toBe('0');
  });
});
