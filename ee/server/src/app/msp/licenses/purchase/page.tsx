'use client';

import React from 'react';
import LicensePurchaseForm from '@ee/components/licensing/LicensePurchaseForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function LicensePurchasePage() {
  const { t } = useTranslation('msp/licensing');

  return (
    <ListPage>
      <ListPageHeading
        back={<BackNav id="back-button" backTo="previous" />}
        title={t('purchasePage.title', { defaultValue: 'Purchase licenses' })}
        subtitle={t('purchasePage.description', {
          defaultValue: 'Add more user licenses to your AlgaPSA account',
        })}
      />
      <div className="space-y-block">
        {/* Purchase Form */}
        <LicensePurchaseForm />
      </div>
    </ListPage>
  );
}
