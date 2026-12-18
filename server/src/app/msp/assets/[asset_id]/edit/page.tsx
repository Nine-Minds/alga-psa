import { Metadata } from 'next';
import { Suspense } from 'react';
import AssetFormSkeleton from '@alga-psa/ui/components/skeletons/AssetFormSkeleton';
import { AssetFormClient } from '@alga-psa/assets/components';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

interface AssetEditPageProps {
  params: Promise<{
    asset_id: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.assets.detail.edit.title', { defaultValue: 'Edit Asset' }),
    description: t('msp.assets.detail.edit.description', { defaultValue: 'Edit asset details' }),
  };
}

export default async function AssetEditPage({ params, searchParams }: AssetEditPageProps) {
  const resolvedParams = await params;
  const rawReturnFilters = (await searchParams)?.returnFilters;
  // Next has already decoded this once; pass the raw list query string through as-is.
  const returnFilters = (Array.isArray(rawReturnFilters) ? rawReturnFilters[0] : rawReturnFilters) || undefined;
  const { t } = await getServerTranslation(undefined, 'msp/assets');
  return (
    <div className="px-4 sm:px-6 lg:px-8 py-6">
      <Suspense fallback={<AssetFormSkeleton title={t('assetEdit.pageTitle')} isEdit={true} />}>
        <AssetFormClient assetId={resolvedParams.asset_id} returnFilters={returnFilters} />
      </Suspense>
    </div>
  );
}
