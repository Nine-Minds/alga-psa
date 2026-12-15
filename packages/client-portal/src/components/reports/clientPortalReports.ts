import { FileBarChart, type LucideIcon } from 'lucide-react';

export type ClientPortalReportKey = 'service-summary';

export interface ClientPortalReportEntry {
  key: ClientPortalReportKey;
  href: string;
  titleKey: string;
  titleDefault: string;
  descriptionKey: string;
  descriptionDefault: string;
  icon: LucideIcon;
}

export interface ClientPortalReportAccess {
  /** Role grant, report switch, product and tier, resolved on the server. */
  hasServiceSummaryReportAccess?: boolean;
}

export const CLIENT_PORTAL_REPORTS: readonly ClientPortalReportEntry[] = [
  {
    key: 'service-summary',
    href: '/client-portal/reports/service-summary',
    titleKey: 'reports.serviceSummary.title',
    titleDefault: 'Service summary',
    descriptionKey: 'reports.serviceSummary.description',
    descriptionDefault: 'Support, service levels, hours and projects for your account.',
    icon: FileBarChart,
  },
];

export function clientPortalReportGranted(key: ClientPortalReportKey, access: ClientPortalReportAccess): boolean {
  return key === 'service-summary' && !!access.hasServiceSummaryReportAccess;
}

export function grantedClientPortalReports(access: ClientPortalReportAccess): ClientPortalReportEntry[] {
  return CLIENT_PORTAL_REPORTS.filter((entry) => clientPortalReportGranted(entry.key, access));
}

export function clientPortalReport(key: ClientPortalReportKey): ClientPortalReportEntry {
  return CLIENT_PORTAL_REPORTS.find((entry) => entry.key === key)!;
}
