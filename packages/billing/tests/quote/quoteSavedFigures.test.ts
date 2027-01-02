import { describe, expect, it } from 'vitest';
import type { IQuote } from '@alga-psa/types';
import { compareSavedTotalWithPreview } from '../../src/components/billing-dashboard/quotes/quoteSavedFigures';

const makeQuote = (overrides: Record<string, unknown> = {}): IQuote => ({
  quote_id: 'q-1',
  currency_code: 'USD',
  total_amount: 53000,
  ...overrides,
} as IQuote);

describe('compareSavedTotalWithPreview', () => {
  it('returns "same" when numeric total and currency match the shown preview', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000, currency_code: 'USD' }), {
        amount: 53000,
        currencyCode: 'USD',
      }),
    ).toBe('same');
  });

  it('returns "same" when stored total arrives as a numeric string matching the preview', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: '53000', currency_code: 'USD' }), {
        amount: 53000,
        currencyCode: 'USD',
      }),
    ).toBe('same');
  });

  it('returns "same" when both totals are zero', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: '0', currency_code: 'USD' }), {
        amount: 0,
        currencyCode: 'USD',
      }),
    ).toBe('same');
  });

  it('returns "different" when stored total amount differs from the shown preview', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 54500, currency_code: 'USD' }), {
        amount: 53000,
        currencyCode: 'USD',
      }),
    ).toBe('different');
  });

  it('returns "different" when stored currency differs from the shown currency', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000, currency_code: 'EUR' }), {
        amount: 53000,
        currencyCode: 'USD',
      }),
    ).toBe('different');
  });

  it('returns "different" when preview calculation failed or amount was missing', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000 }), {
        amount: undefined,
        currencyCode: 'USD',
        failed: true,
      }),
    ).toBe('different');

    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000 }), {
        amount: 53000,
        currencyCode: 'USD',
        failed: true,
      }),
    ).toBe('different');

    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000 }), {
        amount: undefined,
        currencyCode: 'USD',
      }),
    ).toBe('different');
  });

  it('returns "different" when preview was loading or hidden before save', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000 }), {
        amount: 53000,
        currencyCode: 'USD',
        isLoading: true,
      }),
    ).toBe('different');

    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: 53000 }), {
        amount: 53000,
        currencyCode: 'USD',
        isHidden: true,
      }),
    ).toBe('different');
  });

  it('returns "hidden" when stored total_amount is absent or null, even if preview failed or was hidden', () => {
    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: undefined }), {
        amount: 53000,
        currencyCode: 'USD',
      }),
    ).toBe('hidden');

    expect(
      compareSavedTotalWithPreview(makeQuote({ total_amount: null }), {
        amount: undefined,
        currencyCode: 'USD',
        isHidden: true,
        failed: true,
      }),
    ).toBe('hidden');
  });
});
