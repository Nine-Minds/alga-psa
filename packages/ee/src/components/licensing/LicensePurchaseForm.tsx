/**
 * CE Stub for License Purchase Form
 * In CE builds, '@ee/components/licensing/LicensePurchaseForm' resolves here
 */
'use client';

import { UpgradePrompt } from '@alga-psa/ui/components/UpgradePrompt';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function LicensePurchaseForm() {
  const { t } = useTranslation('msp/licensing');

  return (
    <UpgradePrompt
      featureName={t('purchaseForm.title', { defaultValue: 'License purchase' })}
      pitch={t('purchaseForm.enterpriseOnlyHosted', {
        defaultValue: 'License purchasing is available in Pro for hosted deployments.',
      })}
      ctaId="upgrade-license-purchase-button"
    >
      <p>
        {t('purchaseForm.communityEditionUnlimited', {
          defaultValue: 'Self-hosted Community Edition has unlimited users at no additional cost.',
        })}
      </p>
    </UpgradePrompt>
  );
}
