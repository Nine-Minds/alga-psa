import { getAssetSurfaceAccess, listAssets } from '@alga-psa/assets/actions/assetActions';
import { buildAssetQueryParams, parseAssetListFilters } from '@alga-psa/assets/lib/assetListUrlState';
import { featureFlags } from '@alga-psa/core/server';
import { assetActionErrorFrom, assetActionErrorMessage } from '@alga-psa/assets/actions/assetActionErrors';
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

export default async function AssetsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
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
    // The checkout filters only apply when the tenant has the flag on; the client reads the same flag.
    let checkoutEnabled = false;
    try {
      checkoutEnabled = await featureFlags.isEnabled('asset-checkout', {
        userId,
        tenantId: currentUser?.tenant,
      });
    } catch (error) {
      console.error('Failed to evaluate asset-checkout flag for the assets list:', error);
    }
    const listState = parseAssetListFilters((await searchParams) ?? {}, { checkoutEnabled });
    const assetsResult = await listAssets(
      buildAssetQueryParams(listState, { page: listState.page, limit: listState.pageSize }, { checkoutEnabled }),
    );
    const expected = assetActionErrorFrom(assetsResult);
    if (expected) {
      return <div>{assetActionErrorMessage(expected)}</div>;
    }
    const assets: AssetListResponse = assetsResult;
    // Read once on the server so a seat technician's screen is never rendered with controls and then stripped.
    const surfaceAccess = await getAssetSurfaceAccess();
    return <MspAssetDashboardClient initialAssets={assets} initialListState={listState} surfaceAccess={surfaceAccess} />;
  } catch (error) {
    console.error('Error fetching user or assets:', error);
    const { t } = await getServerTranslation(undefined, 'msp/assets');
    return <div>{t('assetListErrors.genericError')}</div>;
  }
}

export const dynamic = "force-dynamic";
