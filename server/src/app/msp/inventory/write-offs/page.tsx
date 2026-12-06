import { writeOffReport } from '@alga-psa/inventory/actions';
import type { WriteOffReportData } from '@alga-psa/inventory/actions';
import { WriteOffsReport } from '@alga-psa/inventory/components';
import { getSession } from '@alga-psa/auth';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import { canOpenReportOutsideHub } from '@/lib/reportsHubAccess';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.inventory.writeOffs.title', { defaultValue: 'Write-offs' }),
  };
}

export default async function WriteOffsPage() {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/inventory/write-offs', scope: 'msp' });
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
  if (!(await canOpenReportOutsideHub('inventory-write-offs'))) {
    notFound();
  }

  let initialData: WriteOffReportData | null = null;
  // A refusal travels with the payload rather than into a server log: this page renders the report's
  // first window itself, so swallowing it here left an empty shell on screen and the reason nowhere.
  let initialNoAccess: string | null = null;
  try {
    const result = await writeOffReport({});
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      initialNoAccess = getErrorMessage(result);
    } else {
      initialData = result;
    }
  } catch (error) {
    console.error('Failed to load write-off report:', error);
  }

  return <WriteOffsReport initialData={initialData} initialNoAccess={initialNoAccess} />;
}

export const dynamic = 'force-dynamic';
