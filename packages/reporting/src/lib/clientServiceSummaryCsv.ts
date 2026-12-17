import { formatServiceSummaryInstant } from './clientServiceSummaryDates';
import { csvFilename, type CsvDocument, type CsvRow, type CsvSection } from '@alga-psa/ui/lib/csv';
import type { ClientServiceSummary, ClientServiceSummarySection } from '../actions/report-actions/clientServiceSummary';

type Translate = (key: string, options?: Record<string, any>) => string;

/** Explicit field lists keep the handed-over CSV free of internal fields, even if a payload grows. */
export function buildClientServiceSummaryCsv(
  report: ClientServiceSummary,
  audience: 'msp' | 'portal',
  t: Translate,
  formatDay: (day: string) => string,
): CsvDocument {
  const label = (key: string, defaultValue: string) => t(`reportsPage.serviceSummary.${key}`, { defaultValue });
  const sections: CsvSection[] = [];
  const has = (key: ClientServiceSummarySection) => report.includedSections.includes(key) && !!report[key];
  const add = (key: string, title: string, headers: string[], rows: CsvRow[]) => {
    sections.push({ title: label(`sections.${key}`, title), headers, rows });
  };
  const metricHeaders = [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })];
  const day = (value: string | null) => value ? formatDay(value) : '';
  const instant = (value: string | null) => value ? formatServiceSummaryInstant(value, report.timeZone, formatDay) : '';
  const status = (value: string) => value || label('table.noStatus', 'No status');
  // The screen shows a dash for a zero duration (no data); an empty cell, not 0, keeps "instant" off the export.
  const minutes = (value: number) => value > 0 ? value : null;
  sections.push({
    title: t('reportsPage.serviceSummary.printTitle', { defaultValue: 'Service summary — {{client}}', client: report.clientName }),
    rows: [[t('reportsPage.dateRange.customRange', { defaultValue: '{{start}} to {{end}}', start: day(report.period.from), end: day(report.period.to) })]],
  });
  if (has('tickets')) {
    const tickets = report.tickets!;
    add('tickets', 'Tickets', metricHeaders, [
      [label('metrics.ticketsOpened', 'Tickets opened'), tickets.openedInPeriod],
      [label('metrics.ticketsClosed', 'Tickets closed'), tickets.closedInPeriod],
      [label('metrics.ticketsOpenAtEnd', 'Open at period end'), tickets.openAtPeriodEnd],
    ]);
    if (audience === 'msp') {
      add('tickets', 'Tickets', ['ticketNumber', 'title', 'priority', 'status', 'opened', 'closed'].map((key, i) => label(`table.${key}`, ['Ticket', 'Title', 'Priority', 'Status', 'Opened', 'Closed'][i])),
        tickets.rows.map((row) => [row.ticketNumber, row.title, row.priority, status(row.status), instant(row.openedAt), instant(row.closedAt)]));
    } else {
      add('tickets', 'Tickets', [label('table.status', 'Status'), t('reportsPage.table.count', { defaultValue: 'Count' })], tickets.byStatus.map((row) => [status(row.label), row.count]));
    }
  }
  if (has('sla')) {
    const sla = report.sla!;
    const rows: CsvRow[] = [
      [label('metrics.responseRate', 'Response met (%)'), sla.responseRate],
      [label('metrics.resolutionRate', 'Resolution met (%)'), sla.resolutionRate],
      [label('metrics.avgResponseMinutes', 'Average response (minutes)'), minutes(sla.avgResponseMinutes)],
      [label('metrics.avgResolutionMinutes', 'Average resolution (minutes)'), minutes(sla.avgResolutionMinutes)],
    ];
    if (audience === 'msp') rows.push(
      [label('metrics.responseMet', 'Response met'), sla.responseMet],
      [label('metrics.responseMissed', 'Response missed'), sla.responseMissed],
      [label('metrics.resolutionMet', 'Resolution met'), sla.resolutionMet],
      [label('metrics.resolutionMissed', 'Resolution missed'), sla.resolutionMissed],
      [label('metrics.targetResponseMinutes', 'Target response (minutes)'), minutes(sla.targetResponseMinutes)],
      [label('metrics.targetResolutionMinutes', 'Target resolution (minutes)'), minutes(sla.targetResolutionMinutes)],
    );
    add('sla', 'Service levels', metricHeaders, rows);
  }
  if (has('hours')) {
    const hours = report.hours!;
    add('hours', 'Work delivered', metricHeaders, [
      [t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), hours.totalHours],
      [t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' }), hours.billableHours],
    ]);
    add('hours', 'Work delivered', [label('table.service', 'Service'), t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' })],
      hours.byService.map((row) => [row.serviceName || label('table.noService', 'Other work'), row.hours]));
  }
  if (has('buckets')) sections.push({ rows: [[label('periodUsageNote', 'Usage is for the selected period. Allowances use current contract configuration; remaining hours are calculated at period end.')]] });
  if (has('buckets') && report.buckets!.some(row => row.usedHours === null)) {
    sections.push({ rows: [[label('incompleteUsage', 'A dash means there is too little usage history to calculate this value.')]] });
  }
  if (has('buckets')) add('buckets', 'Prepaid hours', [
    label('table.pool', 'Prepaid pool'),
    t('reportsPage.dateRange.customFrom', { defaultValue: 'From date' }),
    t('reportsPage.dateRange.customTo', { defaultValue: 'To date' }),
    ...['purchased', 'used', 'rollover', 'remaining'].map((key, i) => label(`table.${key}`, ['Purchased', 'Used', 'Rolled over', 'Remaining'][i])),
  ], report.buckets!.map((row) => [
    row.label || label('table.pool', 'Prepaid pool'), day(row.periodStart), day(row.periodEnd),
    row.purchasedHours, row.usedHours ?? '—', row.rolloverHours, row.remainingHours ?? '—',
  ]));
  if (has('projects')) {
    const projects = report.projects!;
    sections.push({ rows: [[label('completionHistoryNote', 'Completions use recorded status changes; older projects without history are excluded from the completion count.')]] });
    add('projects', 'Projects', metricHeaders, [
      [label('metrics.projectsOpen', 'Open projects'), projects.open],
      [label('metrics.projectsCompleted', 'Projects completed in period'), projects.completedInPeriod],
    ]);
    const headers = ['projectNumber', 'project', 'status', 'start', 'end', 'completedInPeriod'].map((key, i) => label(`table.${key}`, ['Project number', 'Project', 'Status', 'Start', 'Deadline', 'Completed in period'][i]));
    if (audience === 'msp') headers.push(label('table.actualHours', 'Hours logged'), label('table.budgetedHours', 'Budgeted hours'));
    add('projects', 'Projects', headers, projects.rows.map((row) => [
      row.projectNumber, row.projectName, status(row.statusName), day(row.startDate), day(row.endDate),
      row.completedInPeriod ? label('table.yes', 'Yes') : label('table.no', 'No'),
      ...(audience === 'msp' ? [row.actualHours, row.budgetedHours] : []),
    ]));
  }
  if (has('csat')) {
    const csat = report.csat!;
    const rows: CsvRow[] = [
      [label('metrics.csatPeriod', 'Satisfaction'), csat.periodAverage],
      [label('metrics.csatResponses', 'Responses'), csat.responseCount],
      [label('metrics.csatAllTime', 'All-time average'), csat.allTimeAverage],
    ];
    if (audience === 'msp') rows.push([label('metrics.csatResponseRate', 'Response rate (%)'), csat.responseRate]);
    add('csat', 'Satisfaction', metricHeaders, rows);
  }
  if (report.omittedSections.length) sections.push({ rows: report.omittedSections.map(({ section, reason }) => [t(`reportsPage.serviceSummary.omitted.${reason}`, { defaultValue: '{{section}} is not included in this report.', section: label(`sections.${section}`, section) })]) });
  return { filename: csvFilename(['service-summary', report.clientName, report.period.from, report.period.to]), sections };
}
