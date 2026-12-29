'use client';

/**
 * Import existing Stripe customers and saved payment methods into auto-pay.
 */

import React, { useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import StripeImportReview from './StripeImportReview';

const StripeCustomerImport: React.FC = () => {
  const { t } = useTranslation('msp/billing-settings');
  const [open, setOpen] = useState(false);

  return (
    <SettingsSection
      id="stripe-customer-import-card"
      wide={open}
      title={t('payment.import.title', { defaultValue: 'Import existing Stripe customers' })}
      description={t('payment.import.methodDescription', { defaultValue: 'Bring over Stripe customers and saved payment methods from another system. Confirm auto-pay enrollment for each client who has authorized recurring payments.' })}
    >
      {open ? <StripeImportReview /> : (
        <Button id="stripe-import-open" variant="outline" onClick={() => setOpen(true)}>
          {t('payment.import.open', { defaultValue: 'Start import' })}
        </Button>
      )}
    </SettingsSection>
  );
};

export default StripeCustomerImport;
