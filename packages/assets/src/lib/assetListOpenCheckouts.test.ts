import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as any[], timezone: 'UTC' }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => {
      const chain: any = {
        where: () => chain,
        whereNull: () => chain,
        whereIn: () => chain,
        select: async () => h.rows,
      };
      return chain;
    },
  }),
}));
vi.mock('@alga-psa/shared/models/checkoutTimezone', () => ({ resolveCheckoutTimezone: async () => h.timezone }));

import { resolveAssetListOpenCheckouts } from './assetListOpenCheckouts';

const NOW = new Date('2026-12-14T03:00:00.000Z');

describe('resolveAssetListOpenCheckouts (S36)', () => {
  it('returns an empty map without querying when no asset ids are given', async () => {
    h.rows = [{ checkout_id: 'x', item_id: 'a', expected_checkin_at: null, acceptance_state: null }];
    expect((await resolveAssetListOpenCheckouts({} as any, 't', [])).size).toBe(0);
  });

  it('maps the open checkout per asset with due date, acceptance and overdue', async () => {
    h.timezone = 'UTC';
    h.rows = [
      { checkout_id: 'co1', item_id: 'a1', expected_checkin_at: new Date('2026-12-01T00:00:00.000Z'), acceptance_state: 'pending' },
      { checkout_id: 'co2', item_id: 'a2', expected_checkin_at: '2099-01-01T00:00:00.000Z', acceptance_state: null },
      { checkout_id: 'co3', item_id: 'a3', expected_checkin_at: null, acceptance_state: 'accepted' },
    ];
    const map = await resolveAssetListOpenCheckouts({} as any, 't', ['a1', 'a2', 'a3', 'a4'], NOW);
    expect(map.get('a1')).toEqual({ checkout_id: 'co1', expected_checkin_at: '2026-12-01T00:00:00.000Z', is_overdue: true, acceptance_state: 'pending' });
    expect(map.get('a2')).toMatchObject({ is_overdue: false, acceptance_state: 'not_required' });
    expect(map.get('a3')).toMatchObject({ expected_checkin_at: null, is_overdue: false });
    expect(map.has('a4')).toBe(false);
  });

  it('a date-only due date stays not overdue until the tenant-local midnight after it', async () => {
    // Due 2026-12-13 (date-only). In New York it is overdue from 2026-12-14T05:00Z, so at 03:00Z it is still due.
    h.timezone = 'America/New_York';
    h.rows = [{ checkout_id: 'co1', item_id: 'a1', expected_checkin_at: '2026-12-13T00:00:00.000Z', acceptance_state: 'not_required' }];
    expect((await resolveAssetListOpenCheckouts({} as any, 't', ['a1'], NOW)).get('a1')?.is_overdue).toBe(false);
    expect((await resolveAssetListOpenCheckouts({} as any, 't', ['a1'], new Date('2026-12-14T05:00:00.000Z'))).get('a1')?.is_overdue).toBe(true);
    h.timezone = 'UTC';
    expect((await resolveAssetListOpenCheckouts({} as any, 't', ['a1'], NOW)).get('a1')?.is_overdue).toBe(true);
  });
});
