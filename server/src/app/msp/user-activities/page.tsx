import { UserActivitiesDashboard } from '@alga-psa/msp-composition/user-activities';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { hasPermission } from '@alga-psa/auth/rbac';
import { LIST_VIEW_URL_PARAM, NO_LIST_VIEW, type UserActivityListViewFilters } from '@alga-psa/list-views';
import { loadInitialListView } from '@alga-psa/list-views/lib/loadInitialListView';
import { toListAddress } from '@alga-psa/ui/lib/listAddress';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.userActivities.title', { defaultValue: 'User activities' }),
  };
}

interface UserActivitiesPageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function UserActivitiesPage({ searchParams }: UserActivitiesPageProps) {
  const user = await getCurrentUser();

  if (!user) {
    redirect('/auth/msp/signin');
  }

  // The page itself asks for no permission. Without this one it has no saved views.
  const mayUseViews = await hasPermission(user, 'user_schedule', 'read');
  const view = toListAddress(await searchParams).get(LIST_VIEW_URL_PARAM);
  // The start view is not applied here: the filters the person left changed come before it, and the browser knows those.
  const initialListViews = mayUseViews
    ? await loadInitialListView<UserActivityListViewFilters>('user_activities', view && view !== NO_LIST_VIEW ? view : undefined, false)
    : undefined;

  return <UserActivitiesDashboard initialListViews={initialListViews} />;
}
