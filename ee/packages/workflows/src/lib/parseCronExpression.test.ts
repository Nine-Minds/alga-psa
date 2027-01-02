import { describe, expect, it } from 'vitest';
import { computeNextFireAt } from './computeNextFireAt';
import { parseCronExpression } from './parseCronExpression';

const after = new Date('2026-03-07T12:34:56Z');

describe('parseCronExpression', () => {
  it.each(['H * * * *', '0 H * * *', 'H/15 * * * *', '5,H * * * *', 'h(0-29) * * * *'])(
    'rejects the hash field in %s',
    (cron) => {
      expect(() => parseCronExpression(cron)).toThrow('Unsupported cron expression');
      expect(computeNextFireAt(cron, 'UTC', after)).toBeNull();
    },
  );

  it('accepts day and month names that contain an H', () => {
    expect(computeNextFireAt('0 9 * * THU', 'UTC', after)).toBe('2026-03-12T09:00:00.000Z');
    expect(computeNextFireAt('0 9 * MAR THU', 'UTC', after)).toBe('2026-03-12T09:00:00.000Z');
  });

  it('honours the schedule timezone across a DST change', () => {
    expect(computeNextFireAt('0 9 * * *', 'America/New_York', after)).toBe('2026-03-07T14:00:00.000Z');
    expect(computeNextFireAt('0 9 * * *', 'America/New_York', new Date('2026-03-08T00:00:00Z'))).toBe(
      '2026-03-08T13:00:00.000Z',
    );
  });
});
