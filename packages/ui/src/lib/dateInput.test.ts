import { afterEach, describe, expect, it } from 'vitest';
import { dateFromString, dateToString } from './dateInput';

const startZone = process.env.TZ;

afterEach(() => {
  if (startZone === undefined) delete process.env.TZ;
  else process.env.TZ = startZone;
});

describe('the yyyy-MM-dd bridge of the date fields', () => {
  for (const zone of ['America/Los_Angeles', 'UTC', 'Pacific/Auckland']) {
    it(`gives back every day of 2024 to 2027 in ${zone}`, () => {
      process.env.TZ = zone;
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
      const moved: string[] = [];
      for (let time = Date.UTC(2024, 0, 1); time <= Date.UTC(2027, 11, 31); time += 86_400_000) {
        const day = new Date(time).toISOString().slice(0, 10);
        if (dateToString(dateFromString(day)) !== day) moved.push(day);
      }
      expect(moved).toEqual([]);
    });
  }

  it('keeps an empty value empty', () => {
    for (const empty of ['', null, undefined]) expect(dateFromString(empty)).toBeUndefined();
    expect(dateToString(undefined)).toBe('');
  });

  it('reads text that is no day as empty instead of an invalid date', () => {
    for (const text of ['2026-12-24T10:00:00.000Z', 'soon', '2026-13-01']) {
      expect(dateFromString(text)).toBeUndefined();
    }
  });
});
