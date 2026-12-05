'use client';

import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import type { ReportId } from '@alga-psa/reporting/catalog';
import type { ReportRangeInput } from '@alga-psa/reporting/actions/helpdeskReportActions';
import type { OnWindowLoaded } from './modules/reportShared';

/**
 * Which component renders each embedded report.
 *
 * Adding a report is its catalog entry plus one line here — nothing else in the hub changes. Every module
 * is lazy, so opening Ticket Workload does not pull the billing or SLA bundles down with it.
 */

export interface ReportModuleProps {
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

export const REPORT_MODULES: Partial<Record<ReportId, ReportModule>> = {
  'ticket-workload': asModule(() => import('./modules/TicketWorkloadReport')),
  'ticket-aging': asModule(() => import('./modules/TicketAgingReport')),
  'email-channel-health': asModule(() => import('./modules/EmailChannelHealthReport')),
  'time-utilization': asModule(() => import('./modules/TimeUtilizationReport')),
  'team-performance': asModule(() => import('./modules/TeamPerformanceReport')),
  'employee-utilization': asModule(() => import('./modules/EmployeeUtilizationReport')),
  'project-hours': asModule(() => import('./ProjectHoursReport')),
  // Reports that live in their own package: the hub mounts the same component the owning screen does,
  // so there is one implementation and the deep link keeps working.
  sla: asModule(() => import('@alga-psa/sla/components/dashboard/SlaDashboardView')),
  'deferred-revenue': asModule(
    () => import('@alga-psa/reporting/components/deferred-revenue/DeferredRevenueReport'),
  ),
  'contract-reports': asModule(
    () => import('@alga-psa/billing/components/billing-dashboard/reports/ContractReports'),
  ),
  profitability: asModule(
    () => import('@alga-psa/billing/components/billing-dashboard/reports/ProfitabilityReport'),
  ),
  'opportunity-pipeline': asModule(() => import('./modules/OpportunityPipelineReport')),
};

export function reportModuleFor(reportId: ReportId): ReportModule | undefined {
  return REPORT_MODULES[reportId];
}
