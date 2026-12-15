import { describe, expect, it } from 'vitest';
import { sameGraphRecurrence, toGraphRecurrence, type GraphRecurrence } from './graphRecurrence';

describe('graphRecurrence', () => {
  const start = { dateTime: '2027-03-08T14:15:00.000Z', timeZone: 'UTC' };

  describe('toGraphRecurrence', () => {
    it('maps daily interval=1 with workday BYDAY to Graph weekly interval=1', () => {
      const result = toGraphRecurrence(start, ['RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5']);
      expect(result.recurrence).toEqual({
        pattern: {
          type: 'weekly',
          interval: 1,
          daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
          firstDayOfWeek: 'monday',
        },
        range: {
          type: 'numbered',
          startDate: '2027-03-08',
          recurrenceTimeZone: 'UTC',
          numberOfOccurrences: 5,
        },
      });
    });

    it('maps daily interval=1 with a non-workday weekday subset to Graph weekly interval=1', () => {
      const result = toGraphRecurrence(start, ['RRULE:FREQ=DAILY;BYDAY=MO,WE,FR']);
      expect(result.recurrence.pattern).toEqual({
        type: 'weekly',
        interval: 1,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
        firstDayOfWeek: 'monday',
      });
    });

    it('rejects daily with BYDAY when interval > 1', () => {
      expect(() =>
        toGraphRecurrence(start, ['RRULE:FREQ=DAILY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR'])
      ).toThrow('Outlook cannot represent the schedule recurrence filters');
    });

    it('rejects daily with ordinal BYDAY, BYMONTHDAY, or BYMONTH', () => {
      expect(() => toGraphRecurrence(start, ['RRULE:FREQ=DAILY;BYDAY=1MO'])).toThrow(
        'Outlook cannot represent the schedule recurrence filters'
      );
      expect(() => toGraphRecurrence(start, ['RRULE:FREQ=DAILY;BYMONTHDAY=8'])).toThrow(
        'Outlook cannot represent the schedule recurrence filters'
      );
      expect(() => toGraphRecurrence(start, ['RRULE:FREQ=DAILY;BYMONTH=3'])).toThrow(
        'Outlook cannot represent the schedule recurrence filters'
      );
    });
  });

  describe('sameGraphRecurrence', () => {
    const baseWeekly = (interval: number, firstDayOfWeek: string): GraphRecurrence => ({
      pattern: {
        type: 'weekly',
        interval,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
        firstDayOfWeek,
      },
      range: {
        type: 'numbered',
        startDate: '2027-03-08',
        recurrenceTimeZone: 'UTC',
        numberOfOccurrences: 5,
      },
    });

    it('ignores firstDayOfWeek differences for weekly interval=1', () => {
      expect(sameGraphRecurrence(baseWeekly(1, 'sunday'), baseWeekly(1, 'monday'))).toBe(true);
    });

    it('detects firstDayOfWeek differences for weekly interval > 1', () => {
      expect(sameGraphRecurrence(baseWeekly(2, 'sunday'), baseWeekly(2, 'monday'))).toBe(false);
      expect(sameGraphRecurrence(baseWeekly(2, 'sunday'), baseWeekly(2, 'sunday'))).toBe(true);
    });
  });
});
