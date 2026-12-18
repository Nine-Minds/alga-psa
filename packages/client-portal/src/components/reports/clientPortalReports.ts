import { ClipboardCheck, FileBarChart, ShieldCheck, type LucideIcon } from 'lucide-react';

/**
 * The portal's report catalog: what each fixed report is, and which permission switches it on.
 *
 * The MSP hub keeps the same shape in `@alga-psa/reporting/catalog` — one entry per report, pure
 * data, read by the list, the page and nothing else — and this is the portal's copy of it rather
 * than a second idea of how a report is described. It cannot be the same module: the portal's
 * reports are granted per portal role on the signed-in contact's own client, not per MSP role
 * across the workspace, so the two catalogs answer different questions.
 *
 * A report added later is one entry here plus its component; `grantedClientPortalReports` is what
 * the sidebar, the landing redirect and the shell's list all read, so hidden and inaccessible stay
 * the same fact.
 */

export type ClientPortalReportKey = 'warranty' | 'audits' | 'service-summary';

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
  /** `warranty_report:read` plus the MSP's portal switches, resolved on the server. */
  hasWarrantyReportAccess?: boolean;
  /** `audit_report:read` plus the MSP's portal switches, resolved on the server. */
  hasAuditReportAccess?: boolean;
  /** `service_summary_report:read` plus the MSP's portal switches, product and tier, resolved on the server. */
  hasServiceSummaryReportAccess?: boolean;
}

export const CLIENT_PORTAL_REPORTS: readonly ClientPortalReportEntry[] = [
  {
    key: 'warranty',
    href: '/client-portal/reports/warranty',
    titleKey: 'reports.warranty.title',
    titleDefault: 'Warranty expiry',
    descriptionKey: 'reports.warranty.description',
    descriptionDefault: 'Your devices grouped by how much warranty cover they have left.',
    icon: ShieldCheck,
  },
  {
    key: 'audits',
    href: '/client-portal/reports/audits',
    titleKey: 'reports.audits.title',
    titleDefault: 'Site audits',
    descriptionKey: 'reports.audits.description',
    descriptionDefault: 'What a walk of your site found, what it did not, and what was not expected there.',
    icon: ClipboardCheck,
  },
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

const REPORT_ACCESS: Record<ClientPortalReportKey, keyof ClientPortalReportAccess> = {
  warranty: 'hasWarrantyReportAccess',
  audits: 'hasAuditReportAccess',
  'service-summary': 'hasServiceSummaryReportAccess',
};

/** True when this viewer's portal roles switch the report on. One switch per report. */
export function clientPortalReportGranted(
  key: ClientPortalReportKey,
  access: ClientPortalReportAccess,
): boolean {
  return !!access[REPORT_ACCESS[key]];
}

/** The reports this viewer holds, in catalog order; empty means the Reports section does not exist. */
export function grantedClientPortalReports(
  access: ClientPortalReportAccess,
): ClientPortalReportEntry[] {
  return CLIENT_PORTAL_REPORTS.filter((entry) => clientPortalReportGranted(entry.key, access));
}

export function clientPortalReport(key: ClientPortalReportKey): ClientPortalReportEntry {
  // Keys come from the union above, so the lookup cannot miss.
  return CLIENT_PORTAL_REPORTS.find((entry) => entry.key === key)!;
}
