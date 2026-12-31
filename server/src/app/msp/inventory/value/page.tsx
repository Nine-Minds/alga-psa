import { InventoryValueReport } from '@alga-psa/inventory/components';
import { getSession } from '@alga-psa/auth';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import { canOpenReportOutsideHub } from '@/lib/reportsHubAccess';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.inventory.value.title', { defaultValue: 'Inventory value' }),
  };
}

export default async function InventoryValueReportPage() {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/inventory/value', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  const session = await getSession();
  if (!session?.user) {
    redirect('/auth/msp/signin');
  }

  // The hub hides this report from anyone it is not for; this page has to agree, or "hidden" would only
  // mean "not linked". Same 404 for no-access as for no-such-page, and the same catalog entry the data
  // action asserts — including the refusal that keeps a client-restricted reader off MSP-owned stock.
  if (!(await canOpenReportOutsideHub('inventory-value'))) {
    notFound();
  }

  return <InventoryValueReport />;
}

export const dynamic = 'force-dynamic';
