import { describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';

import {
  bulkTimeEntrySchema,
  createTimeEntrySchema,
  stopTimeTrackingSchema,
  timeEntryExportQuerySchema,
  timeEntryFilterSchema,
  updateTimeEntrySchema,
} from '../../../lib/api/schemas/timeEntry';
import { logStopwatchSchema } from '../../../lib/api/schemas/stopwatch';
import { timeSheetFilterSchema } from '../../../lib/api/schemas/timeSheet';

const uuid = '00000000-0000-4000-8000-000000000001';
const entry = (start_time: string, end_time: string) => ({
  work_item_type: 'ticket', work_item_id: uuid, service_id: uuid, start_time, end_time,
});

const fields: Array<[string, (value: string) => { success: boolean }]> = [
  ['create start_time', (v) => createTimeEntrySchema.safeParse(entry(v, '2030-01-01T00:00:00Z'))],
  ['create end_time', (v) => createTimeEntrySchema.safeParse(entry('2020-01-01T00:00:00Z', v))],
  ['bulk start_time', (v) => bulkTimeEntrySchema.safeParse({ entries: [entry(v, '2030-01-01T00:00:00Z')] })],
  ['update start_time', (v) => updateTimeEntrySchema.safeParse({ start_time: v })],
  ...([
    ['stop-tracking', stopTimeTrackingSchema, ['end_time']],
    ['stopwatch log', logStopwatchSchema, ['start_time', 'end_time']],
    ['entry filter', timeEntryFilterSchema, ['start_time_from', 'start_time_to', 'end_time_from', 'end_time_to']],
    ['entry export', timeEntryExportQuerySchema, ['start_time_from', 'start_time_to']],
    ['sheet filter', timeSheetFilterSchema, ['submitted_from', 'submitted_to', 'approved_from', 'approved_to']],
  ] as Array<[string, ZodTypeAny, string[]]>).flatMap(([label, schema, keys]) =>
    keys.map((key): [string, (value: string) => { success: boolean }] =>
      [`${label} ${key}`, (v) => schema.safeParse({ [key]: v })])),
];

describe('time tracking inputs accept a UTC offset', () => {
  describe.each(fields)('%s', (_label, parse) => {
    it.each(['2026-10-19T20:00:00-04:00', '2026-10-19T20:00:00+05:30', '2026-10-19T20:00:00Z', '2026-10-19T20:00:00.123Z'])(
      'accepts %s', (value) => expect(parse(value).success).toBe(true));

    it.each(['2026-10-19T20:00:00', '2026-10-19'])(
      'rejects %s', (value) => expect(parse(value).success).toBe(false));
  });

  it('compares start and end as instants, not as text', () => {
    // 20:00-04:00 is 00:00Z the next day, so an end of 21:00Z on the same calendar date is before it.
    expect(createTimeEntrySchema.safeParse(entry('2026-10-19T20:00:00-04:00', '2026-10-19T21:00:00Z')).success).toBe(false);
    expect(createTimeEntrySchema.safeParse(entry('2026-10-19T20:00:00-04:00', '2026-10-20T01:00:00Z')).success).toBe(true);
    // Later wall clock, same instant.
    expect(createTimeEntrySchema.safeParse(entry('2026-10-19T20:00:00Z', '2026-10-20T01:30:00+05:30')).success).toBe(false);
  });
});
