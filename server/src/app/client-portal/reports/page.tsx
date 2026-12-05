import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { ClientReportsPage } from '@alga-psa/client-portal/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.reports.title', { defaultValue: 'Reports' }),
    description: t('clientPortal.reports.description', {
      defaultValue: 'Reports your provider has made available to you',
    }),
  };
}

/**
 * The portal's Reports landing page. Each report is off until the MSP grants
 * its permission to a portal role, so a user holding neither has no page at
 * all — hiding the nav item is presentation, this is the gate.
 */
export default async function ClientPortalReportsPage() {
  const permissions = await checkClientPortalPermissions();
  if (!permissions.hasWarrantyReportAccess && !permissions.hasAuditReportAccess) {
    notFound();
  }
  return (
    <ClientReportsPage
      hasWarrantyReportAccess={permissions.hasWarrantyReportAccess}
      hasAuditReportAccess={permissions.hasAuditReportAccess}
    />
  );
}
