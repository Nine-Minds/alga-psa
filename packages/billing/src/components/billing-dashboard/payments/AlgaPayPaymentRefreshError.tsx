'use client';

import { useId } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function AlgaPayPaymentRefreshError({ refreshing, onRetry }: {
  refreshing: boolean;
  onRetry: () => void;
}) {
  const id = useId();
  const { t } = useTranslation('msp/billing');
  return (
    <div className="space-y-1">
      <p role="alert" className="text-sm text-destructive">{t('payments.adjustments.paymentRefreshFailed')}</p>
      <Button id={`retry-algapay-payment-refresh-${id}`} variant="outline" size="sm"
        disabled={refreshing} onClick={onRetry}>
        {t('payments.adjustments.retryPaymentRefresh')}
      </Button>
    </div>
  );
}
