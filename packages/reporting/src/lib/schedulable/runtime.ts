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
import {
  getActionErrorMessageKey,
  getActionErrorMessageParams,
  isActionMessageError,
  isActionPermissionError,
  isActionResultError,
} from '@alga-psa/ui/lib/errorHandling';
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
import { findSchedulableReport, type SchedulableReportMeta } from './catalog';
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

/**
 * A refusal returned by one of the report actions, or null when the payload is a
 * report.
 *
 * The report actions answer in the repo's returned-payload shapes —
 * `{ actionError }` and `{ permissionError }` (a `ReportingActionError`), plus
 * the older `{ success: false, error }` channel — never a bare success flag.
 * Reading the wrong shape here is not a cosmetic miss: the refusal payload would
 * be used as report data and the first field access would throw
 * "Cannot read properties of undefined", which is what the owner would then see
 * as their last error instead of the real reason.
 *
 * `withAuth` has already localized the message and resolved its params by the
 * time a payload reaches here, so the key is carried on only so the handler can
 * re-translate it into the tenant's own language.
 */
export function reportActionRefusal(value: unknown): ReportRunRefusal | null {
  const reason = isActionPermissionError(value)
    ? value.permissionError
    : isActionMessageError(value)
      ? value.actionError
      : isActionResultError(value)
        ? value.error
        : null;
  if (reason === null) return null;

  const messageKey = getActionErrorMessageKey(value);
  const params = getActionErrorMessageParams(value);
  const messageParams = params
    ? Object.fromEntries(
        Object.entries(params).filter(
          ([, param]) => typeof param === 'string' || typeof param === 'number',
        ) as Array<[string, string | number]>,
      )
    : undefined;
  return {
    reason,
    ...(messageKey ? { messageKey } : {}),
    ...(messageParams && Object.keys(messageParams).length > 0 ? { messageParams } : {}),
  };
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

function hours(value: number): string {
  return `${value}h`;
}

function optionalHours(value: number | null, fallback: string): string {
  return value === null ? fallback : hours(Math.round(value * 10) / 10);
}

function percent(value: number | null, fallback: string): string {
  return value === null ? fallback : `${value}%`;
}

function minutes(value: number | null, fallback: string): string {
  if (value === null) return fallback;
  if (value < 60) return `${Math.round(value)}m`;
  const whole = Math.floor(value / 60);
  const rest = Math.round(value % 60);
  return rest > 0 ? `${whole}h ${rest}m` : `${whole}h`;
}

/** The "label / count" tables the hub draws as bar charts. */
function bucketTable(
  title: string,
  buckets: Array<{ label: string; count: number }>,
  t: Translate,
): ReportTable {
  return {
    title,
    columns: [
      t('reportsPage.table.label', { defaultValue: 'Label' }),
      t('reportsPage.table.count', { defaultValue: 'Count' }),
    ],
    rows: buckets.map((bucket) => [bucket.label, bucket.count]),
    emptyMessage: emptyText(t),
  };
}

function titleOf(report: SchedulableReportMeta, t: Translate): string {
  return t(report.titleKey, { defaultValue: report.titleDefault });
}

/** The window line under the title, matching the hub's own subtitle. */
export function describeWindow(context: ReportRunContext, report: SchedulableReportMeta): string {
  if (context.month) {
    return context.t('scheduledReports.window.month', { defaultValue: 'Month {{month}}', month: context.month });
  }
  if (!context.range) {
    return context.t('reportsPage.dateRange.allActiveProjects', {
      defaultValue: 'All active projects, life-to-date',
    });
  }
  return context.t('reportsPage.dateRange.customRange', {
    defaultValue: '{{start}} to {{end}}',
    start: context.range.from,
    end: context.range.to,
  });
}

function header(reportId: string, context: ReportRunContext): { title: string; subtitle: string } {
  const report = findSchedulableReport(reportId)!;
  return { title: titleOf(report, context.t), subtitle: describeWindow(context, report) };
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

const RUNNERS: SchedulableReportRunner[] = [
  {
    reportId: 'ticket-workload',
    async run(context) {
      const data = await getTicketWorkloadReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as Awaited<ReturnType<typeof getTicketWorkloadReport>> & { summary: any };
      const { t } = context;
      return {
        ok: true,
        document: {
          ...header('ticket-workload', context),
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
  {
    reportId: 'ticket-aging',
    async run(context) {
      const data = await getTicketAgingReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      return {
        ok: true,
        document: {
          ...header('ticket-aging', context),
          metrics: [
            { label: t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), value: report.summary.open },
            { label: t('reportsPage.metrics.under2Days', { defaultValue: 'Under 2 days' }), value: report.summary.under2Days },
            { label: t('reportsPage.metrics.days2To7', { defaultValue: '2 to 7 days' }), value: report.summary.days2To7 },
            { label: t('reportsPage.metrics.days8To30', { defaultValue: '8 to 30 days' }), value: report.summary.days8To30 },
            { label: t('reportsPage.metrics.over30Days', { defaultValue: 'Over 30 days' }), value: report.summary.over30Days },
          ],
          tables: [
            bucketTable(t('reportsPage.sections.ageDistribution', { defaultValue: 'Age distribution' }), report.byAge, t),
            bucketTable(t('reportsPage.sections.responseOwnership', { defaultValue: 'Response ownership' }), report.byResponseState, t),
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
  {
    reportId: 'email-channel-health',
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
          ...header('email-channel-health', context),
          metrics: [
            { label: t('reportsPage.metrics.activeChannels', { defaultValue: 'Active channels' }), value: report.summary.activeChannels },
            { label: t('reportsPage.metrics.healthyChannels', { defaultValue: 'Healthy channels' }), value: report.summary.healthyChannels },
            { label: t('reportsPage.metrics.emailsProcessed', { defaultValue: 'Emails processed' }), value: report.summary.processedEmails },
            { label: t('reportsPage.metrics.ticketsFromEmail', { defaultValue: 'Tickets from email' }), value: report.summary.ticketsCreated },
            { label: t('reportsPage.metrics.failedEmails', { defaultValue: 'Failed emails' }), value: report.summary.failedEmails },
          ],
          tables: [
            bucketTable(t('reportsPage.sections.emailProcessingStatus', { defaultValue: 'Email processing status' }), report.byStatus, t),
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
                channel.status,
                channel.processedEmails,
                channel.ticketsCreated,
                channel.failedEmails,
                minutes(channel.avgTicketCreationMinutes, na),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  {
    reportId: 'time-utilization',
    async run(context) {
      const data = await getTimeUtilizationReport(rangeInput(context));
      const refusal = reportActionRefusal(data);
      if (refusal) return { ok: false, ...refusal };
      const report = data as any;
      const { t } = context;
      return {
        ok: true,
        document: {
          ...header('time-utilization', context),
          notes: rosterNotes(report.rosterScope, t),
          metrics: [
            { label: t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), value: hours(report.summary.totalHours) },
            { label: t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' }), value: hours(report.summary.billableHours) },
            { label: t('reportsPage.metrics.nonBillableHours', { defaultValue: 'Non-billable hours' }), value: hours(report.summary.nonBillableHours) },
            { label: t('reportsPage.metrics.billablePercent', { defaultValue: 'Billable %' }), value: `${report.summary.billablePercent}%` },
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
              rows: report.byUser.map((row: any) => [row.name, hours(row.totalHours), hours(row.billableHours), row.entries]),
              emptyMessage: emptyText(t),
            },
            bucketTable(t('reportsPage.sections.billableHoursByService', { defaultValue: 'Billable hours by service' }), report.byService, t),
            bucketTable(t('reportsPage.sections.entriesByWorkType', { defaultValue: 'Entries by work type' }), report.byWorkType, t),
          ],
        },
      };
    },
  },
  {
    reportId: 'team-performance',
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
          ...header('team-performance', context),
          notes: rosterNotes(report.rosterScope, t),
          metrics: [
            { label: t('reportsPage.metrics.created', { defaultValue: 'Created' }), value: report.summary.createdTickets },
            { label: t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), value: report.summary.closedTickets },
            { label: t('reportsPage.metrics.openAssigned', { defaultValue: 'Open assigned' }), value: report.summary.openAssignedTickets },
            { label: t('reportsPage.metrics.activeAssignees', { defaultValue: 'Active assignees' }), value: report.summary.activeAssignees },
            { label: t('reportsPage.metrics.avgResolutionTime', { defaultValue: 'Avg. resolution time' }), value: optionalHours(report.summary.avgResolutionHours, na) },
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
                row.name,
                row.createdTickets,
                row.closedTickets,
                row.openTickets,
                optionalHours(row.avgResolutionHours, na),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  {
    reportId: 'employee-utilization',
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
          ...header('employee-utilization', context),
          notes: rosterNotes(report.rosterScope, t),
          metrics: [
            { label: t('reportsPage.metrics.activeUsers', { defaultValue: 'Active users' }), value: report.summary.activeUsers },
            { label: t('reportsPage.metrics.workedHours', { defaultValue: 'Worked hours' }), value: hours(report.summary.totalWorkedHours) },
            { label: t('reportsPage.metrics.capacityHours', { defaultValue: 'Capacity hours' }), value: hours(report.summary.totalCapacityHours) },
            { label: t('reportsPage.metrics.utilization', { defaultValue: 'Utilization' }), value: percent(report.summary.overallUtilizationPercent, na) },
            { label: t('reportsPage.metrics.usersWithoutCapacity', { defaultValue: 'Without capacity' }), value: report.summary.usersWithoutCapacity },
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
                row.name,
                hours(row.workedHours),
                hours(row.billableHours),
                row.capacityHours === null ? na : hours(row.capacityHours),
                percent(row.utilizationPercent, na),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  {
    reportId: 'project-hours',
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
          ...header('project-hours', context),
          metrics: [
            { label: t('reportsPage.metrics.activeProjects', { defaultValue: 'Active projects' }), value: report.summary.projects },
            { label: t('reportsPage.metrics.budgetedHours', { defaultValue: 'Budgeted hours' }), value: hours(report.summary.budgetedHours) },
            { label: t('reportsPage.metrics.estimatedHours', { defaultValue: 'Estimated hours' }), value: hours(report.summary.estimatedHours) },
            { label: t('reportsPage.metrics.actualHours', { defaultValue: 'Actual hours' }), value: hours(report.summary.actualHours) },
            { label: t('reportsPage.metrics.projectsOverEstimate', { defaultValue: 'Over estimate' }), value: report.summary.projectsOverEstimate },
          ],
          tables: [
            {
              title: t('reportsPage.sections.hoursByProject', { defaultValue: 'Hours by project' }),
              columns: [
                t('reportsPage.table.project', { defaultValue: 'Project' }),
                t('reportsPage.table.client', { defaultValue: 'Client' }),
                t('reportsPage.table.estimatedHours', { defaultValue: 'Estimated hours' }),
                t('reportsPage.table.actualHours', { defaultValue: 'Actual hours' }),
                t('reportsPage.table.variance', { defaultValue: 'Variance' }),
                t('reportsPage.table.estimateUsed', { defaultValue: 'Estimate used' }),
              ],
              rows: report.projects.map((row: any) => [
                row.projectName,
                row.clientName,
                hours(row.estimatedHours),
                hours(row.actualHours),
                hours(row.varianceHours),
                percent(row.percentUsed, na),
              ]),
              emptyMessage: emptyText(t),
            },
            {
              title: t('reportsPage.sections.largestTaskOverruns', { defaultValue: 'Largest task overruns' }),
              columns: [
                t('reportsPage.table.task', { defaultValue: 'Task' }),
                t('reportsPage.table.project', { defaultValue: 'Project' }),
                t('reportsPage.table.estimatedHours', { defaultValue: 'Estimated hours' }),
                t('reportsPage.table.actualHours', { defaultValue: 'Actual hours' }),
                t('reportsPage.table.variance', { defaultValue: 'Variance' }),
              ],
              rows: report.topOverruns.map((row: any) => [
                row.taskName,
                row.projectName,
                hours(row.estimatedHours),
                hours(row.actualHours),
                hours(row.varianceHours),
              ]),
              emptyMessage: emptyText(t),
            },
          ],
        },
      };
    },
  },
  {
    reportId: 'deferred-revenue',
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
          ...header('deferred-revenue', context),
          metrics: report.sections.map((section: any) => ({
            label: t('scheduledReports.deferredRevenue.closingBalance', {
              defaultValue: 'Closing ({{currency}})',
              currency: section.currencyCode,
            }),
            value: money(section.totals.total.closing, section.currencyCode),
          })),
          tables,
          notes: report.notes,
        },
      };
    },
  },
];

const RUNNERS_BY_ID = new Map(RUNNERS.map((runner) => [runner.reportId, runner]));

export function findReportRunner(reportId: string): SchedulableReportRunner | undefined {
  return RUNNERS_BY_ID.get(reportId);
}

export function listReportRunnerIds(): string[] {
  return RUNNERS.map((runner) => runner.reportId);
}
