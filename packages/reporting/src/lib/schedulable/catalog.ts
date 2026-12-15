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
import { findReport, type ReportCategory } from '../../catalog/reportCatalog';
import type { ProductCode, TenantTier } from '@alga-psa/types';
import { RELATIVE_RANGE_TOKENS, type RelativeRangeToken } from '../../actions/relativeRange';

export type SchedulableReportCategory = ReportCategory;

export interface SchedulableReportMeta {
  /** Matches the authoritative report catalog id. */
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

/** Delivery support is explicit; access and window metadata come from the hub. */
const SUPPORTED_REPORT_IDS = [
  'ticket-workload', 'ticket-aging', 'email-channel-health', 'time-utilization',
  'team-performance', 'employee-utilization', 'project-hours', 'deferred-revenue',
] as const;

export const SCHEDULABLE_REPORTS: readonly SchedulableReportMeta[] = SUPPORTED_REPORT_IDS.map((id) => {
  const entry = findReport(id)!;
  return {
    reportId: entry.id,
    titleKey: entry.titleKey,
    titleDefault: entry.titleDefault,
    category: entry.category,
    financial: entry.category === 'billing',
    // None of the existing delivery runners is about one client's data.
    clientShareable: false,
    perClient: false,
    products: entry.products,
    minimumTier: entry.minimumTier,
    requiredPermissions: entry.requiredPermissions.map(({ resource, action }) => `${resource}:${action}`),
    rangeTokens: entry.rangeMode === 'none' ? [] : entry.rangeMode === 'monthly'
      ? ['previousMonth', 'monthToDate'] : RELATIVE_RANGE_TOKENS,
    monthly: entry.rangeMode === 'monthly',
  };
});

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
