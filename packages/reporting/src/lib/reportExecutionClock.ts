import { toZonedInstant } from '@alga-psa/shared/lib/recurrence/toZonedInstant';
import { validatedReportTimeZone } from '../actions/reportRange';
import { AsyncLocalStorage } from 'node:async_hooks';

interface ReportExecutionClock {
  tenant: string;
  timeZone: string;
  today: string;
}

// Server-only execution context, never accepted as a client action parameter.
// Ordinary hub requests keep the viewer clock. A scheduled run pins its tenant
// calendar once, including action-side range validation across midnight.
const clock = new AsyncLocalStorage<ReportExecutionClock>();
export function runWithReportExecutionClock<T>(value: ReportExecutionClock, run: () => T): T {
  return clock.run(value, run);
}
export function getReportExecutionClock(tenant: string): ReportExecutionClock | undefined {
  const value = clock.getStore();
  return value?.tenant === tenant ? value : undefined;
}

export function reportTimeZone(tenant: string, linkedZone?: string): string | undefined {
  return getReportExecutionClock(tenant)?.timeZone ?? validatedReportTimeZone(linkedZone);
}

/** Convert each calendar boundary separately, after advancing an inclusive end by one day. */
export function reportMidnight(tenant: string, bound: string, linkedZone?: string): string {
  const zone = reportTimeZone(tenant, linkedZone);
  return zone && /^\d{4}-\d{2}-\d{2}$/.test(bound)
    ? toZonedInstant(bound, '00:00', zone).toISOString()
    : bound;
}
