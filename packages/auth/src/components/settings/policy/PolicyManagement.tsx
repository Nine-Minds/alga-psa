'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function PolicyManagement() {
  const { t } = useTranslation('msp/settings');

  return (
    <div>
      <div className="flex flex-col gap-4">
        <span className="text-xl font-bold">
          {t('policyManagement.title')}
        </span>
        <span>
          {t('policyManagement.upgradeDescription')}
        </span>
      </div>
    </div>
  );
}
