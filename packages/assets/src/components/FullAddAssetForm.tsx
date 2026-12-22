'use client';

import AssetForm from './AssetForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** Full intake composes the same registry, custom-field validation, ownership,
 * assignment, and procurement controls used by the existing asset editor. */
export default function FullAddAssetForm() {
  const { t } = useTranslation('msp/assets');
  return <main className="mx-auto max-w-5xl space-y-4 p-6">
    <PageHeader back={<BackNav href="/msp/assets" backTo="assets" />} title={t('fullIntake.title')} subtitle={t('fullIntake.description')} />
    <AssetForm createMode />
  </main>;
}
