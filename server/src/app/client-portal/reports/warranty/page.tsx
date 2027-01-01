import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { ClientReportsShell, ClientWarrantyReport } from '@alga-psa/client-portal/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.reports.warranty.title', { defaultValue: 'Warranty expiry' }),
  };
}

/** Warranty expiry for the signed-in user's own client. `warranty_report:read` only. */
export default async function ClientPortalWarrantyReportPage() {
  const permissions = await checkClientPortalPermissions();
  if (!permissions.hasWarrantyReportAccess) {
    notFound();
  }
  return (
    <ClientReportsShell
      selectedKey="warranty"
      hasWarrantyReportAccess={permissions.hasWarrantyReportAccess}
      hasAuditReportAccess={permissions.hasAuditReportAccess}
      hasServiceSummaryReportAccess={permissions.hasServiceSummaryReportAccess}
    >
      <ClientWarrantyReport />
    </ClientReportsShell>
  );
}
