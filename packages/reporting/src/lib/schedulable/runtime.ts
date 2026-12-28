/**
 * How each schedulable report is run and turned into a {@link ReportDocument}.
 *
 * Every runner calls the SAME `withAuth` action the hub calls. The send handler
 * installs the schedule's owner as the current user before it gets here, so the
 * action's own permission check and client-scope narrowing run exactly as they
 * would for that person on screen — this module adds no data path of its own,
 * which is why a schedule can never see more than its owner.
 *
 * A runner that refuses (the action returned a `ReportingActionError`, or the
 * client scope refused) returns `{ ok: false }`; the handler pauses the
 * schedule and sends nothing rather than mailing half a report.
 */
import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';
import { reportBucketLabel, reportPersonName } from '../reportLabels';
import { reportActionRefusal } from './actionRefusal';
export { reportActionRefusal } from './actionRefusal';
import {
  getEmailChannelHealthReport,
  getEmployeeUtilizationReport,
  getTeamPerformanceReport,
  getTicketAgingReport,
  getTicketWorkloadReport,
  getTimeUtilizationReport,
} from '../../actions/helpdeskReportActions';
import { getProjectHoursReport } from '../../actions/projectReportActions';
import { getDeferredRevenueReport } from '../../actions/report-actions/getDeferredRevenueReport';
import type { ReportDateRange, ReportRangeInput } from '../../actions/reportRange';
import { SCHEDULABLE_REPORTS, isHostedDelivery, type HostedReportId, type NativeReportId } from './catalog';
import { reportDocumentHeader } from './header';
export { describeWindow, reportDocumentHeader } from './header';
import type { ReportDocument, ReportTable } from './document';

/** Translation lookup, the same `t(key, { defaultValue, ...params })` shape the UI uses. */
export type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface ReportRunContext {
  /** Window the schedule's relative token resolved to; null when the report takes none. */
  range: ReportDateRange | null;
  /** Calendar month (YYYY-MM) for the reports that take one. */
  month: string | null;
  /** The client the report is about, for a per-client report. */
  clientId: string | null;
  filters: Record<string, unknown>;
  t: Translate;
  /**
   * The language the document is written in — the same one `t` resolves — so
   * numbers and money read in it too, rather than in the server's own locale.
   */
  locale: SupportedLocale;
  timeZone?: string;
}

/** Why a report would not run, in the form the send handler records and localizes. */
export interface ReportRunRefusal {
  /** The message the action produced, for the run log. */
  reason: string;
  /** The catalogue key the action attached, when it had one. */
  messageKey?: string;
  messageParams?: Record<string, string | number>;
}

export type ReportRunResult =
  | { ok: true; document: ReportDocument }
  | ({ ok: false } & ReportRunRefusal);

export interface SchedulableReportRunner {
  reportId: string;
  run(context: ReportRunContext): Promise<ReportRunResult>;
}

/** The range argument the helpdesk actions take: a custom window, else 30 days. */
function rangeInput(context: ReportRunContext): ReportRangeInput {
  return context.range ?? 30;
}

function emptyText(t: Translate): string {
  return t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
}

function notAvailable(t: Translate): string {
  return t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
}

/** Pseudo-locales use English number rules, just like the currency formatter. */
function documentLocale(locale: SupportedLocale): string {
  return locale === 'xx' || locale === 'yy' ? 'en' : locale;
}

function hours(value: number, locale: SupportedLocale): string {
  return new Intl.NumberFormat(documentLocale(locale), {
    style: 'unit', unit: 'hour', unitDisplay: 'short', maximumFractionDigits: 2,
  }).format(value);
}

function optionalHours(value: number | null, fallback: string, locale: SupportedLocale): string {
  return value === null ? fallback : hours(Math.round(value * 10) / 10, locale);
}

function percent(value: number | null, fallback: string, locale: SupportedLocale): string {
  return value === null ? fallback : new Intl.NumberFormat(documentLocale(locale), {
    style: 'percent', maximumFractionDigits: 2,
  }).format(value / 100);
}

