import { describe, expect, it } from 'vitest';
import { formatServiceSummaryInstant } from './clientServiceSummaryDates';
import { buildClientServiceSummaryCsv } from './clientServiceSummaryCsv';
import { toCsv } from '@alga-psa/ui/lib/csv';
import type { ClientServiceSummary } from '../actions/report-actions/clientServiceSummary';

const day = (value: string) => value;
describe('service summary instant dates', () => {
  it.each([
    ['2026-12-02T04:30:00Z', 'America/New_York', '2026-12-01'],
    ['2026-03-09T03:30:00Z', 'America/New_York', '2026-03-08'],
    ['2026-11-02T04:30:00Z', 'America/New_York', '2026-11-01'],
    ['2026-12-01T23:30:00Z', 'Europe/Berlin', '2026-12-02'],
  ])('formats %s in %s as %s', (instant, zone, expected) => {
    expect(formatServiceSummaryInstant(instant, zone, day)).toBe(expected);
  });
  it('exports ticket instants in the echoed timezone and leaves project deadlines unchanged', () => {
    const report: ClientServiceSummary = {
      timeZone: 'America/New_York', clientId: 'a', clientName: 'A', rangeDays: 1, range: null,
      period: { from: '2026-12-01', to: '2026-12-01' }, includedSections: ['tickets', 'projects'], omittedSections: [],
      tickets: { openedInPeriod: 1, closedInPeriod: 1, openAtPeriodEnd: 0, byStatus: [], rows: [
        { ticketId: 't', ticketNumber: 'T-1', title: 'Local evening', status: 'Closed', priority: 'Normal', openedAt: '2026-12-02T04:30:00Z', closedAt: '2026-12-02T04:45:00Z' },
      ] },
      projects: { open: 1, completedInPeriod: 0, rows: [
        { projectId: 'p', projectNumber: 'P-1', projectName: 'Calendar deadline', statusName: 'Open', startDate: '2026-12-01', endDate: '2026-12-02', completedInPeriod: false, actualHours: 0, budgetedHours: 0, estimatedHours: 0 },
      ] }, sla: null, hours: null, buckets: null, csat: null,
    };
    const csv = toCsv(buildClientServiceSummaryCsv(report, 'msp', (_key, options) => options?.defaultValue, day));
    expect(csv).toContain('Local evening,Normal,Closed,2026-12-01,2026-12-01');
    expect(csv).toContain('Calendar deadline,Open,2026-12-01,2026-12-02');
  });
});
