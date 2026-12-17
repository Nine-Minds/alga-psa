import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { ServiceSummaryReport } from '@alga-psa/client-portal/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.reports.serviceSummary.title', { defaultValue: 'Service summary' }),
  };
}

/**
 * The service summary for the signed-in user's own client. `service_summary_report:read` on a
 * client-portal user, the report switched on for the portal, and a tier that includes it; the
 * action enforces the same four again.
 */
export default async function ClientPortalServiceSummaryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const permissions = await checkClientPortalPermissions();
  if (!permissions.hasServiceSummaryReportAccess) {
    notFound();
  }

  const query = await searchParams;
  const day = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const days = Number(query.days);
  const range = day(query.from) && day(query.to) ? { from: query.from, to: query.to } : days === 7 || days === 30 ? days : 90;
  return (
    <ServiceSummaryReport
      hasWarrantyReportAccess={permissions.hasWarrantyReportAccess}
      hasAuditReportAccess={permissions.hasAuditReportAccess}
      hasServiceSummaryReportAccess={permissions.hasServiceSummaryReportAccess}
      initialRange={range}
    />
  );
}
