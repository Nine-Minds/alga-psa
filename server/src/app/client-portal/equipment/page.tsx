import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import FeatureFlagPageWrapper from '@alga-psa/ui/components/feature-flags/FeatureFlagPageWrapper';
import { ClientEquipmentPage } from '@alga-psa/client-portal/components';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.equipment.title', { defaultValue: 'My equipment' }),
  };
}

// Unreachable with `asset-checkout` off: the wrapper renders the placeholder instead of the page (S39).
export default function EquipmentPage() {
  return (
    <FeatureFlagPageWrapper featureFlag="asset-checkout">
      <ClientEquipmentPage />
    </FeatureFlagPageWrapper>
  );
}
