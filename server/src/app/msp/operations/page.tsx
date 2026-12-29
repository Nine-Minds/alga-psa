import type { Metadata } from 'next';
import { getSession } from '@alga-psa/auth';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { redirect } from 'next/navigation';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';
import OperationsDashboard from './OperationsDashboard';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/core');
  return { title: t('nav.dashboard', { defaultValue: 'Dashboard' }) };
}

export default async function OperationsPage() {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/operations', scope: 'msp' });
  if (boundary) return boundary;
  const session = await getSession();
  if (!session?.user) redirect('/auth/msp/signin');

  return <OperationsDashboard preferenceKey={`dashboard:${session.user.tenant}:${session.user.id}`} />;
}
