'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import CoManagedPurchasePool from './CoManagedPurchasePool';

/**
 * The overview for an actor whose only claim is commercial eligibility: the pool and nothing else. No
 * archive link, client search, setup links or SLA administration, and no client query is read.
 */
export default function CoManagedPurchaseOverview() {
  const { t } = useTranslation('msp/licensing');
  return (
    <div id="co-managed-purchase-overview" className="min-w-0 space-y-4">
      <PageHeader title={t('coManaged.title')} subtitle={t('coManaged.description')} />
      <CoManagedPurchasePool />
    </div>
  );
}
