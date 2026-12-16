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
import { findReport, type ReportId, type ReportCategory } from '../../catalog/reportCatalog';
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
  requiresBillingProfiles?: boolean;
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
  type: 'boolean' | 'uuid' | 'uuidList' | 'client';
  optionSource?: 'users' | 'survey_templates' | 'boards' | 'categories';
  labelKey: string;
  labelDefault: string;
}

/** Delivery support is explicit; access and window metadata come from the hub. */
const CSAT_FILTERS: ScheduleFilterField[] = [
  { id: 'clientId', type: 'client', labelKey: 'scheduledReports.fields.client', labelDefault: 'Client' },
  { id: 'technicianId', optionSource: 'users', type: 'uuid', labelKey: 'scheduledReports.filters.technicianId', labelDefault: 'Technician' },
  { id: 'templateId', optionSource: 'survey_templates', type: 'uuid', labelKey: 'scheduledReports.filters.templateId', labelDefault: 'Survey template' },
];

interface DeliveryDeclaration {
  runner: 'native' | 'hosted';
  financial?: boolean;
  perClient?: boolean;
  requiresBillingProfiles?: boolean;
  clientShareable?: boolean;
  filterFields?: ScheduleFilterField[];
}

// Hub membership alone never enables delivery. The native runner map and
// hosted adapter switch must cover their respective declared IDs.
const DELIVERY = {
  'ticket-workload': { runner: 'native' },
  'ticket-aging': { runner: 'native' },
  'email-channel-health': { runner: 'native' },
  'time-utilization': { runner: 'native' },
  'team-performance': { runner: 'native' },
  'employee-utilization': { runner: 'native' },
  'project-hours': { runner: 'native' },
  'sla': { runner: 'hosted' },
  'csat-dashboard': { runner: 'hosted', filterFields: CSAT_FILTERS },
  'csat-analytics': { runner: 'hosted', filterFields: CSAT_FILTERS },
  'contract-reports': { runner: 'hosted', financial: true },
  'profitability': { runner: 'hosted', financial: true },
  'spend-by-billing-profile': {
    runner: 'hosted', financial: true, perClient: true, requiresBillingProfiles: true,
    filterFields: [
      { id: 'compare', type: 'boolean', labelKey: 'scheduledReports.filters.compare', labelDefault: 'Compare with the preceding period' },
    ],
  },
  'deferred-revenue': { runner: 'native', financial: true },
  'opportunity-pipeline': { runner: 'hosted', financial: true },
  'inventory-margin': { runner: 'hosted', financial: true },
  'inventory-write-offs': { runner: 'hosted', financial: true },
  'inventory-ghost-usage': {
    runner: 'hosted', financial: true,
    filterFields: [
      { id: 'boardIds', optionSource: 'boards', type: 'uuidList', labelKey: 'scheduledReports.filters.boardIds', labelDefault: 'Boards' },
      { id: 'categoryIds', optionSource: 'categories', type: 'uuidList', labelKey: 'scheduledReports.filters.categoryIds', labelDefault: 'Categories' },
    ],
  },
} satisfies Partial<Record<ReportId, DeliveryDeclaration>>;

type DeliveryId = keyof typeof DELIVERY;
export type HostedReportId = {
  [Id in DeliveryId]: typeof DELIVERY[Id]['runner'] extends 'hosted' ? Id : never
}[DeliveryId];
export type NativeReportId = Exclude<DeliveryId, HostedReportId>;

export function isHostedDelivery(id: string): id is HostedReportId {
  return Object.prototype.hasOwnProperty.call(DELIVERY, id) && DELIVERY[id as DeliveryId].runner === 'hosted';
}

function descriptor(id: string, declaration: DeliveryDeclaration): SchedulableReportMeta {
  const entry = findReport(id)!;
  const { perClient = false, clientShareable = false, financial = false, filterFields = [] } = declaration;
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
    financial: financial || entry.category === 'billing',
    clientShareable,
    perClient,
    requiresBillingProfiles: declaration.requiresBillingProfiles,
    products: entry.products,
    minimumTier: entry.minimumTier,
    requiredPermissions: entry.requiredPermissions.map(({ resource, action }) => `${resource}:${action}`),
    rangeTokens: entry.rangeMode === 'none' ? [] : entry.rangeMode === 'monthly'
      ? ['previousMonth', 'monthToDate'] : RELATIVE_RANGE_TOKENS,
    monthly: entry.rangeMode === 'monthly',
  };
}

export const SCHEDULABLE_REPORTS: readonly SchedulableReportMeta[] = Object.entries(DELIVERY)
  .map(([id, declaration]) => descriptor(id, declaration));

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
