import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { checkClientPortalPermissions } from '@alga-psa/client-portal/actions';
import { grantedClientPortalReports } from '@alga-psa/client-portal/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');
  return { title: t('clientPortal.reports.title', { defaultValue: 'Reports' }) };
}

export default async function ClientPortalReportsPage() {
  const permissions = await checkClientPortalPermissions();
  const first = grantedClientPortalReports(permissions)[0];
  if (!first) notFound();
  redirect(first.href);
}
