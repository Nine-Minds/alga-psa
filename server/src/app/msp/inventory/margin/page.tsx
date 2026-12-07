import { MarginReport } from '@alga-psa/inventory/components';
import { getSession } from '@alga-psa/auth';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import { canOpenReportOutsideHub } from '@/lib/reportsHubAccess';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.inventory.margin.title', { defaultValue: 'Margin Report' }),
  };
}

export default async function MarginReportPage() {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/inventory/margin', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  const session = await getSession();
  if (!session?.user) {
    redirect('/auth/msp/signin');
  }

  // The hub hides this report from anyone without inventory access; the page itself has to agree, or
  // "hidden" would just mean "not linked". Same 404 for no-access as for no-such-page, and the same rules
  // the report's data action asserts — the inventory entries carry no plan floor, so there is none here.
  if (!(await canOpenReportOutsideHub('inventory-margin'))) {
    notFound();
  }

  return <MarginReport />;
}

export const dynamic = 'force-dynamic';
