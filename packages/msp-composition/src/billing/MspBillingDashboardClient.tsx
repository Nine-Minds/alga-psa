'use client';

import React, { useCallback } from 'react';
import dynamic from 'next/dynamic';
import BillingDashboard from '@alga-psa/billing/components/billing-dashboard/BillingDashboard';
import ClientQuickView from '@alga-psa/clients/components/clients/ClientQuickView';
import Spinner from '@alga-psa/ui/components/Spinner';
import type { IClient } from '@alga-psa/types';
import { MspClientCrossFeatureProvider } from '../clients/MspClientCrossFeatureProvider';

const MarketplaceBillingIssueQueueTab = dynamic(
  () => import('@enterprise/components/billing/MarketplaceBillingIssueQueueTab'),
  {
    loading: () => (
      <div className="flex items-center justify-center py-empty">
        <Spinner size="md" />
      </div>
    ),
    ssr: false,
  }
);

type MspBillingDashboardClientProps = Omit<
  React.ComponentProps<typeof BillingDashboard>,
  'renderClientDetails' | 'marketplaceIssuesSlot'
>;

export default function MspBillingDashboardClient(props: MspBillingDashboardClientProps) {
  const renderClientDetails = useCallback(
    ({ id, client }: { id: string; client: IClient }) => (
      <MspClientCrossFeatureProvider>
        <ClientQuickView id={id} client={client} isInDrawer={true} quickView={true} />
      </MspClientCrossFeatureProvider>
    ),
    []
  );

  return (
    <BillingDashboard
      {...props}
      renderClientDetails={renderClientDetails}
      marketplaceIssuesSlot={<MarketplaceBillingIssueQueueTab />}
    />
  );
}
