'use client';

import React from 'react';
import LicensePurchaseForm from '@ee/components/licensing/LicensePurchaseForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function LicensePurchasePage() {
  const { t } = useTranslation('msp/licensing');

  return (
    <div className="container mx-auto p-4 max-w-4xl">
      <PageHeader
        className="mb-6"
        back={<BackNav id="back-button" backTo="previous" />}
        title={t('purchasePage.title', { defaultValue: 'Purchase licenses' })}
        subtitle={t('purchasePage.description', {
          defaultValue: 'Add more user licenses to your AlgaPSA account',
        })}
      />

      {/* Purchase Form */}
      <LicensePurchaseForm />
    </div>
  );
}
