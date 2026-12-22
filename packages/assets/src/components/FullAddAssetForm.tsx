'use client';

import AssetForm from './AssetForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** Full intake composes the same registry, custom-field validation, ownership,
 * assignment, and procurement controls used by the existing asset editor. */
export default function FullAddAssetForm() {
  const { t } = useTranslation('msp/assets');
  return <main className="mx-auto max-w-5xl space-y-4 p-6">
    <BackNav href="/msp/assets" backTo="assets" />
    <div>
      <h1 className="text-2xl font-semibold">{t('fullIntake.title')}</h1>
      <p className="text-sm text-[rgb(var(--color-text-600))]">{t('fullIntake.description')}</p>
    </div>
    <AssetForm createMode />
  </main>;
}
