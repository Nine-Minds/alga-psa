import { canUseAssetRmmOperation } from '@alga-psa/integrations/actions/integrations/assetRmmActions';
import { cache } from 'react';
import { getAssetDetailBundle, getAssetSurfaceAccess } from '@alga-psa/assets/actions/assetActions';
import { assetActionErrorFrom, assetActionErrorMessage } from '@alga-psa/assets/actions/assetActionErrors';
import { redirect } from 'next/navigation';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { MspAssetDetailClient } from '@alga-psa/msp-composition/assets';
import { getSession } from '@alga-psa/auth';
import { AIChatContextBoundary } from '@product/chat/context';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { Metadata } from 'next';

const getCachedAssetBundle = cache((id: string) => getAssetDetailBundle(id));

interface Props {
  params: Promise<{
    asset_id: string;
  }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');
  const fallbackTitle = t('msp.assets.detail.fallbackTitle', { defaultValue: 'Asset details' });

  try {
    const { asset_id } = await params;
    const bundle = await getCachedAssetBundle(asset_id);
    if (assetActionErrorFrom(bundle)) {
      return { title: fallbackTitle };
    }
    if (bundle.asset?.name) {
      return { title: bundle.asset.name };
    }
  } catch (error) {
    console.error('[generateMetadata] Failed to fetch asset title:', error);
  }
  return { title: fallbackTitle };
}

export default async function AssetPage({ params }: Props) {
  const resolvedParams = await params;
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
    const bundle = await getCachedAssetBundle(resolvedParams.asset_id);
    const expected = assetActionErrorFrom(bundle);
    if (expected) {
      return <div>{assetActionErrorMessage(expected)}</div>;
    }
    if (!bundle.asset) {
      const { t } = await getServerTranslation(undefined, 'msp/assets');
      return <div>{t('assetListErrors.assetNotFound')}</div>;
    }

    const surfaceAccess = await getAssetSurfaceAccess();
    if (bundle.asset.rmm_provider) {
      const operations = (['rmm_command', 'rmm_refresh'] as const)
        .filter((operation) => !surfaceAccess.closedOperations.includes(operation));
      const allowed = await Promise.all(operations.map((operation) =>
        canUseAssetRmmOperation(bundle.asset.asset_id, operation)
      ));
      surfaceAccess.closedOperations = [
        ...surfaceAccess.closedOperations,
        ...operations.filter((_, index) => !allowed[index]),
      ];
    }

    return (
      <AIChatContextBoundary
        value={{
          pathname: `/msp/assets/${resolvedParams.asset_id}`,
          screen: {
            key: 'assets.detail',
            label: 'Asset Details',
          },
          record: {
            type: 'asset',
            id: resolvedParams.asset_id,
          },
        }}
      >
        <MspAssetDetailClient assetId={resolvedParams.asset_id} surfaceAccess={surfaceAccess} />
      </AIChatContextBoundary>
    );
  } catch (error) {
    console.error('Error fetching user or asset:', error);
    const { t } = await getServerTranslation(undefined, 'msp/assets');
    return <div>{t('assetListErrors.genericError')}</div>;
  }
}

export const dynamic = "force-dynamic";
