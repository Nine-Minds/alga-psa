import { describe, expect, it } from 'vitest';
import { getRelevantScheduleHolidays } from './scheduleHolidayRead';

function holidayQuery(rows: Array<Record<string, unknown>>) {
  let selected = [...rows];
  let limit = Number.MAX_SAFE_INTEGER;
  const matches = (row: Record<string, unknown>, column: string, operator: string, value: unknown) => {
    const actual = row[column];
    if (operator === 'is null') return actual == null;
    if (operator === '>=') return String(actual) >= String(value);
    if (operator === '<=') return String(actual) <= String(value);
    if (operator === '=') return actual === value;
    return true;
  };
  const group = () => {
    let recurring = false, lower = '', upper = '';
    const nested: any = {
      where(first: any, operator?: string, value?: unknown) {
        if (typeof first === 'function') first.call(nested);
        else if (first === 'is_recurring') recurring = value === true;
        else if (first === 'holiday_date' && operator === '>=') lower = String(value);
        else if (first === 'holiday_date' && operator === '<=') upper = String(value);
        return nested;
      },
      andWhere(first: any, operator?: string, value?: unknown) { return nested.where(first, operator, value); },
      orWhere(first: any, operator?: string, value?: unknown) {
        if (typeof first === 'function') first.call(nested);
        else nested.where(first, operator, value);
        return nested;
      },
      test: (row: Record<string, unknown>) => row.is_recurring === true || (String(row.holiday_date) >= lower && String(row.holiday_date) <= upper),
    };
    return nested;
  };
  const query: any = {
    whereNull(column: string) { selected = selected.filter(row => matches(row, column, 'is null', null)); return query; },
    where(callback: (this: any) => void) {
      const nested = group();
      callback.call(nested);
      selected = selected.filter(row => nested.test(row));
      return query;
    },
    orderBy(column: string) { selected.sort((a, b) => String(a[column]).localeCompare(String(b[column]))); return query; },
    limit(value: number) { limit = value; return query; },
    select: async () => selected.slice(0, limit),
  };
  return query;
}

describe('bounded schedule holiday reads', () => {
  it('filters out of interval one time holidays before the cap and keeps historical recurring masters', async () => {
    const rows = [
      ...Array.from({ length: 501 }, (_, i) => ({ holiday_id: `h${i.toString().padStart(4, '0')}`, schedule_id: null,
        holiday_date: '2020-01-01', is_recurring: false })),
      { holiday_id: 'historical-recurring', schedule_id: null, holiday_date: '1980-07-04', is_recurring: true },
      { holiday_id: 'in-range', schedule_id: null, holiday_date: '2025-07-04', is_recurring: false },
      { holiday_id: 'other-calendar', schedule_id: 'calendar-1', holiday_date: '2025-07-05', is_recurring: false },
    ];
    const result = await getRelevantScheduleHolidays(holidayQuery(rows), new Date('2025-07-01T00:00:00Z'), new Date('2025-07-31T00:00:00Z'));
    expect(result.map(row => row.holiday_id)).toEqual(['historical-recurring', 'in-range']);
  });

  it('fails explicitly when relevant holiday work exceeds the configured cap', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({ holiday_id: `h${i}`, schedule_id: null,
      holiday_date: '2025-07-04', is_recurring: false }));
    await expect(getRelevantScheduleHolidays(holidayQuery(rows), new Date('2025-07-01T00:00:00Z'), new Date('2025-07-31T00:00:00Z')))
      .rejects.toThrow(/holiday results exceeded the work limit/i);
  });
});
