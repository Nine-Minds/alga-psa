import { GhostUsageReport } from '@alga-psa/inventory/components';
// The EE/AI classifier actions live in server/src (they read edition + add-on + tenant
// opt-in) and are passed down to the client component as props (D12), so the inventory
// package stays free of @ee imports. The CE funnel report the component fetches itself.
import {
  getGhostUsageAiStatus,
  setGhostUsageAiEnabled,
  runGhostUsageClassification,
} from '@/lib/actions/ghostUsageAiActions';
import { getSession } from '@alga-psa/auth';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import { checkReportDateRange } from '@alga-psa/reporting/actions/reportRange';
import { canOpenReportOutsideHub } from '@/lib/reportsHubAccess';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.inventory.ghostUsage.title', { defaultValue: 'Ghost usage' }),
  };
}

export default async function GhostUsagePage({ searchParams }: { searchParams: Promise<{ closedFrom?: string | string[] }> }) {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/inventory/ghost-usage', scope: 'msp' });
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
  if (!(await canOpenReportOutsideHub('inventory-ghost-usage'))) {
    notFound();
  }

  const { closedFrom } = await searchParams;
  const initialClosedFrom = typeof closedFrom === 'string' &&
    checkReportDateRange({ from: closedFrom, to: closedFrom }) === null ? closedFrom : undefined;
  return (
    <GhostUsageReport
      initialClosedFrom={initialClosedFrom}
      getAiStatus={getGhostUsageAiStatus}
      setAiEnabled={setGhostUsageAiEnabled}
      runAiClassification={runGhostUsageClassification}
    />
  );
}

export const dynamic = 'force-dynamic';
