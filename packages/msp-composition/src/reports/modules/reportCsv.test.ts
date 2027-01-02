// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

// Only the pure builders are under test; stubbing the action modules keeps the server-action import
// chain (and next-auth with it) out of a test that never calls a server action.
vi.mock('@alga-psa/reporting/actions/helpdeskReportActions', () => ({
  getTicketWorkloadReport: vi.fn(),
  getTicketAgingReport: vi.fn(),
  getEmailChannelHealthReport: vi.fn(),
  getTimeUtilizationReport: vi.fn(),
  getTeamPerformanceReport: vi.fn(),
  getEmployeeUtilizationReport: vi.fn(),
}));
vi.mock('@alga-psa/reporting/actions/projectReportActions', () => ({
  getProjectHoursReport: vi.fn(),
}));
vi.mock('@alga-psa/reporting/actions/assetReportActions', () => ({
  getWarrantyAgingReport: vi.fn(),
}));
import { toCsv } from '@alga-psa/ui/lib/csv';
import type {
  EmailChannelHealthReport,
  EmployeeUtilizationReport,
  TeamPerformanceReport,
  TicketAgingReport,
  TicketWorkloadReport,
  TimeUtilizationReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import type { ProjectHoursReport } from '@alga-psa/reporting/actions/projectReportActions';
import type { WarrantyAgingReport } from '@alga-psa/reporting/actions/assetReportActions';
import { buildCsv as buildWorkloadCsv } from './TicketWorkloadReport';
import { buildCsv as buildAgingCsv } from './TicketAgingReport';
import { buildCsv as buildEmailCsv } from './EmailChannelHealthReport';
import { buildCsv as buildTimeCsv } from './TimeUtilizationReport';
import { buildCsv as buildTeamCsv } from './TeamPerformanceReport';
import { buildCsv as buildEmployeeCsv } from './EmployeeUtilizationReport';
import { buildCsv as buildProjectHoursCsv } from '../ProjectHoursReport';
import { buildCsv as buildWarrantyAgingCsv } from './WarrantyAgingReport';
import { rangeSubtitle } from './reportShared';

/**
 * The i18n stub every builder gets: the English defaultValue with its placeholders filled, so the
 * assertions read exactly as the shipped UI does.
 */
const t = (key: string, options?: Record<string, unknown>) => {
  const template = (options?.defaultValue as string | undefined) ?? key;
  if (!options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

const translate = (key: string, options?: Record<string, unknown>) => ({
  'scheduledReports.labels.unassigned': 'Nicht zugewiesen',
  'scheduledReports.labels.unknownUser': 'Unbekannter Benutzer',
  'scheduledReports.workTypes.project_task': 'Projektaufgabe',
  'reportsPage.statusValues.skipped': 'Übersprungen',
} as Record<string, string>)[key] ?? t(key, options);

const window30 = { rangeDays: 30, range: null } as const;

describe('report CSV builders', () => {
  it('ticket workload: summary metrics and each open-ticket breakdown', () => {
    const report: TicketWorkloadReport = {
      ...window30,
      summary: { created: 12, closed: 9, open: 4, awaitingCustomer: 2, awaitingInternal: 1 },
      byStatus: [{ label: 'In Progress', count: 3 }],
      byPriority: [{ label: 'High', count: 2 }],
      byAssignee: [{ label: 'Ada Lovelace', count: 4 }],
    };

    const csv = toCsv(buildWorkloadCsv(report, t));

    expect(csv).toContain('Created,12');
    expect(csv).toContain('Awaiting internal,1');
    expect(csv).toContain('Open by status');
    expect(csv).toContain('In Progress,3');
    expect(csv).toContain('Ada Lovelace,4');
    const localized = toCsv(buildWorkloadCsv({ ...report, byAssignee: [
      { label: 'Unassigned', labelKey: 'scheduledReports.labels.unassigned', count: 1 },
      { label: 'Unassigned', count: 2 },
    ] }, translate));
    expect(localized).toContain('Nicht zugewiesen,1');
    expect(localized).toContain('Unassigned,2');
    expect(buildWorkloadCsv(report, t).filename).toBe('ticket-workload-last-30d');
  });

  it('ticket aging: age buckets and the oldest open tickets as listed', () => {
    const report: TicketAgingReport = {
      ...window30,
      summary: { open: 5, under2Days: 1, days2To7: 2, days8To30: 1, over30Days: 1 },
      byAge: [{ label: '8-30 days', count: 1 }],
      byResponseState: [{ label: 'Awaiting us', count: 2 }],
      oldestOpenTickets: [
        {
          ticketId: 't1',
          ticketNumber: 'TKT-1001',
          title: 'Printer, again',
          clientName: 'Acme',
          enteredAt: '2026-01-02',
          ageDays: 44,
        },
      ],
    };

    const csv = toCsv(buildAgingCsv(report, t));

    expect(csv).toContain('Over 30 days,1');
    expect(csv).toContain('Oldest open tickets');
    expect(csv).toContain('TKT-1001,"Printer, again",Acme,2026-01-02,44');
  });

  it('time utilization: per-person hours and both splits', () => {
    const report: TimeUtilizationReport = {
      ...window30,
      rosterScope: 'all',
      summary: { totalHours: 40, billableHours: 32, nonBillableHours: 8, billablePercent: 80, entries: 21 },
      byUser: [{ userId: 'u1', name: 'Grace Hopper', totalHours: 40, billableHours: 32, entries: 21 }],
      byService: [{ label: 'Managed IT', count: 32 }],
      byWorkType: [{ label: 'ticket', count: 18 }],
    };

    const csv = toCsv(buildTimeCsv(report, t));

    expect(csv).toContain('Billable %,80');
    expect(csv).toContain('Grace Hopper,40,32,21');
    expect(csv).toContain('Managed IT,32');
    const localized = toCsv(buildTimeCsv({ ...report,
      byUser: [{ ...report.byUser[0], name: 'Unknown user', nameKey: 'scheduledReports.labels.unknownUser' }],
      byWorkType: [{ label: 'project_task', labelKey: 'scheduledReports.workTypes.project_task', count: 4 }],
    }, translate));
    expect(localized).toContain('Projektaufgabe,4');
    expect(localized).toContain('Unbekannter Benutzer');
  });

  it('team performance: the per-assignee table, with a blank where there is no average', () => {
    const report: TeamPerformanceReport = {
      ...window30,
      rosterScope: 'all',
      summary: {
        createdTickets: 10,
        closedTickets: 7,
        openAssignedTickets: 3,
        activeAssignees: 2,
        avgResolutionHours: null,
      },
      byAssignee: [
        { userId: 'u1', name: 'Ada', createdTickets: 6, closedTickets: 4, openTickets: 2, avgResolutionHours: 5.5 },
        { userId: 'u2', name: 'Alan', createdTickets: 4, closedTickets: 3, openTickets: 1, avgResolutionHours: null },
      ],
      openByAssignee: [],
      closedByAssignee: [],
    };

    const csv = toCsv(buildTeamCsv(report, t));

    expect(csv).toContain('Avg. resolution time,n/a');
    expect(csv).toContain('Ada,6,4,2,5.5');
    expect(csv).toContain('Alan,4,3,1,n/a');
  });

  it('employee utilization: capacity and utilization, blanks where unset', () => {
    const report: EmployeeUtilizationReport = {
      rangeDays: 30,
      range: null,
      rosterScope: 'self',
      summary: {
        activeUsers: 1,
        usersWithoutCapacity: 1,
        totalWorkedHours: 12,
        workedHoursWithCapacity: 0,
        totalCapacityHours: 0,
        overallUtilizationPercent: null,
      },
      byUser: [
        {
          userId: 'u1',
          name: 'Katherine',
          workedHours: 12,
          billableHours: 10,
          entries: 6,
          capacityHours: null,
          capacitySource: null,
          utilizationPercent: null,
        },
      ],
    };

    const csv = toCsv(buildEmployeeCsv(report, t));

    expect(csv).toContain('Utilization,n/a');
    expect(csv).toContain('Katherine,12,10,6,n/a,n/a');
  });

  it('email channel health: the mailbox table and processing split', () => {
    const report: EmailChannelHealthReport = {
      ...window30,
      summary: {
        totalChannels: 2,
        activeChannels: 2,
        healthyChannels: 1,
        problemChannels: 1,
        processedEmails: 120,
        ticketsCreated: 80,
        failedEmails: 3,
        avgProcessingMinutes: 1.5,
        avgTicketCreationMinutes: null,
      },
      byStatus: [{ label: 'connected', count: 1 }],
      channels: [
        {
          providerId: 'p1',
          providerName: 'Microsoft 365',
          mailbox: 'support@acme.test',
          providerType: 'microsoft',
          isActive: true,
          status: 'connected',
          processedEmails: 100,
          ticketsCreated: 70,
          failedEmails: 1,
          avgTicketCreationMinutes: 2,
          lastSyncAt: '2026-02-01T10:00:00.000Z',
        },
      ],
    };

    const csv = toCsv(buildEmailCsv(report, t));
    expect(toCsv(buildEmailCsv({ ...report, byStatus: [{ label: 'skipped', count: 3 }] }, translate)))
      .toContain('Übersprungen,3');

    expect(csv).toContain('Avg. email-to-ticket time,n/a');
    expect(csv).toContain('support@acme.test,Microsoft 365,connected,100,70,1,2,2026-02-01T10:00:00.000Z');

    const restricted = toCsv(buildEmailCsv({
      ...report,
      summary: { ...report.summary, ticketsCreated: null },
      channels: report.channels.map(channel => ({ ...channel, ticketsCreated: null, avgTicketCreationMinutes: null })),
    }, t));
    expect(restricted).toContain('Emails processed,120');
    expect(restricted).toContain('Tickets from email,n/a');
    expect(restricted).toContain('support@acme.test,Microsoft 365,connected,100,n/a,1,n/a,2026-02-01T10:00:00.000Z');
  });

  it('project hours: project rollups plus the largest task overruns', () => {
    const report: ProjectHoursReport = {
      summary: {
        projects: 1,
        budgetedHours: 100,
        estimatedHours: 80,
        actualHours: 95,
        projectsOverEstimate: 1,
        projectsOverBudget: 0,
      },
      projects: [
        {
          projectId: 'p1',
          projectNumber: 'PRJ-1',
          projectName: 'Migration',
          clientName: 'Acme',
          budgetedHours: 100,
          estimatedHours: 80,
          actualHours: 95,
          varianceHours: 15,
          percentUsed: 119,
          budgetPercentUsed: 95,
          openTasks: 2,
          closedTasks: 8,
          tasksOverEstimate: 1,
          phases: [],
        },
      ],
      topOverruns: [
        {
          taskId: 'k1',
          taskName: 'Cutover',
          projectName: 'Migration',
          phaseName: 'Go live',
          estimatedHours: 8,
          actualHours: 20,
          varianceHours: 12,
        },
      ],
    };

    const csv = toCsv(buildProjectHoursCsv(report, t));

    expect(csv).toContain('Over estimate,1');
    expect(csv).toContain('Migration,Acme,100,80,95,15,119,2,8');
    expect(csv).toContain('Cutover,Migration,Go live,8,20,12');
    expect(buildProjectHoursCsv(report, t).filename).toBe('project-hours-vs-estimates');
  });

  it('warranty aging: the bucket counts and the devices behind them', () => {
    const report: WarrantyAgingReport = {
      asOf: '2026-12-04',
      summary: { withWarranty: 1, expired: 0, within90Days: 1, clients: 1 },
      buckets: [
        { bucket: 'expired', count: 0 },
        { bucket: 'd30', count: 1 },
        { bucket: 'd60', count: 0 },
        { bucket: 'd90', count: 0 },
        { bucket: 'y1', count: 0 },
        { bucket: 'm18', count: 0 },
        { bucket: 'later', count: 0 },
      ],
      rows: [
        {
          assetId: 'a1',
          name: 'Emerald Workstation',
          assetType: 'workstation',
          serialNumber: 'OZ-1234',
          assetTag: 'TAG-1',
          status: 'active',
          clientId: 'c1',
          clientName: 'Emerald City',
          location: 'Throne Room',
          warrantyEndDate: '2026-12-20',
          daysRemaining: 16,
          bucket: 'd30',
        },
      ],
      truncated: false,
    };
    // A viewer whose date-format preference is DD/MM/YYYY, so an ISO day leaking into the export is
    // visible here rather than passing under an identity formatter.
    const formatDay = (day: string) => day.split('-').reverse().join('/');

    const csv = toCsv(buildWarrantyAgingCsv(report, t, formatDay));

    // Every bucket of the shared scale, the empty ones included, so a reader can see what was asked.
    expect(csv).toContain('Expired,0');
    expect(csv).toContain('Within 30 days,1');
    expect(csv).toContain('Later,0');
    expect(csv).toContain('Emerald City,Emerald Workstation,Workstation,OZ-1234 / TAG-1,Throne Room,20/12/2026,16,Within 30 days');
    // No cost, no purchase price: the device columns are an allow-list, as the portal copy is.
    expect(csv).not.toMatch(/cost|price/i);
    // The filename keeps the ISO day it measured from, whatever the reader's date format.
    expect(buildWarrantyAgingCsv(report, t, formatDay).filename).toBe('warranty-aging-2026-12-04');
  });

  it('labels a custom window in the filename rather than a preset', () => {
    const report: TicketWorkloadReport = {
      rangeDays: 0,
      range: { from: '2026-01-01', to: '2026-01-31' },
      summary: { created: 0, closed: 0, open: 0, awaitingCustomer: 0, awaitingInternal: 0 },
      byStatus: [],
      byPriority: [],
      byAssignee: [],
    };

    expect(buildWorkloadCsv(report, t).filename).toBe(
      'ticket-workload-2026-01-01-to-2026-01-31',
    );
  });

  it('names the window in calendar days, in any language', () => {
    // The file is named once and read anywhere, so the window goes in as dates rather than as the
    // translated sentence the header shows — slugging that gave `…-ltimos-30-d-as.csv` in es/pt/fr.
    const spanish = (key: string, options?: Record<string, unknown>) =>
      key === 'reportsPage.dateRange.lastDays'
        ? `Últimos ${options?.count} días`
        : ((options?.defaultValue as string | undefined) ?? key);
    const report: TicketWorkloadReport = {
      ...window30,
      summary: { created: 0, closed: 0, open: 0, awaitingCustomer: 0, awaitingInternal: 0 },
      byStatus: [],
      byPriority: [],
      byAssignee: [],
    };

    expect(buildWorkloadCsv(report, spanish).filename).toBe('ticket-workload-last-30d');
    // The label on screen and in the print header is still the translated sentence; only the filename
    // is language-free.
    expect(rangeSubtitle(report, spanish, (day) => day)).toBe('Últimos 30 días');
  });
});