function minutes(value: number | null, fallback: string, locale: SupportedLocale): string {
  if (value === null) return fallback;
  const format = new Intl.NumberFormat(documentLocale(locale), {
    style: 'unit', unit: 'minute', unitDisplay: 'short',
  });
  const rounded = Math.round(value);
  if (rounded < 60) return format.format(rounded);
  const whole = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest > 0 ? `${hours(whole, locale)} ${format.format(rest)}` : hours(whole, locale);
}

/** Only fixed action labels are translated; customer-defined labels stay intact. */
const AGING_LABEL_KEYS: Record<string, string> = {
  'Under 2 days': 'reportsPage.metrics.under2Days',
  '2 to 7 days': 'reportsPage.metrics.days2To7',
  '8 to 30 days': 'reportsPage.metrics.days8To30',
  'Over 30 days': 'reportsPage.metrics.over30Days',
  'Awaiting customer': 'reportsPage.metrics.awaitingCustomer',
  'Awaiting internal': 'reportsPage.metrics.awaitingInternal',
  'No response state': 'reportsPage.metrics.noResponseState',
};

function agingBuckets(buckets: Array<{ label: string; count: number }>, t: Translate) {
  return buckets.map((bucket) => ({
    ...bucket,
    label: AGING_LABEL_KEYS[bucket.label]
      ? t(AGING_LABEL_KEYS[bucket.label], { defaultValue: bucket.label })
      : bucket.label,
  }));
}

/** The "label / count" tables the hub draws as bar charts. */
function bucketTable(
  title: string,
  buckets: Array<{ label: string; labelKey?: string; count: number }>,
  t: Translate,
): ReportTable {
  return {
    title,
    columns: [
      t('reportsPage.table.label', { defaultValue: 'Label' }),
      t('reportsPage.table.count', { defaultValue: 'Count' }),
    ],
    rows: buckets.map((bucket) => [reportBucketLabel(bucket, t), bucket.count]),
    emptyMessage: emptyText(t),
  };
}

/** A roster-limited document describes the owner's scope, not the recipient's. */
function rosterNotes(scope: string | undefined, t: Translate): string[] {
  if (scope === 'self') return [t('scheduledReports.rosterScope.self', {
    defaultValue: 'This report covers only the schedule owner’s work.',
  })];
  if (scope === 'managed') return [t('scheduledReports.rosterScope.managed', {
    defaultValue: 'This report covers the schedule owner and the people they manage.',
  })];
  return [];
}

