import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAvailableDates, isSlotAvailable } from './availabilityService';

const { table } = vi.hoisted(() => ({ table: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  runWithTenant: async (_tenant: string, callback: () => unknown) => callback(),
  tenantDb: () => ({ table, tenantJoin: vi.fn() }),
}));

function mockAvailabilityTables(timezone: string, blockedDate: string, weekdays: number[]) {
  const rows: Record<string, Record<string, unknown>[]> = {
    tenant_settings: [{ settings: { timezone } }],
    availability_exceptions: [{ date: blockedDate, user_id: null, is_available: false }],
    availability_settings: weekdays.map(day_of_week => ({
      setting_type: 'user_hours',
      user_id: 'user-1',
      day_of_week,
      is_available: true,
      start_time: '09:00',
      end_time: '10:00',
    })),
  };

  table.mockImplementation((name: string) => {
    let matches = rows[name] ?? [];
    const query = {
      where(criteria: Record<string, unknown> | (() => void)) {
        if (typeof criteria !== 'function') {
          matches = matches.filter(row => Object.entries(criteria).every(([key, value]) => row[key] === value));
        }
        return query;
      },
      whereNull(key: string) {
        matches = matches.filter(row => row[key] === null);
        return query;
      },
      whereNotNull(key: string) {
        matches = matches.filter(row => row[key] != null);
        return query;
      },
      whereIn(key: string, values: unknown[]) {
        matches = matches.filter(row => values.includes(row[key]));
        return query;
      },
      whereBetween: () => query,
      select: () => query,
      groupBy: () => query,
      count: () => query,
      first: async () => matches[0],
      then: (resolve: (result: unknown[]) => unknown) => Promise.resolve(matches).then(resolve),
    };
    return query;
  });
}

describe('availability exception dates in the tenant calendar', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    table.mockReset();
  });

  it('blocks December 25 in Sydney and keeps December 24 bookable', async () => {
    mockAvailabilityTables('Australia/Sydney', '2026-12-25', [4, 5]);

    const dates = await getAvailableDates('tenant-1', 'service-1', '2026-12-24', '2026-12-25', 'user-1');
    expect(dates).toMatchObject([
      { date: '2026-12-24', has_availability: true },
      { date: '2026-12-25', has_availability: false },
    ]);
    // 09:00 in Sydney is 22:00 UTC on the preceding date.
    expect(await isSlotAvailable('tenant-1', '2026-12-23T22:00:00Z', 60, 'user-1')).toBe(true);
    expect(await isSlotAvailable('tenant-1', '2026-12-24T22:00:00Z', 60, 'user-1')).toBe(false);
  });

  it('uses the tenant weekday for an unblocked slot on the Los Angeles DST end date', async () => {
    mockAvailabilityTables('America/Los_Angeles', '2026-11-02', [0]);
    // Sunday at 09:00 PST is already Monday in Sydney.
    expect(await isSlotAvailable('tenant-1', '2026-11-01T17:00:00Z', 60, 'user-1')).toBe(true);
  });
});
