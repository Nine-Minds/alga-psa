'use client';

/**
 * Marketplace Billing Issue Queue - Community Edition Stub
 *
 * Inert placeholder for Community Edition builds. The Marketplace billing
 * issue queue is an Enterprise Edition (Pro) capability.
 */

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const MarketplaceBillingIssueQueueTab: React.FC = () => {
  const { t } = useTranslation('msp/billing');

  return (
    <div className="py-empty text-center text-muted-foreground" id="marketplace-issues-ce-placeholder">
      <p className="text-lg font-medium">
        {t('marketplaceIssues.proFeature.title', {
          defaultValue: 'Enterprise Edition feature',
        })}
      </p>
      <p className="mt-fact text-sm">
        {t('marketplaceIssues.proFeature.description', {
          defaultValue:
            'The Marketplace billing issue queue requires Alga PSA Pro.',
        })}
      </p>
    </div>
  );
};

export default MarketplaceBillingIssueQueueTab;
