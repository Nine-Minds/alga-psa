'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import CoManagedPurchasePool from './CoManagedPurchasePool';

/**
 * The overview for an actor whose only claim is commercial eligibility: the pool and nothing else. No
 * archive link, client search, setup links or SLA administration, and no client query is read.
 */
export default function CoManagedPurchaseOverview() {
  const { t } = useTranslation('msp/licensing');
  return (
    <ListPage id="co-managed-purchase-overview">
      <ListPageHeading title={t('coManaged.title')} subtitle={t('coManaged.description')} />
      <div className="space-y-block">
        <CoManagedPurchasePool />
      </div>
    </ListPage>
  );
}
