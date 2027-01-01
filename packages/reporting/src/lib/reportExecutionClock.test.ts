import { expect, it } from 'vitest';
import { reportMidnight, getReportExecutionClock, runWithReportExecutionClock } from './reportExecutionClock';
import { resolveRelativeRange } from '../actions/relativeRange';
import { clampReportRangeToToday, resolveReportRange } from '../actions/reportRange';

it('pins tenant month boundaries across async actions without leaking to another tenant or request', async () => {
  const clock = { tenant: 'tenant-mc13', timeZone: 'Pacific/Kiritimati', today: '2026-12-01' };
  await runWithReportExecutionClock(clock, async () => {
    await Promise.resolve();
    expect(getReportExecutionClock('another-tenant')).toBeUndefined();
    const current = getReportExecutionClock(clock.tenant)!;
    const range = resolveRelativeRange('previousMonth', current.today);
    expect(range).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(clampReportRangeToToday(resolveReportRange(range), current.today).range).toEqual(range);
  });
  expect(getReportExecutionClock(clock.tenant)).toBeUndefined();
});

it('pins both sides of a hosted month across the New York DST change', () => {
  runWithReportExecutionClock({ tenant: 'ny', timeZone: 'America/New_York', today: '2026-04-10' }, () => {
    expect(reportMidnight('ny', '2026-03-01')).toBe('2026-03-01T05:00:00.000Z');
    expect(reportMidnight('ny', '2026-04-01')).toBe('2026-04-01T04:00:00.000Z');
    expect(reportMidnight('other', '2026-04-01')).toBe('2026-04-01');
  });
});

it('validates linked zones without allowing links to replace a running job clock', () => {
  const range = { from: '2026-03-01', to: '2026-03-31' };
  expect(resolveReportRange({ ...range, timeZone: 'Unknown/Zone' }).range).toEqual(range);
  expect(reportMidnight('ny', range.from, 'Unknown/Zone')).toBe(range.from);
  expect(reportMidnight('ny', range.from, 'America/New_York')).toBe('2026-03-01T05:00:00.000Z');
  runWithReportExecutionClock({ tenant: 'ny', timeZone: 'UTC', today: range.to }, () => {
    expect(reportMidnight('ny', range.from, 'America/New_York')).toBe('2026-03-01T00:00:00.000Z');
  });
});