const RUNNERS: Record<NativeReportId, Pick<SchedulableReportRunner, 'run'>> = {
  'ticket-workload': {
    async run(context) {
      const data = await getTicketWorkloadReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as Awaited<ReturnType<typeof getTicketWorkloadReport>> & { summary: any };
      const { t } = context;
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('ticket-workload', context),
          metrics: [
            { label: t('reportsPage.metrics.created', { defaultValue: 'Created' }), value: report.summary.created },
            { label: t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), value: report.summary.closed },
            { label: t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), value: report.summary.open },
            { label: t('reportsPage.metrics.awaitingCustomer', { defaultValue: 'Awaiting customer' }), value: report.summary.awaitingCustomer },
            { label: t('reportsPage.metrics.awaitingInternal', { defaultValue: 'Awaiting internal' }), value: report.summary.awaitingInternal },
          ],
          tables: [
            bucketTable(t('reportsPage.sections.openByStatus', { defaultValue: 'Open by status' }), (report as any).byStatus, t),
            bucketTable(t('reportsPage.sections.openByPriority', { defaultValue: 'Open by priority' }), (report as any).byPriority, t),
            bucketTable(t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' }), (report as any).byAssignee, t),
          ],
        },
      };
    },
  },
  'ticket-aging': {
    async run(context) {
      const data = await getTicketAgingReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('ticket-aging', context),
          notes: [t('reportsPage.dateRange.agingSnapshotNote', {
            defaultValue: 'Counts and age groups show tickets open right now. The date range only filters the oldest open tickets list.',
          })],
          metrics: [
            { label: t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), value: report.summary.open },
            { label: t('reportsPage.metrics.under2Days', { defaultValue: 'Under 2 days' }), value: report.summary.under2Days },
            { label: t('reportsPage.metrics.days2To7', { defaultValue: '2 to 7 days' }), value: report.summary.days2To7 },
            { label: t('reportsPage.metrics.days8To30', { defaultValue: '8 to 30 days' }), value: report.summary.days8To30 },
            { label: t('reportsPage.metrics.over30Days', { defaultValue: 'Over 30 days' }), value: report.summary.over30Days },
          ],
          tables: [
            bucketTable(t('reportsPage.sections.ageDistribution', { defaultValue: 'Age distribution' }), agingBuckets(report.byAge, t), t),
            bucketTable(t('reportsPage.sections.responseOwnership', { defaultValue: 'Response ownership' }), agingBuckets(report.byResponseState, t), t),
            {
              title: t('reportsPage.sections.oldestOpenTickets', { defaultValue: 'Oldest open tickets' }),
              columns: [
                t('reportsPage.table.ticket', { defaultValue: 'Ticket' }),
                t('reportsPage.table.title', { defaultValue: 'Title' }),
                t('reportsPage.table.client', { defaultValue: 'Client' }),
                t('reportsPage.table.age', { defaultValue: 'Age' }),
              ],
              rows: report.oldestOpenTickets.map((row: any) => [row.ticketNumber, row.title, row.clientName, row.ageDays]),
              emptyMessage: t('reportsPage.empty.noOpenTicketsInRange', { defaultValue: 'No open tickets in this range.' }),
            },
          ],
        },
      };
    },
  },
  'email-channel-health': {
    async run(context) {
      const data = await getEmailChannelHealthReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      const na = notAvailable(t);
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('email-channel-health', context),
          metrics: [
            { label: t('reportsPage.metrics.activeChannels', { defaultValue: 'Active channels' }), value: report.summary.activeChannels },
            { label: t('reportsPage.metrics.healthyChannels', { defaultValue: 'Healthy channels' }), value: report.summary.healthyChannels },
            { label: t('reportsPage.metrics.emailsProcessed', { defaultValue: 'Emails processed' }), value: report.summary.processedEmails },
            { label: t('reportsPage.metrics.ticketsFromEmail', { defaultValue: 'Tickets from email' }), value: report.summary.ticketsCreated ?? na },
            { label: t('reportsPage.metrics.failedEmails', { defaultValue: 'Failed emails' }), value: report.summary.failedEmails },
          ],
          tables: [
            bucketTable(t('msp/reports:reportsPage.sections.emailProcessingStatus', { defaultValue: 'Processing status' }), report.byStatus.map((bucket: any) => ({ ...bucket, label: t(`reportsPage.statusValues.${bucket.label}`, { defaultValue: bucket.label }) })), t),
            {
              title: t('reportsPage.sections.emailChannels', { defaultValue: 'Email channels' }),
              columns: [
                t('reportsPage.table.channel', { defaultValue: 'Channel' }),
                t('reportsPage.table.status', { defaultValue: 'Status' }),
                t('reportsPage.table.processed', { defaultValue: 'Processed' }),
                t('reportsPage.table.tickets', { defaultValue: 'Tickets' }),
                t('reportsPage.table.failed', { defaultValue: 'Failed' }),
                t('reportsPage.table.avgEmailToTicket', { defaultValue: 'Avg. email to ticket' }),
              ],
              rows: report.channels.map((channel: any) => [
                channel.mailbox,
                t(`reportsPage.statusValues.${channel.status}`, { defaultValue: channel.status }),
                channel.processedEmails,
                channel.ticketsCreated ?? na,
                channel.failedEmails,
                minutes(channel.avgTicketCreationMinutes, na, context.locale),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  'time-utilization': {
    async run(context) {
      const data = await getTimeUtilizationReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('time-utilization', context),
          notes: rosterNotes(report.rosterScope, t),
          metrics: [
            { label: t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), value: hours(report.summary.totalHours, context.locale) },
            { label: t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' }), value: hours(report.summary.billableHours, context.locale) },
            { label: t('reportsPage.metrics.nonBillableHours', { defaultValue: 'Non-billable hours' }), value: hours(report.summary.nonBillableHours, context.locale) },
            { label: t('reportsPage.metrics.billablePercent', { defaultValue: 'Billable %' }), value: percent(report.summary.billablePercent, notAvailable(t), context.locale) },
            { label: t('reportsPage.metrics.timeEntries', { defaultValue: 'Time entries' }), value: report.summary.entries },
          ],
          tables: [
            {
              title: t('reportsPage.sections.timeByUser', { defaultValue: 'Time by user' }),
              columns: [
                t('reportsPage.table.user', { defaultValue: 'User' }),
                t('reportsPage.table.totalHours', { defaultValue: 'Total hours' }),
                t('reportsPage.table.billableHours', { defaultValue: 'Billable hours' }),
                t('reportsPage.table.entries', { defaultValue: 'Entries' }),
              ],
              rows: report.byUser.map((row: any) => [reportPersonName(row, t), hours(row.totalHours, context.locale), hours(row.billableHours, context.locale), row.entries]),
              emptyMessage: emptyText(t),
            },
            bucketTable(t('reportsPage.sections.billableHoursByService', { defaultValue: 'Billable hours by service' }), report.byService, t),
            bucketTable(t('reportsPage.sections.entriesByWorkType', { defaultValue: 'Entries by work type' }), report.byWorkType, t),
          ],
        },
      };
    },
  },
  'team-performance': {
    async run(context) {
      const data = await getTeamPerformanceReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      const na = notAvailable(t);
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('team-performance', context),
          notes: rosterNotes(report.rosterScope, t),
          metrics: [
            { label: t('reportsPage.metrics.created', { defaultValue: 'Created' }), value: report.summary.createdTickets },
            { label: t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), value: report.summary.closedTickets },
            { label: t('reportsPage.metrics.openAssigned', { defaultValue: 'Open assigned' }), value: report.summary.openAssignedTickets },
            { label: t('reportsPage.metrics.activeAssignees', { defaultValue: 'Active assignees' }), value: report.summary.activeAssignees },
            { label: t('reportsPage.metrics.avgResolutionTime', { defaultValue: 'Avg. resolution time' }), value: optionalHours(report.summary.avgResolutionHours, na, context.locale) },
          ],
          tables: [
            {
              title: t('reportsPage.sections.performanceByAssignee', { defaultValue: 'Performance by assignee' }),
              columns: [
                t('reportsPage.table.assignee', { defaultValue: 'Assignee' }),
                t('reportsPage.table.created', { defaultValue: 'Created' }),
                t('reportsPage.table.closed', { defaultValue: 'Closed' }),
                t('reportsPage.table.open', { defaultValue: 'Open' }),
                t('reportsPage.table.avgResolution', { defaultValue: 'Avg. resolution' }),
              ],
              rows: report.byAssignee.map((row: any) => [
                reportPersonName(row, t),
                row.createdTickets,
                row.closedTickets,
                row.openTickets,
                optionalHours(row.avgResolutionHours, na, context.locale),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  'employee-utilization': {
    async run(context) {
      const data = await getEmployeeUtilizationReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      const na = notAvailable(t);
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('employee-utilization', context),
          notes: [
            ...rosterNotes(report.rosterScope, t),
            ...(report.byUser.some((row: any) => row.capacitySource === 'weekly')
              ? ['* ' + t('reportsPage.table.capacityEstimated', { defaultValue: 'Estimated from weekly capacity; no working hours set.' })]
              : []),
          ],
          metrics: [
            { label: t('reportsPage.metrics.activeUsers', { defaultValue: 'Active users' }), value: report.summary.activeUsers },
            { label: t('reportsPage.metrics.workedHours', { defaultValue: 'Worked hours' }), value: hours(report.summary.totalWorkedHours, context.locale) },
            { label: t('reportsPage.metrics.capacityHours', { defaultValue: 'Capacity hours' }), value: hours(report.summary.totalCapacityHours, context.locale) },
            { label: t('reportsPage.metrics.utilization', { defaultValue: 'Utilization' }), value: percent(report.summary.overallUtilizationPercent, na, context.locale) },
            { label: t('msp/reports:reportsPage.metrics.usersWithoutCapacity', { defaultValue: 'Missing capacity' }), value: report.summary.usersWithoutCapacity },
          ],
          tables: [
            {
              title: t('reportsPage.sections.utilizationByUser', { defaultValue: 'Utilization by user' }),
              columns: [
                t('reportsPage.table.user', { defaultValue: 'User' }),
                t('reportsPage.table.workedHours', { defaultValue: 'Worked hours' }),
                t('reportsPage.table.billableHours', { defaultValue: 'Billable hours' }),
                t('reportsPage.table.capacityHours', { defaultValue: 'Capacity hours' }),
                t('reportsPage.table.utilization', { defaultValue: 'Utilization' }),
              ],
              rows: report.byUser.map((row: any) => [
                reportPersonName(row, t),
                hours(row.workedHours, context.locale),
                hours(row.billableHours, context.locale),
                (row.capacityHours === null ? na : hours(row.capacityHours, context.locale)) +
                  (row.capacitySource === 'weekly' ? ' *' : ''),
                percent(row.utilizationPercent, na, context.locale),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  'project-hours': {
    async run(context) {
      const data = await getProjectHoursReport();
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      const na = notAvailable(t);
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('project-hours', context),
          metrics: [
            { label: t('reportsPage.metrics.activeProjects', { defaultValue: 'Active projects' }), value: report.summary.projects },
            { label: t('reportsPage.metrics.budgetedHours', { defaultValue: 'Budgeted hours' }), value: hours(report.summary.budgetedHours, context.locale) },
            { label: t('reportsPage.metrics.estimatedHours', { defaultValue: 'Estimated hours' }), value: hours(report.summary.estimatedHours, context.locale) },
            { label: t('reportsPage.metrics.actualHours', { defaultValue: 'Actual hours' }), value: hours(report.summary.actualHours, context.locale) },
            { label: t('reportsPage.metrics.projectsOverEstimate', { defaultValue: 'Over estimate' }), value: report.summary.projectsOverEstimate },
            { label: t('reportsPage.metrics.projectsOverBudget', { defaultValue: 'Over budget' }), value: report.summary.projectsOverBudget },
          ],
          tables: [
            {
              title: t('reportsPage.sections.hoursByProject', { defaultValue: 'Hours by project' }),
              columns: [
                t('reportsPage.table.project', { defaultValue: 'Project' }),
                t('reportsPage.table.client', { defaultValue: 'Client' }),
                t('reportsPage.table.budgetedHours', { defaultValue: 'Budgeted' }),
                t('msp/reports:reportsPage.table.estimatedHours', { defaultValue: 'Estimated' }),
                t('msp/reports:reportsPage.table.actualHours', { defaultValue: 'Actual' }),
                t('reportsPage.table.variance', { defaultValue: 'Variance' }),
                t('reportsPage.table.estimateUsed', { defaultValue: 'Estimate used' }),
                t('reportsPage.table.openTasks', { defaultValue: 'Open tasks' }),
                t('reportsPage.table.closedTasks', { defaultValue: 'Closed tasks' }),
              ],
              rows: report.projects.map((row: any) => [
                row.projectName,
                row.clientName,
                hours(row.budgetedHours, context.locale),
                hours(row.estimatedHours, context.locale),
                hours(row.actualHours, context.locale),
                hours(row.varianceHours, context.locale),
                percent(row.percentUsed, na, context.locale),
                row.openTasks,
                row.closedTasks,
              ]),
              emptyMessage: emptyText(t),
            },
            {
              title: t('reportsPage.sections.largestTaskOverruns', { defaultValue: 'Largest task overruns' }),
              columns: [
                t('reportsPage.table.task', { defaultValue: 'Task' }),
                t('reportsPage.table.project', { defaultValue: 'Project' }),
                t('reportsPage.table.phase', { defaultValue: 'Phase' }),
                t('msp/reports:reportsPage.table.estimatedHours', { defaultValue: 'Estimated' }),
                t('msp/reports:reportsPage.table.actualHours', { defaultValue: 'Actual' }),
                t('reportsPage.table.variance', { defaultValue: 'Variance' }),
              ],
              rows: report.topOverruns.map((row: any) => [
                row.taskName,
                row.projectName,
                row.phaseName,
                hours(row.estimatedHours, context.locale),
                hours(row.actualHours, context.locale),
                hours(row.varianceHours, context.locale),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  'deferred-revenue': {
    async run(context) {
      if (!context.month) return { ok: false, reason: 'Deferred revenue needs a month' };
      const data = await getDeferredRevenueReport({ month: context.month });
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      // Minor units are the report's own storage. Formatted through the same
      // seam the on-screen report uses, in the document's own language, so a
      // German document does not print English decimal points: the currency's
      // own exponent decides the digits (JPY has none).
      const money = (value: number, currency: string) =>
        formatCurrencyFromMinorUnits(value, context.locale, currency);
      const tables: ReportTable[] = report.sections.map((section: any) => ({
        title: t('scheduledReports.deferredRevenue.currencySection', {
          defaultValue: 'Rollforward ({{currency}})',
          currency: section.currencyCode,
        }),
        columns: [
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('deferredRevenue.table.opening', { defaultValue: 'Opening' }),
          t('deferredRevenue.table.issued', { defaultValue: 'Issued' }),
          t('deferredRevenue.table.applied', { defaultValue: 'Applied' }),
          t('deferredRevenue.table.expired', { defaultValue: 'Expired' }),
          t('deferredRevenue.table.adjustments', { defaultValue: 'Adj.' }),
          t('deferredRevenue.table.closing', { defaultValue: 'Closing' }),
        ],
        rows: section.clients.map((client: any) => [
          client.clientName,
          money(client.total.opening, section.currencyCode),
          money(client.total.issued, section.currencyCode),
          money(client.total.applied, section.currencyCode),
          money(client.total.expired, section.currencyCode),
          money(client.total.adjustments, section.currencyCode),
          money(client.total.closing, section.currencyCode),
        ]),
        emptyMessage: emptyText(t),
      }));
      return {
        ok: true,
        document: {
          ...reportDocumentHeader('deferred-revenue', context),
          metrics: report.sections.map((section: any) => ({
            label: t('scheduledReports.deferredRevenue.closingBalance', {
              defaultValue: 'Closing ({{currency}})',
              currency: section.currencyCode,
            }),
            value: money(section.totals.total.closing, section.currencyCode),
          })),
          tables,
          notes: report.notes.map((note: string) => t(
            note.startsWith('Bucket periods') ? 'scheduledReports.deferredRevenue.spanningPeriods'
              : 'scheduledReports.deferredRevenue.missingLinkage',
            { defaultValue: note },
          )),
        },
      };
    },
  },
};

const RUNNERS_BY_ID = new Map<string, SchedulableReportRunner>(
  Object.entries(RUNNERS).map(([reportId, runner]) => [reportId, { reportId, run: runner.run }]),
);

type HostedRunner = (id: HostedReportId, context: ReportRunContext) => Promise<ReportRunResult>;

export function findReportRunner(reportId: string, hosted?: HostedRunner): SchedulableReportRunner | undefined {
  const runner = RUNNERS_BY_ID.get(reportId);
  if (runner) return runner;
  if (!hosted || !isHostedDelivery(reportId)) return undefined;
  return { reportId, run: (context) => hosted(reportId, context) };
}

export function listReportRunnerIds(hosted?: HostedRunner): string[] {
  return SCHEDULABLE_REPORTS.map((report) => report.reportId).filter(id => findReportRunner(id, hosted));
}
