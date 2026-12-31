'use client';

import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import type { ReportId } from '@alga-psa/reporting/catalog';
import type { ReportRangeInput } from '@alga-psa/reporting/actions/helpdeskReportActions';
import type { ReportLinkContext } from '@alga-psa/reporting/lib/schedulable/reportLinkContext';
import type { OnWindowLoaded } from './modules/reportShared';

/**
 * Which component renders each report.
 *
 * Every catalogued report is mounted in the hub — none of them sends the reader off to another screen —
 * so this map covers the catalog exactly, which `reportModules.coverage.test.ts` pins. Adding a report is
 * its catalog entry plus one line here, nothing else. Every module is lazy, so opening Ticket Workload
 * does not pull the billing, survey or inventory bundles down with it.
 */

export interface ReportModuleProps {
  selectedClientId?: string | null;
  onClientChange?: (clientId: string | null) => void;
  context?: ReportLinkContext;
  onContextChange?: (context: ReportLinkContext) => void;
  /** The window to load, for a `days`-mode report. */
  range?: ReportRangeInput;
  /** The month to load, for a `monthly`-mode report. */
  month?: string | null;
  /** Lets the hub's header say which window the numbers actually covered. */
  onWindowLoaded?: OnWindowLoaded;
}

type ReportModule = LazyExoticComponent<ComponentType<ReportModuleProps>>;

// Each module takes whichever of the props it needs and ignores the rest, so the loader is widened to
// the hub's prop shape here rather than every module having to declare props it never reads.
const asModule = (loader: () => Promise<{ default: ComponentType<any> }>): ReportModule =>
  lazy(loader) as ReportModule;

export const REPORT_MODULES: Record<ReportId, ReportModule> = {
  'client-service-summary': asModule(() => import('./ClientServiceSummaryReport')),
  'ticket-workload': asModule(() => import('./modules/TicketWorkloadReport')),
  'ticket-aging': asModule(() => import('./modules/TicketAgingReport')),
  'email-channel-health': asModule(() => import('./modules/EmailChannelHealthReport')),
  'time-utilization': asModule(() => import('./modules/TimeUtilizationReport')),
  'team-performance': asModule(() => import('./modules/TeamPerformanceReport')),
  'employee-utilization': asModule(() => import('./modules/EmployeeUtilizationReport')),
  'project-hours': asModule(() => import('./ProjectHoursReport')),
  // Reports that live in their own package: the hub mounts the same component the owning screen does,
  // so there is one implementation and the deep link keeps working. Each wrapper hands the component
  // the hub's window, so the header's range control drives every report the same way.
  sla: asModule(() => import('./modules/SlaAttainmentReport')),
  'sla-breach': asModule(() => import('./modules/SlaBreachRateReport')),
  'csat-dashboard': asModule(() => import('./modules/CsatDashboardReport')),
  'csat-analytics': asModule(() => import('./modules/CsatAnalyticsReport')),
  'deferred-revenue': asModule(
    () => import('@alga-psa/reporting/components/deferred-revenue/DeferredRevenueReport'),
  ),
  'contract-reports': asModule(() => import('./modules/ContractReports')),
  profitability: asModule(() => import('./modules/ProfitabilityReport')),
  'spend-by-billing-profile': asModule(() => import('./modules/SpendByBillingProfileReport')),
  'opportunity-pipeline': asModule(() => import('./modules/OpportunityPipelineReport')),
  'inventory-margin': asModule(() => import('./modules/InventoryMarginReport')),
  'inventory-write-offs': asModule(() => import('./modules/InventoryWriteOffsReport')),
  'inventory-ghost-usage': asModule(() => import('./modules/InventoryGhostUsageReport')),
  'inventory-value': asModule(() => import('./modules/InventoryValueReport')),
  'ar-aging': asModule(() => import('@alga-psa/billing/components/reports/ArAgingReport')),
  'warranty-aging': asModule(() => import('./modules/WarrantyAgingReport')),
};

export function reportModuleFor(reportId: ReportId): ReportModule | undefined {
  return REPORT_MODULES[reportId];
}
