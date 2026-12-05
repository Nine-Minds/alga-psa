/**
 * The catalog of reports a schedule may name.
 *
 * Declaration only: a report becomes schedulable by adding a row here plus a
 * runner in `runtime.ts`. The scheduler, the access rule, the dialog and the
 * send handler all read these rows, so none of them has to learn about a new
 * report — the per-client service summary (Mission Control card b0b0cae0)
 * lands as one entry, not as a scheduler change.
 *
 * Kept free of server-only imports: the schedule dialog renders from the same
 * rows the job runs from, so the two can never disagree about which report is
 * per-client, financial or shareable with a client's own contacts.
 */
import type { ProductCode, TenantTier } from '@alga-psa/types';
import { RELATIVE_RANGE_TOKENS, type RelativeRangeToken } from '../../actions/relativeRange';

export type SchedulableReportCategory = 'helpdesk' | 'operations' | 'billing';

export interface SchedulableReportMeta {
  /** Matches the hub catalog id in Reports.tsx. */
  reportId: string;
  titleKey: string;
  titleDefault: string;
  category: SchedulableReportCategory;
  /**
   * Money. A financial report is never emailed to a client contact, whatever
   * else it declares — the check is independent of `clientShareable` so a
   * future opt-in cannot quietly unlock one.
   */
  financial: boolean;
  /**
   * The report may be mailed to contacts of the client it is about. Opt-in, and
   * only meaningful together with `perClient`: a tenant-wide report has no
   * client it is "about", so there is no contact set it could be safe for.
   */
  clientShareable: boolean;
  /** The report is scoped to one client, which the schedule must name. */
  perClient: boolean;
  /** Products whose tenants may schedule it, mirroring the hub catalog. */
  products: readonly ProductCode[];
  /** Tier floor, mirroring the hub catalog. */
  minimumTier: TenantTier;
  /** RBAC the owner (and every internal recipient) must hold, as `resource:action`. */
  requiredPermissions: readonly string[];
  /** Relative windows this report accepts; empty when it takes no window at all. */
  rangeTokens: readonly RelativeRangeToken[];
  /** The report takes a calendar month rather than a day window. */
  monthly?: boolean;
}

/** Every current report reads reports:read and nothing else, as its action does today. */
const READ_ONLY: readonly string[] = ['reports:read'];

const DAY_RANGES = RELATIVE_RANGE_TOKENS;
/** A monthly rollforward only makes sense for whole or running months. */
const MONTH_RANGES: readonly RelativeRangeToken[] = ['previousMonth', 'monthToDate'];

/**
 * clientShareable is `false` on every row below, deliberately:
 *   - team-performance, employee-utilization, time-utilization and
 *     email-channel-health are internal-operational — staff throughput and
 *     mailbox health are not a customer's business;
 *   - deferred-revenue is financial, so it is categorically excluded;
 *   - the rest are tenant-wide, so there is no one client they are "about".
 * The first opt-in will be the per-client service summary.
 */
export const SCHEDULABLE_REPORTS: readonly SchedulableReportMeta[] = [
  {
    reportId: 'ticket-workload',
    titleKey: 'reportsPage.reportCatalog.ticketWorkload.title',
    titleDefault: 'Ticket Workload',
    category: 'helpdesk',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa', 'algadesk'],
    minimumTier: 'solo',
    requiredPermissions: READ_ONLY,
    rangeTokens: DAY_RANGES,
  },
  {
    reportId: 'ticket-aging',
    titleKey: 'reportsPage.reportCatalog.ticketAging.title',
    titleDefault: 'Ticket Aging',
    category: 'helpdesk',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa', 'algadesk'],
    minimumTier: 'solo',
    requiredPermissions: READ_ONLY,
    rangeTokens: DAY_RANGES,
  },
  {
    reportId: 'email-channel-health',
    titleKey: 'reportsPage.reportCatalog.emailChannelHealth.title',
    titleDefault: 'Email Channel Health',
    category: 'helpdesk',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa', 'algadesk'],
    minimumTier: 'solo',
    requiredPermissions: READ_ONLY,
    rangeTokens: DAY_RANGES,
  },
  {
    reportId: 'time-utilization',
    titleKey: 'reportsPage.reportCatalog.timeUtilization.title',
    titleDefault: 'Time Utilization',
    category: 'operations',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa'],
    minimumTier: 'solo',
    requiredPermissions: READ_ONLY,
    rangeTokens: DAY_RANGES,
  },
  {
    reportId: 'team-performance',
    titleKey: 'reportsPage.reportCatalog.teamPerformance.title',
    titleDefault: 'Team Performance',
    category: 'operations',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: READ_ONLY,
    rangeTokens: DAY_RANGES,
  },
  {
    reportId: 'employee-utilization',
    titleKey: 'reportsPage.reportCatalog.employeeUtilization.title',
    titleDefault: 'Employee Utilization',
    category: 'operations',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: READ_ONLY,
    rangeTokens: DAY_RANGES,
  },
  {
    reportId: 'project-hours',
    titleKey: 'reportsPage.reportCatalog.projectHours.title',
    titleDefault: 'Project Hours vs Estimates',
    category: 'operations',
    financial: false,
    clientShareable: false,
    perClient: false,
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: READ_ONLY,
    // Project hours are life-to-date against the estimate: no window narrows them.
    rangeTokens: [],
  },
  {
    reportId: 'deferred-revenue',
    titleKey: 'reportsPage.reportCatalog.deferredRevenue.title',
    titleDefault: 'Deferred Revenue',
    category: 'billing',
    financial: true,
    clientShareable: false,
    perClient: false,
    products: ['psa'],
    minimumTier: 'pro',
    requiredPermissions: READ_ONLY,
    rangeTokens: MONTH_RANGES,
    monthly: true,
  },
];

const BY_ID = new Map(SCHEDULABLE_REPORTS.map((report) => [report.reportId, report]));

export function findSchedulableReport(reportId: string): SchedulableReportMeta | undefined {
  return BY_ID.get(reportId);
}

export function isSchedulableReport(reportId: string): boolean {
  return BY_ID.has(reportId);
}

/**
 * Whether a contact of `clientId` may be a recipient. Three conditions, all
 * required: the report opts in, it is not financial, and it is the report of
 * that one client.
 */
export function permitsContactRecipients(report: SchedulableReportMeta): boolean {
  return report.clientShareable && !report.financial && report.perClient;
}
