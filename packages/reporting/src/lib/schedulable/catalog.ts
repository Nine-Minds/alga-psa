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
import { z } from 'zod';
import { REPORT_IDS, findReport, type ReportCategory } from '../../catalog/reportCatalog';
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
  parameterSchema: z.ZodTypeAny;
  filterFields: readonly ScheduleFilterField[];
}

export interface ScheduleFilterField {
  id: string;
  type: 'boolean' | 'uuid' | 'uuidList';
  optionSource?: 'users' | 'survey_templates' | 'boards' | 'categories';
  labelKey: string;
  labelDefault: string;
}

/** Delivery support is explicit; access and window metadata come from the hub. */
const FILTER_FIELDS: Record<string, ScheduleFilterField[]> = {
  'csat-dashboard': [
    { id: 'technicianId', optionSource: 'users', type: 'uuid', labelKey: 'scheduledReports.filters.technicianId', labelDefault: 'Technician' },
    { id: 'templateId', optionSource: 'survey_templates', type: 'uuid', labelKey: 'scheduledReports.filters.templateId', labelDefault: 'Survey template' },
  ],
  'csat-analytics': [
    { id: 'technicianId', optionSource: 'users', type: 'uuid', labelKey: 'scheduledReports.filters.technicianId', labelDefault: 'Technician' },
    { id: 'templateId', optionSource: 'survey_templates', type: 'uuid', labelKey: 'scheduledReports.filters.templateId', labelDefault: 'Survey template' },
  ],
  'spend-by-billing-profile': [
    { id: 'compare', type: 'boolean', labelKey: 'scheduledReports.filters.compare', labelDefault: 'Compare with the preceding period' },
  ],
  'inventory-ghost-usage': [
    { id: 'boardIds', optionSource: 'boards', type: 'uuidList', labelKey: 'scheduledReports.filters.boardIds', labelDefault: 'Boards' },
    { id: 'categoryIds', optionSource: 'categories', type: 'uuidList', labelKey: 'scheduledReports.filters.categoryIds', labelDefault: 'Categories' },
  ],
};

export const SCHEDULABLE_REPORTS: readonly SchedulableReportMeta[] = REPORT_IDS.map((id) => {
  const entry = findReport(id)!;
  const perClient = id === 'spend-by-billing-profile';
  const filterFields = FILTER_FIELDS[id] ?? [];
  const filterSchema = z.object(Object.fromEntries(filterFields.map((field) => [field.id,
    (field.type === 'boolean' ? z.boolean() : field.type === 'uuidList' ? z.array(z.string().uuid()) : z.string().uuid()).optional(),
  ]))).strict();
  return {
    parameterSchema: z.object({
      rangeToken: entry.rangeMode === 'none' ? z.never().optional() : z.enum(RELATIVE_RANGE_TOKENS),
      clientId: perClient ? z.string().uuid() : z.never().optional(),
      filters: filterSchema.default({}),
    }).strict(),
    filterFields,
    reportId: entry.id,
    titleKey: entry.titleKey,
    titleDefault: entry.titleDefault,
    category: entry.category,
    financial: entry.category === 'billing' || entry.category === 'inventory' || entry.category === 'sales',
    // No current report opts in; the per-client spend report is financial.
    clientShareable: false,
    perClient,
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
