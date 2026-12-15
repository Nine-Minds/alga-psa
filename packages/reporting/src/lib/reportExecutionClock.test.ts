import { expect, it } from 'vitest';
import { getReportExecutionClock, runWithReportExecutionClock } from './reportExecutionClock';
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
