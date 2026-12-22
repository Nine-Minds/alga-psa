'use client';

import React from 'react';
import LicensePurchaseForm from '@ee/components/licensing/LicensePurchaseForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function LicensePurchasePage() {
  const { t } = useTranslation('msp/licensing');

  return (
    <div className="container mx-auto p-4 max-w-4xl">
      {/* Back Button */}
      <div className="mb-6">
        <BackNav id="back-button" backTo="previous" />
      </div>

      {/* Page Header */}
      <div className="mb-6">
        <h1 className="text-3xl font-bold mb-2">
          {t('purchasePage.title', { defaultValue: 'Purchase Licenses' })}
        </h1>
        <p className="text-gray-600 dark:text-gray-400">
          {t('purchasePage.description', {
            defaultValue: 'Add more user licenses to your AlgaPSA account',
          })}
        </p>
      </div>

      {/* Purchase Form */}
      <LicensePurchaseForm />
    </div>
  );
}
