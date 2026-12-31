import { MspLicenseDetail } from '@alga-psa/msp-composition/assets';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getSession } from '@alga-psa/auth';
import { redirect } from 'next/navigation';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';

interface LicenseDetailPageProps {
  params: Promise<{ license_id: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.assets.licenses.detailTitle', { defaultValue: 'License' }),
  };
}

export default async function AssetLicenseDetailPage({ params }: LicenseDetailPageProps) {
  const { license_id } = await params;
  const boundary = await enforceServerProductRoute({
    pathname: `/msp/assets/licenses/${license_id}`,
    scope: 'msp',
  });
  if (boundary) return boundary;
  const session = await getSession();
  if (!session?.user) redirect('/auth/msp/signin');
  return <MspLicenseDetail licenseId={license_id} />;
}

export const dynamic = 'force-dynamic';
