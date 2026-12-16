import { getCurrentUser } from "@alga-psa/user-composition/actions";
import { resolveIsManager } from './resolveIsManager';
import TimeTrackingClient from '@alga-psa/scheduling/components/time-management/time-entry/TimeTrackingClient';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { resolveServerProductRouteBehavior } from '@/lib/serverProductRouteGuard';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.timeEntry.title', { defaultValue: 'Time Entry' }),
  };
}

export default async function TimeTrackingPage() {
  const currentUser = await getCurrentUser();
  const [isManager, settingsRoute] = await Promise.all([
    resolveIsManager(currentUser?.user_id),
    resolveServerProductRouteBehavior({ pathname: '/msp/settings' }),
  ]);

  return (
    <TimeTrackingClient
      initialUser={currentUser}
      initialIsManager={isManager}
      showTimeSettingsLink={settingsRoute.behavior === 'allowed'}
    />
  );
}

export const dynamic = "force-dynamic";
