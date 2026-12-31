import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type { IRecurrencePattern } from '@alga-psa/types';
import {
  registerScheduleWeekStartResolver,
  resolveScheduleWeekStarts,
} from '@alga-psa/shared/utils/scheduleWeekStart';

const mockDb = { isTransaction: true } as unknown as Knex;

function weeklyEntry(entry_id: string, scheduled_start: Date, pattern: Partial<IRecurrencePattern>, is_all_day = false) {
  return {
    entry_id,
    scheduled_start,
    is_all_day,
    is_recurring: true,
    recurrence_pattern: {
      frequency: 'weekly',
      interval: 1,
      startDate: scheduled_start,
      timeZone: 'UTC',
      ...pattern,
    } as IRecurrencePattern,
  };
}

describe('resolveScheduleWeekStarts', () => {
  afterEach(() => {
    registerScheduleWeekStartResolver();
  });

  it('skips weekly rules whose occurrence dates do not depend on weekStartsOn', async () => {
    const resolver = vi.fn(async () => new Map<string, number | null>());
    registerScheduleWeekStartResolver(resolver);

    const sunday = new Date('2027-03-07T14:15:00Z');
    // 2027-03-08T03:15:00Z is Monday in UTC, Sunday 2027-03-07 22:15 in America/New_York.
    const nySundayEvening = new Date('2027-03-08T03:15:00Z');
    const entries = [
      weeklyEntry('weekly-interval-1', sunday, { interval: 1, daysOfWeek: [0, 2, 4] }),
      weeklyEntry('biweekly-empty-days', sunday, { interval: 2, daysOfWeek: [] }),
      weeklyEntry('biweekly-no-days', sunday, { interval: 2 }),
      weeklyEntry('biweekly-anchor-day', sunday, { interval: 2, daysOfWeek: [6] }),
      weeklyEntry('biweekly-anchor-day-ny', nySundayEvening, {
        interval: 2,
        daysOfWeek: [6],
        timeZone: 'America/New_York',
      }),
      weeklyEntry('biweekly-already-resolved', sunday, {
        interval: 2,
        daysOfWeek: [6, 0],
        weekStartsOn: 6,
      }),
    ];

    const result = await resolveScheduleWeekStarts(mockDb, 'tenant-1', entries);
    expect(result).toEqual(entries);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('resolves genuinely week-start-dependent rules and applies omit vs keep on temporary errors', async () => {
    const sunday = new Date('2027-03-07T14:15:00Z');
    const multiDay = weeklyEntry('biweekly-multi', sunday, { interval: 2, daysOfWeek: [6, 0] });
    const nonAnchorSingleDay = weeklyEntry('biweekly-other-day', sunday, { interval: 2, daysOfWeek: [0] });

    const resolver = vi.fn(async (_db, _tenant, ids: string[]) => new Map(ids.map((id) => [id, null])));
    registerScheduleWeekStartResolver(resolver);

    // Default strict mode ('omit') drops unresolved entries.
    expect(await resolveScheduleWeekStarts(mockDb, 'tenant-1', [multiDay, nonAnchorSingleDay])).toEqual([]);
    expect(resolver).toHaveBeenCalledWith(mockDb, 'tenant-1', ['biweekly-multi', 'biweekly-other-day'], undefined);

    // Schedule listing mode ('keep') keeps entries with their stored local pattern.
    const kept = await resolveScheduleWeekStarts(mockDb, 'tenant-1', [multiDay, nonAnchorSingleDay], {
      onUnresolved: 'keep',
    });
    expect(kept).toEqual([multiDay, nonAnchorSingleDay]);
    expect(kept.every((entry) => entry.recurrence_pattern?.weekStartsOn === undefined)).toBe(true);
  });
});
