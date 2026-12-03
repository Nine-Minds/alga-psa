import { describe, expect, it, vi } from 'vitest';
import { loadHourBlocks } from './loaders';
import { computeHourBlockMovement } from './blocks';

const state = vi.hoisted(() => ({ rows: {} as Record<string, any[]> }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    tenantJoin: vi.fn(),
    table: (table: string) => {
      let type: string | undefined;
      const query: any = {
        whereNot: () => query,
        whereNotNull: () => query,
        whereIn: () => query,
        where: (filter: { type?: string }) => { type = filter.type; return query; },
        select: async () => state.rows[type ?? table] ?? [],
      };
      return query;
    },
  }),
}));

describe('hour-block loader audit replay', () => {
  it('loads the locked adjustment balance and replays work-date usage around it', async () => {
    state.rows = {
      'hour_blocks as hb': [{
        block_id: 'b1', client_id: 'c1', service_name: 'Engineering', currency_code: 'USD',
        total_minutes: 600, purchase_amount: 100000, hourly_rate: 10000,
        status: 'active', purchased_at: new Date('2026-01-01T12:00:00Z'),
      }],
      'hour_block_time_allocations as hba': [
        { block_id: 'b1', minutes: 300, work_date: '2026-01-10', created_at: '2026-04-01T12:00:00Z' },
        { block_id: 'b1', minutes: 600, work_date: '2026-02-10', created_at: '2026-04-01T12:00:00Z' },
      ],
      adjustment: [{
        block_id: 'b1', minutes_delta: 300, created_at: new Date('2026-02-10T09:00:00Z'),
        metadata: { previous_remaining_minutes: 300 },
      }],
    };
    const [block] = await loadHourBlocks({} as any, 'tenant-1');
    expect(block.adjustments[0]).toEqual({
      date: '2026-02-10T09:00:00.000Z', minutes: 300, previousRemainingMinutes: 300,
    });
    expect(computeHourBlockMovement('2026-02', block)).toMatchObject({
      opening: 50000, applied: -100000, adjustments: 50000, closing: 0,
    });
  });

  it.each([null, {}, { previous_remaining_minutes: 'invalid' }])('keeps legacy or malformed snapshots optional: %j', async (metadata) => {
    state.rows = {
      'hour_blocks as hb': [{ block_id: 'b1', client_id: 'c1', status: 'active', purchased_at: '2026-01-01' }],
      adjustment: [{ block_id: 'b1', minutes_delta: 30, created_at: '2026-02-10', metadata }],
    };
    const [block] = await loadHourBlocks({} as any, 'tenant-1');
    expect(block.adjustments[0].previousRemainingMinutes).toBeNull();
  });
});
