import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { grantedClientPortalReports } from '@alga-psa/client-portal/components';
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
 * The portal's Reports entry point. Each report is off until the MSP grants its
 * permission to a portal role, so a user holding neither has no page at all —
 * hiding the nav item is presentation, this is the gate.
 *
 * Like the MSP hub's bare path, it only picks one: the first report this viewer
 * may actually open. Every report has its own URL, and the open one lists the
 * rest beside it, so there is no landing page of cards to click through.
 */
export default async function ClientPortalReportsPage() {
  const permissions = await checkClientPortalPermissions();
  const granted = grantedClientPortalReports(permissions);
  const first = granted[0];
  if (!first) {
    notFound();
  }
  redirect(first.href);
}
