import { describe, expect, it } from 'vitest';
import {
  InsufficientStockError,
  insufficientStockMessageFrom,
  redactedStockRefusalMessage,
  stockConflictResultFrom,
  type StockConflictDetail,
} from './consume';
import { hasStockConflictCounts, isStockConflictResult } from './stockConflict';

function makeDetail(overrides: Partial<StockConflictDetail> = {}): StockConflictDetail {
  return {
    reason: 'reserved',
    overrideable: true,
    free: 2,
    onHand: 10,
    reserved: 8,
    held: 0,
    requested: 5,
    ...overrides,
  };
}

describe('stockConflict redaction helpers', () => {
  it('returns full counts and detailed message when includeCounts is true', () => {
    const cases: Array<[StockConflictDetail, string]> = [
      [makeDetail({ reason: 'on_hand', overrideable: false, free: 1, onHand: 1, reserved: 0, held: 0, requested: 4 }), 'Insufficient stock for Switch: 1 available, 4 requested.'],
      [makeDetail({ reason: 'held', overrideable: false, free: 2, onHand: 7, reserved: 0, held: 5, requested: 4 }), 'Insufficient free stock for Switch: 2 free, 4 requested. 5 on hand are on hard hold for projects and cannot be used.'],
      [makeDetail({ reason: 'reserved', overrideable: true, free: 2, onHand: 10, reserved: 8, held: 0, requested: 5 }), 'Insufficient free stock for Switch: 2 free, 5 requested. 8 on hand are reserved for sales orders.'],
    ];

    for (const [detail, message] of cases) {
      const err = new InsufficientStockError(message, detail.reason === 'on_hand' ? detail.onHand : detail.free, detail);
      const res = stockConflictResultFrom(err, { includeCounts: true });
      expect(res).toEqual({
        stockConflict: {
          ...detail,
          message,
        },
      });
      expect(isStockConflictResult(res)).toBe(true);
      expect(hasStockConflictCounts(res!.stockConflict)).toBe(true);
      expect(insufficientStockMessageFrom(err, { includeCounts: true })).toBe(message);
    }
  });

  it('omits all five numeric keys and redacts message when includeCounts is false', () => {
    const reasons: Array<[StockConflictDetail['reason'], boolean]> = [
      ['on_hand', false],
      ['held', false],
      ['reserved', true],
    ];

    for (const [reason, overrideable] of reasons) {
      const detail = makeDetail({ reason, overrideable, free: 2, onHand: 10, reserved: 6, held: 2, requested: 5 });
      const err = new InsufficientStockError(
        `Insufficient free stock for Widget: 2 free, 5 requested. 6 on hand are reserved.`,
        2,
        detail,
      );
      const res = stockConflictResultFrom(err, { includeCounts: false });
      expect(res).not.toBeNull();
      expect(isStockConflictResult(res)).toBe(true);

      const conflict = res!.stockConflict;
      expect(conflict).toEqual({
        reason,
        overrideable,
        message: redactedStockRefusalMessage(reason),
      });
      expect(Object.keys(conflict).sort()).toEqual(['message', 'overrideable', 'reason']);
      for (const key of ['free', 'onHand', 'reserved', 'held', 'requested'] as const) {
        expect(key in conflict).toBe(false);
      }
      expect(conflict.message).not.toMatch(/\d/);
      expect(hasStockConflictCounts(conflict)).toBe(false);

      const msg = insufficientStockMessageFrom(err, { includeCounts: false });
      expect(msg).toBe(redactedStockRefusalMessage(reason));
      expect(msg).not.toMatch(/\d/);
    }
  });

  it('preserves non-count InsufficientStockError messages (no detail) even when includeCounts is false', () => {
    const serializedErr = new InsufficientStockError('The selected unit of Laptop is no longer in stock.', 0, null);
    const noLocErr = new InsufficientStockError('No stock location is configured for Cable — set a default location before consuming stock.', 0, null);

    expect(stockConflictResultFrom(serializedErr, { includeCounts: false })).toBeNull();
    expect(stockConflictResultFrom(noLocErr, { includeCounts: false })).toBeNull();
    expect(insufficientStockMessageFrom(serializedErr, { includeCounts: false })).toBe(serializedErr.message);
    expect(insufficientStockMessageFrom(noLocErr, { includeCounts: false })).toBe(noLocErr.message);
  });

  it('returns null from stockConflictResultFrom for non-InsufficientStockError values', () => {
    expect(stockConflictResultFrom(new Error('boom'), { includeCounts: false })).toBeNull();
    expect(stockConflictResultFrom(null, { includeCounts: true })).toBeNull();
  });
});
