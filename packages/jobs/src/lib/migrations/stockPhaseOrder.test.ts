import { describe, expect, it } from 'vitest';
import { MIGRATION_PHASE_ORDER } from './types';

describe('licenses and stock apply order (S21)', () => {
  const index = (entity: (typeof MIGRATION_PHASE_ORDER)[number]) => MIGRATION_PHASE_ORDER.indexOf(entity);

  it('applies agreements and technician work after their owners', () => {
    expect(index('contracts')).toBeGreaterThan(index('organizations'));
    expect(index('time_entries')).toBeGreaterThan(index('tickets'));
  });

  it('applies owners, locations and products before the stock and licenses that reference them', () => {
    expect(index('licenses')).toBeGreaterThan(index('organizations'));
    expect(index('stock_locations')).toBeGreaterThan(index('locations'));
    expect(index('product_stock')).toBeGreaterThan(index('products'));
    expect(index('product_stock')).toBeGreaterThan(index('stock_locations'));
  });

  it('applies checkouts last: licenses and opening stock exist before seats and stock checkouts', () => {
    for (const entity of ['assets', 'licenses', 'products', 'stock_locations', 'product_stock'] as const) {
      expect(index('checkouts')).toBeGreaterThan(index(entity));
    }
  });
});
