import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import ReportsHubEmpty from '@alga-psa/msp-composition/reports/ReportsHubEmpty';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { loadAccessibleReports } from '@/lib/reportsHubAccess';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.reports.title', { defaultValue: 'Reports' }),
  };
}

/**
 * The hub's bare path. Every report has its own URL, so this only picks one: the first report this
 * viewer may actually open. A viewer with no accessible report gets the empty state rather than a
 * redirect to something that would then 404 on them.
 */
export default async function ReportsPage() {
  const reports = await loadAccessibleReports();
  const first = reports[0];

  if (!first) {
    return <ReportsHubEmpty />;
  }

  redirect(`/msp/reports/${first.id}`);
}
