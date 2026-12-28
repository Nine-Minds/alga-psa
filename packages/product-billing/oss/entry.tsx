'use client';

import React from 'react';
import { FEATURE_MINIMUM_TIER, TIER_FEATURES } from '@alga-psa/types';
import { FeatureUpgradeNotice } from '@alga-psa/ui/components/tier-gating/FeatureUpgradeNotice';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

// OSS stub implementation for Billing features
export const BillingDashboard: React.FC = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="flex items-center justify-center h-64">
      <div className="text-center">
        <h2 className="text-xl font-semibold mb-2">{t('proFeature.title', { defaultValue: 'Pro feature' })}</h2>
        <p className="text-gray-600">
          {t('proFeature.billingFeatures', {
            defaultValue: 'Advanced billing features require Pro. Please upgrade to access this feature.',
          })}
        </p>
      </div>
    </div>
  );
};

export const InvoiceTemplates = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="flex items-center justify-center h-64">
      <div className="text-center">
        <h2 className="text-xl font-semibold mb-2">{t('proFeature.title', { defaultValue: 'Pro feature' })}</h2>
        <p className="text-gray-600">
          {t('proFeature.invoiceTemplates', {
            defaultValue: 'Custom invoice templates require Pro. Please upgrade to access this feature.',
          })}
        </p>
      </div>
    </div>
  );
};

export const PaymentProcessing = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="flex items-center justify-center h-64">
      <div className="text-center">
        <h2 className="text-xl font-semibold mb-2">{t('proFeature.title', { defaultValue: 'Pro feature' })}</h2>
        <p className="text-gray-600">
          {t('proFeature.paymentProcessing', {
            defaultValue: 'Advanced payment processing requires Pro. Please upgrade to access this feature.',
          })}
        </p>
      </div>
    </div>
  );
};

export const BillingReports = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="flex items-center justify-center h-64">
      <div className="text-center">
        <h2 className="text-xl font-semibold mb-2">{t('proFeature.title', { defaultValue: 'Pro feature' })}</h2>
        <p className="text-gray-600">
          {t('proFeature.billingReports', {
            defaultValue: 'Advanced billing reports require Pro. Please upgrade to access this feature.',
          })}
        </p>
      </div>
    </div>
  );
};

export const PaymentSettings = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="text-center py-8 text-muted-foreground">
      <p className="text-lg font-medium">{t('proFeature.title', { defaultValue: 'Pro feature' })}</p>
      <p className="mt-2 text-sm">
        {t('proFeature.paymentProviders', {
          defaultValue: 'Payment provider integration (Stripe) is available in AlgaPSA Pro.',
        })}
      </p>
    </div>
  );
};

export const StripeConnectionSettings: React.FC = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="text-center py-8 text-muted-foreground">
      <p className="text-lg font-medium">{t('proFeature.title', { defaultValue: 'Pro feature' })}</p>
      <p className="mt-2 text-sm">
        {t('proFeature.stripe', {
          defaultValue: 'Stripe payment integration is available in AlgaPSA Pro.',
        })}
      </p>
    </div>
  );
};

export const ContractSimulator = () => {
  const { t } = useTranslation('msp/contracts');
  return (
    <FeatureUpgradeNotice
      featureName={t('contractSimulator.featureName', { defaultValue: 'Contract simulator' })}
      requiredTier={FEATURE_MINIMUM_TIER[TIER_FEATURES.CONTRACT_SIMULATOR]}
    />
  );
};

export const ContractDraftSimulator = () => {
  const { t } = useTranslation('msp/contracts');
  return (
    <FeatureUpgradeNotice
      featureName={t('contractSimulator.featureName', { defaultValue: 'Contract simulator' })}
      requiredTier={FEATURE_MINIMUM_TIER[TIER_FEATURES.CONTRACT_SIMULATOR]}
    />
  );
};

export const PaymentSettingsConfig = () => {
  const { t } = useTranslation('msp/billing');
  return (
    <div className="text-center py-8 text-muted-foreground">
      <p className="text-lg font-medium">{t('proFeature.title', { defaultValue: 'Pro feature' })}</p>
      <p className="mt-2 text-sm">
        {t('proFeature.paymentSettings', {
          defaultValue: 'Payment settings configuration is available in AlgaPSA Pro.',
        })}
      </p>
    </div>
  );
};

// Community Edition inert stubs for Enterprise marketplace surfaces (never render in CE)
export const MarketplacePricingPoliciesPanel: React.FC = () => null;
export const ProductMarketplacePanel: React.FC<{
  serviceId: string;
  onCatalogPriceApplied?: () => void;
}> = () => null;
export const ContractItemMarketplacePanel: React.FC<{
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  disabled?: boolean;
  onApplied?: () => void;
}> = () => null;

// Default export
export default {
  BillingDashboard,
  InvoiceTemplates,
  PaymentProcessing,
  BillingReports,
  PaymentSettings,
  StripeConnectionSettings,
  ContractSimulator,
  ContractDraftSimulator,
  PaymentSettingsConfig,
  MarketplacePricingPoliciesPanel,
  ProductMarketplacePanel,
  ContractItemMarketplacePanel,
};
