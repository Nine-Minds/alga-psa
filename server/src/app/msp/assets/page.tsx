import { getAssetSurfaceAccess, listAssets } from '@alga-psa/assets/actions/assetActions';
import { assetActionErrorFrom, assetActionErrorMessage } from '@alga-psa/assets/actions/assetActionErrors';
import { ASSET_LIST_PARAMS, assetListQuery, openAssetList } from '@alga-psa/assets/lib/assetListAddress';
import { addressedListView, type AssetListViewFilters } from '@alga-psa/list-views';
import { loadInitialListView } from '@alga-psa/list-views/lib/loadInitialListView';
import { readListAddress, toListAddress } from '@alga-psa/ui/lib/listAddress';
import { redirect } from 'next/navigation';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import type { AssetListResponse } from '@alga-psa/types';
import { MspAssetDashboardClient } from '@alga-psa/msp-composition/assets';
import { getSession } from '@alga-psa/auth';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { Metadata } from 'next';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.assets.title', { defaultValue: 'Assets' }),
  };
}

export default async function AssetsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/assets', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  const session = await getSession();
  if (!session?.user) {
    redirect('/auth/msp/signin');
  }

  const currentUser = await getCurrentUser();
  const userId = currentUser?.user_id;

  if (!userId) {
    console.error('User ID is missing from the session');
    redirect('/auth/msp/signin');
  }

  try {
    // What the address asks for: a saved view, or the filters the list keeps there. With neither, the
    // user's default view opens.
    const address = toListAddress(await searchParams);
    const requestedView = addressedListView(address, ASSET_LIST_PARAMS);
    const listViews = await loadInitialListView<AssetListViewFilters>('assets', requestedView ?? undefined, requestedView === undefined);
    const query = readListAddress(address, ASSET_LIST_PARAMS, openAssetList(listViews.view).state);
    const assetsResult = await listAssets(assetListQuery(query));
    const expected = assetActionErrorFrom(assetsResult);
    if (expected) {
      return <div>{assetActionErrorMessage(expected)}</div>;
    }
    const assets: AssetListResponse = assetsResult;
    // Read once on the server so a seat technician's screen is never rendered with controls and then stripped.
    const surfaceAccess = await getAssetSurfaceAccess();
    return <MspAssetDashboardClient initialAssets={assets} initialQuery={query} initialListViews={listViews} surfaceAccess={surfaceAccess} />;
  } catch (error) {
    console.error('Error fetching user or assets:', error);
    const { t } = await getServerTranslation(undefined, 'msp/assets');
    return <div>{t('assetListErrors.genericError')}</div>;
  }
}

export const dynamic = "force-dynamic";
