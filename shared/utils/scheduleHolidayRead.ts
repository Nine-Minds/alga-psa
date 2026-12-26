import type { Knex } from 'knex';
import type { IHoliday } from '@alga-psa/types';
import { ScheduleReadLimitError } from './recurrenceUtils';

export const MAX_SCHEDULE_HOLIDAYS = 500;

/** Read recurring holiday masters plus one-time holidays in the interval before
 * applying the hard work cap. The query root must already be tenant scoped. */
export async function getRelevantScheduleHolidays(
  query: Knex.QueryBuilder,
  start: Date,
  end: Date,
): Promise<IHoliday[]> {
  const rows = await query.whereNull('schedule_id')
    .where(function (this: Knex.QueryBuilder) { this.where('is_recurring', true).orWhere(function (this: Knex.QueryBuilder) {
      this.where('holiday_date', '>=', start.toISOString().slice(0, 10))
        .andWhere('holiday_date', '<=', end.toISOString().slice(0, 10));
    }); })
    .orderBy('holiday_id').limit(MAX_SCHEDULE_HOLIDAYS + 1).select('*') as Array<Record<string, any>>;
  if (rows.length > MAX_SCHEDULE_HOLIDAYS) throw new ScheduleReadLimitError('Schedule holiday results exceeded the work limit.');
  return rows.map(holiday => ({ ...holiday,
    holiday_date: holiday.holiday_date instanceof Date ? holiday.holiday_date.toISOString().slice(0, 10) : holiday.holiday_date })) as IHoliday[];
}
