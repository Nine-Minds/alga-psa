import { parseCSV } from '@alga-psa/core/csvParser';
import { describe, expect, it } from 'vitest';
import { toCsv } from '@alga-psa/ui/lib/csv';
import { buildClientServiceSummaryCsv } from './clientServiceSummaryCsv';
import type { ClientServiceSummary } from '../actions/report-actions/clientServiceSummary';

const t = (_key: string, options?: Record<string, any>) => String(options?.defaultValue ?? _key)
  .replace(/\{\{(\w+)\}\}/g, (_, key) => String(options?.[key]));
const day = (value: string) => `localized(${value})`;
const report: ClientServiceSummary = {
  timeZone: 'America/New_York', clientId: 'client-a', clientName: 'Client A', rangeDays: 30, range: null,
  period: { from: '2026-09-01', to: '2026-09-30' },
  includedSections: ['tickets', 'sla', 'hours', 'buckets', 'projects', 'csat'], omittedSections: [],
  tickets: { openedInPeriod: 4, closedInPeriod: 2, openAtPeriodEnd: 2, byStatus: [{ label: '', count: 2 }],
    rows: [{ ticketId: 't-a', ticketNumber: 'T-123', title: '=private ticket title', priority: 'High', status: '', openedAt: '2026-09-02', closedAt: null }] },
  sla: { responseMet: 3, responseMissed: 1, responseRate: 75, resolutionMet: 2, resolutionMissed: 1, resolutionRate: 66.7, avgResponseMinutes: 13, avgResolutionMinutes: 45, targetResponseMinutes: 15, targetResolutionMinutes: 60 },
  hours: { totalHours: 20, billableHours: 18, byService: [{ serviceId: 's1', serviceName: 'Remote support', hours: 20 }] },
  buckets: [{ bucketKey: 'b1', label: 'Support block', serviceName: 'Remote support', purchasedHours: 40, usedHours: 20, rolloverHours: 5, remainingHours: 25, periodStart: '2026-09-03', periodEnd: '2026-10-02' }],
  projects: { open: 1, completedInPeriod: 0, rows: [{ projectId: 'p1', projectName: 'Network', projectNumber: 'P-123', statusName: '', startDate: '2026-09-03', endDate: null, completedInPeriod: false, actualHours: 7001, budgetedHours: 8002, estimatedHours: 9003 }] },
  csat: { periodAverage: 4, responseCount: 2, responseRate: 50, allTimeAverage: 4.5 },
};

describe('service summary exports', () => {
  it('exports MSP handout fields, safe CSV and localized dates/status fallback', () => {
    const csv = toCsv(buildClientServiceSummaryCsv(report, 'msp', t, day));
    expect(csv).toContain("'=private ticket title");
    expect(csv).toContain('Response missed,1');
    expect(csv).toContain('7001,8002');
    expect(csv).not.toContain('9003');
    expect(csv).toContain('localized(2026-09-01)');
    expect(csv).toContain('No status');
    expect(csv).toContain('Support block,localized(2026-09-03),localized(2026-10-02),40,20,5,25');
  });
  it('exports only portal-approved fields even when passed an MSP payload', () => {
    const csv = toCsv(buildClientServiceSummaryCsv(report, 'portal', t, day));
    expect(csv).toContain('No status,2');
    expect(csv).toContain('P-123,Network');
    expect(csv).toContain('Support block,localized(2026-09-03),localized(2026-10-02),40,20,5,25');
    for (const forbidden of ['T-123', 'private ticket title', '7001', '8002', '9003', 'Response missed', 'Target response', 'Response rate (%)']) {
      expect(csv).not.toContain(forbidden);
    }
  });
  it.each(['=', '+', '-', '@', '\t', '\r'])('neutralizes project names starting with %j for both audiences', prefix => {
    const label = `${prefix}Project, "North"`;
    const projects = { ...report.projects!, rows: [{ ...report.projects!.rows[0], projectName: label }] };
    for (const audience of ['portal', 'msp'] as const) {
      const csv = toCsv(buildClientServiceSummaryCsv({ ...report, projects }, audience, t, day));
      expect(parseCSV(csv)).toEqual(expect.arrayContaining([
        expect.arrayContaining(['P-123', `'${label}`]),
      ]));
    }
  });

  it('marks unrecoverable usage without changing the known closing balance', () => {
    const buckets = [{ ...report.buckets![0], usedHours: null }];
    for (const audience of ['portal', 'msp'] as const) {
      const csv = toCsv(buildClientServiceSummaryCsv({ ...report, buckets }, audience, t, day));
      expect(csv).toContain('too little usage history');
      expect(csv).toContain(',40,—,5,25');
    }
  });
  it('leaves SLA durations empty, not 0, when there is no data', () => {
    const sla = { ...report.sla!, responseRate: null, resolutionRate: null, avgResponseMinutes: 0, avgResolutionMinutes: 0, targetResponseMinutes: 0, targetResolutionMinutes: 0 };
    for (const audience of ['portal', 'msp'] as const) {
      const csv = toCsv(buildClientServiceSummaryCsv({ ...report, sla }, audience, t, day));
      expect(csv).toMatch(/^Average response \(minutes\),$/m);
      expect(csv).toMatch(/^Average resolution \(minutes\),$/m);
      expect(csv).toMatch(/^Response met \(%\),$/m);
      if (audience === 'msp') {
        expect(csv).toMatch(/^Target response \(minutes\),$/m);
        expect(csv).toMatch(/^Target resolution \(minutes\),$/m);
      }
    }
    const withData = toCsv(buildClientServiceSummaryCsv(report, 'msp', t, day));
    expect(withData).toMatch(/^Average response \(minutes\),13$/m);
    expect(withData).toMatch(/^Target resolution \(minutes\),60$/m);
  });
  it('never exports a section outside the server inclusion echo', () => {
    const csv = toCsv(buildClientServiceSummaryCsv({ ...report, includedSections: ['projects'] }, 'portal', t, day));
    expect(csv).toContain('Network');
    for (const omitted of ['Remote support', 'Support block', 'Satisfaction', 'Response met', 'Tickets opened']) expect(csv).not.toContain(omitted);
  });
});

it('preserves the period-usage qualification in both exports', () => {
  for (const audience of ['portal', 'msp'] as const) {
    const csv = toCsv(buildClientServiceSummaryCsv({ ...report, timeZone: 'America/New_York' }, audience, t, day));
    expect(csv).toContain('Usage is for the selected period.');
  }
});

it('labels recorded project completions in both exports', () => {
  for (const audience of ['portal', 'msp'] as const) {
    const csv = toCsv(buildClientServiceSummaryCsv(report, audience, t, day));
    expect(csv).toContain('Projects completed in period');
    expect(csv).toContain('Deadline');
    expect(csv).toContain('Completed in period');
  }
});
