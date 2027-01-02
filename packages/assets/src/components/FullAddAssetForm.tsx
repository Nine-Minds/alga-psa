'use client';

import AssetForm from './AssetForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { TranslatedUnsavedChangesProvider } from '@alga-psa/ui/context/UnsavedChangesContext';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** Full intake composes the same registry, custom-field validation, ownership,
 * assignment, and procurement controls used by the existing asset editor. */
export default function FullAddAssetForm() {
  const { t } = useTranslation('msp/assets');
  return <TranslatedUnsavedChangesProvider>
    <ListPage className="max-w-5xl">
      <ListPageHeading back={<BackNav href="/msp/assets" backTo="assets" />} title={t('fullIntake.title')} subtitle={t('fullIntake.description')} />
      <AssetForm createMode />
    </ListPage>
  </TranslatedUnsavedChangesProvider>;
}
