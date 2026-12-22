import { expect, it } from 'vitest';
import { normalizeTimestamp } from '../src/csv/values';

it.each([
  '2026-02-30T09:00:00-05:00', '2025-02-29T23:00+0200',
  '2026-04-31 00:30:00.123+05:30', '2026-03-01T24:00:00-05:00',
])('rejects impossible source times before applying the offset in %s', source => {
  expect(normalizeTimestamp(source)).toBeUndefined();
});

it.each([
  ['2024-02-29T23:30:00-05:00', '2024-03-01T04:30:00Z'],
  ['2026-03-02T09:00:00.100-05:00', '2026-03-02T14:00:00.100Z'],
  ['2026-03-02T09:00:00.900-0500', '2026-03-02T14:00:00.900Z'],
  ['2026-03-02T00:00:00.1234567+05:30', '2026-03-01T18:30:00.1234567Z'],
  ['2026-03-02T23:59:59.9-05:00', '2026-03-03T04:59:59.9Z'],
  ['2026-03-02T14:00:00.100Z', '2026-03-02T14:00:00.100Z'],
  ['2026-03-02 14:00:00.1234567', '2026-03-02T14:00:00.1234567Z'],
  ['2026-03-02T09:00-05:00', '2026-03-02T14:00:00Z'],
  ['2026-03-02T09:00:00-05:00', '2026-03-02T14:00:00Z'],
])('preserves source precision normalizing %s', (source, expected) => {
  expect(normalizeTimestamp(source)).toBe(expected);
});
