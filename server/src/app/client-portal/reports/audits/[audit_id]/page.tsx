import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { ClientAuditReportDetail, ClientReportsShell } from '@alga-psa/client-portal/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import BackNav from '@alga-psa/ui/components/BackNav';

interface AuditPageProps {
  params: Promise<{ audit_id: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.reports.audits.detailTitle', { defaultValue: 'Site audit' }),
  };
}

/**
 * One shared site audit. The permission gate is here; whether this particular
 * run is this client's, completed and still shared is decided by the action.
 */
export default async function ClientPortalAuditReportPage({ params }: AuditPageProps) {
  const permissions = await checkClientPortalPermissions();
  if (!permissions.hasAuditReportAccess) {
    notFound();
  }
  const { audit_id: auditId } = await params;
  return (
    <ClientReportsShell
      selectedKey="audits"
      back={<BackNav id="client-audit-report-list-button" href="/client-portal/reports/audits" backTo="siteAudits" />}
      hasWarrantyReportAccess={permissions.hasWarrantyReportAccess}
      hasAuditReportAccess={permissions.hasAuditReportAccess}
      hasServiceSummaryReportAccess={permissions.hasServiceSummaryReportAccess}
    >
      <ClientAuditReportDetail auditId={auditId} />
    </ClientReportsShell>
  );
}
