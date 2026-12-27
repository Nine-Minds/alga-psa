import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { ClientAuditReportList, ClientReportsShell } from '@alga-psa/client-portal/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.reports.audits.title', { defaultValue: 'Site audits' }),
  };
}

/** The site audits the MSP has shared with this client. `audit_report:read` only. */
export default async function ClientPortalAuditReportsPage() {
  const permissions = await checkClientPortalPermissions();
  if (!permissions.hasAuditReportAccess) {
    notFound();
  }
  return (
    <ClientReportsShell
      selectedKey="audits"
      hasWarrantyReportAccess={permissions.hasWarrantyReportAccess}
      hasAuditReportAccess={permissions.hasAuditReportAccess}
      hasServiceSummaryReportAccess={permissions.hasServiceSummaryReportAccess}
    >
      <ClientAuditReportList />
    </ClientReportsShell>
  );
}
