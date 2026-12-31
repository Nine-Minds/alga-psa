'use client';

import React, { useState, useEffect } from 'react';
import { BaseServiceConfigPanel } from './BaseServiceConfigPanel';
import { FixedServiceConfigPanel } from './FixedServiceConfigPanel';
import { HourlyServiceConfigPanel } from './HourlyServiceConfigPanel';
import { UsageServiceConfigPanel } from './UsageServiceConfigPanel';
import { BucketServiceConfigPanel } from './BucketServiceConfigPanel';
import {
  IContractLineServiceConfiguration,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IContractLineServiceRateTier,
  IUserTypeRate
} from '@alga-psa/types';
import { IService, IContractLineFixedConfig } from '@alga-psa/types';
import { FormSection } from '@alga-psa/ui/components/FormSection';
import { FormField } from '@alga-psa/ui/components/FormField';
import { Switch } from '@alga-psa/ui/components/Switch';
import { BucketOverlayFields } from '../contracts/BucketOverlayFields';
import type { BucketOverlayInput } from '@alga-psa/billing/actions/bucketOverlayActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ServiceConfigurationPanelProps {
  configuration: Partial<IContractLineServiceConfiguration>;
  service?: IService;
  effectiveMode?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket';
  defaultSource?: 'catalog default' | 'contract override' | 'none';
  typeConfig?: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig> | null;
  planFixedConfig?: Partial<IContractLineFixedConfig>;
  rateTiers?: IContractLineServiceRateTier[];
  userTypeRates?: IUserTypeRate[];
  onConfigurationChange: (updates: Partial<IContractLineServiceConfiguration>) => void;
  onTypeConfigChange: (type: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket', config: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig>) => void;
  onPlanFixedConfigChange?: (updates: Partial<IContractLineFixedConfig>) => void;
  onRateTiersChange?: (tiers: IContractLineServiceRateTier[]) => void;
  onUserTypeRatesChange?: (rates: IUserTypeRate[]) => void;
  disabled?: boolean;
  contractLineBillingFrequency?: string;
  // Bucket overlay props
  bucketOverlay?: BucketOverlayInput | null;
  onBucketOverlayChange?: (overlay: BucketOverlayInput | null) => void;
}

export function ServiceConfigurationPanel({
  configuration,
  service,
  effectiveMode,
  defaultSource,
  typeConfig,
  planFixedConfig = {},
  rateTiers = [],
  userTypeRates = [],
  onConfigurationChange,
  onTypeConfigChange,
  onPlanFixedConfigChange = () => {},
  onRateTiersChange,
  onUserTypeRatesChange,
  disabled = false,
  contractLineBillingFrequency,
  bucketOverlay,
  onBucketOverlayChange
}: ServiceConfigurationPanelProps) {
  const { t } = useTranslation('msp/service-catalog');
  const [configurationType, setConfigurationType] = useState<'Fixed' | 'Hourly' | 'Usage' | 'Bucket'>(
    configuration.configuration_type || 'Fixed'
  );
  const [fixedConfig, setFixedConfig] = useState<Partial<IContractLineServiceFixedConfig>>(
    configurationType === 'Fixed' ? (typeConfig as Partial<IContractLineServiceFixedConfig>) || {} : {}
  );
  const [hourlyConfig, setHourlyConfig] = useState<Partial<IContractLineServiceHourlyConfig>>(
    configurationType === 'Hourly' ? (typeConfig as Partial<IContractLineServiceHourlyConfig>) || {} : {}
  );
  const [usageConfig, setUsageConfig] = useState<Partial<IContractLineServiceUsageConfig>>(
    configurationType === 'Usage' ? (typeConfig as Partial<IContractLineServiceUsageConfig>) || {} : {}
  );
  const [bucketConfig, setBucketConfig] = useState<Partial<IContractLineServiceBucketConfig>>(
    configurationType === 'Bucket' ? (typeConfig as Partial<IContractLineServiceBucketConfig>) || {} : {}
  );

  // Update local state when props change
  useEffect(() => {
    setConfigurationType(configuration.configuration_type || 'Fixed');

    if (typeConfig) {
      switch (configuration.configuration_type) {
        case 'Fixed':
          setFixedConfig(typeConfig as Partial<IContractLineServiceFixedConfig>);
          break;
        case 'Hourly':
          setHourlyConfig(typeConfig as Partial<IContractLineServiceHourlyConfig>);
          break;
        case 'Usage':
          setUsageConfig(typeConfig as Partial<IContractLineServiceUsageConfig>);
          break;
        case 'Bucket':
          setBucketConfig(typeConfig as Partial<IContractLineServiceBucketConfig>);
          break;
      }
    }
  }, [configuration, typeConfig]);

  const handleConfigurationChange = (updates: Partial<IContractLineServiceConfiguration>) => {
    onConfigurationChange(updates);
  };

  const handleTypeChange = (type: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket') => {
    setConfigurationType(type);
    onConfigurationChange({ configuration_type: type });

    // Reset type-specific config when changing types
    switch (type) {
      case 'Fixed':
        onTypeConfigChange(type, fixedConfig);
        break;
      case 'Hourly':
        onTypeConfigChange(type, hourlyConfig);
        break;
      case 'Usage':
        onTypeConfigChange(type, usageConfig);
        break;
      case 'Bucket':
        onTypeConfigChange(type, bucketConfig);
        break;
    }
  };

  const handleFixedConfigChange = (updates: Partial<IContractLineServiceFixedConfig>) => {
    const updatedConfig = { ...fixedConfig, ...updates };
    setFixedConfig(updatedConfig);
    onTypeConfigChange('Fixed', updatedConfig);
  };

  const handleHourlyConfigChange = (updates: Partial<IContractLineServiceHourlyConfig>) => {
    const updatedConfig = { ...hourlyConfig, ...updates };
    setHourlyConfig(updatedConfig);
    onTypeConfigChange('Hourly', updatedConfig);
  };

  const handleUsageConfigChange = (updates: Partial<IContractLineServiceUsageConfig>) => {
    const updatedConfig = { ...usageConfig, ...updates };
    setUsageConfig(updatedConfig);
    onTypeConfigChange('Usage', updatedConfig);
  };

  const handleBucketConfigChange = (updates: Partial<IContractLineServiceBucketConfig>) => {
    const updatedConfig = { ...bucketConfig, ...updates };
    setBucketConfig(updatedConfig);
    onTypeConfigChange('Bucket', updatedConfig);
  };

  const pricingTitle = {
    Fixed: t('fixedConfig.title', { defaultValue: 'Fixed price configuration' }),
    Hourly: t('hourlyConfig.title', { defaultValue: 'Hourly rate configuration' }),
    Usage: t('usageConfig.title', { defaultValue: 'Usage-based configuration' }),
    Bucket: t('bucketConfig.title', { defaultValue: 'Bucket hours configuration' }),
  }[configurationType];

  return (
    <>
      <FormSection
        title={t('serviceConfig.title', { defaultValue: 'Service configuration' })}
        description={t('serviceConfig.settingsDescription')}
      >
        <BaseServiceConfigPanel
          configuration={configuration}
          service={service}
          effectiveMode={effectiveMode || configurationType}
          defaultSource={defaultSource}
          onConfigurationChange={handleConfigurationChange}
          onTypeChange={handleTypeChange}
          showTypeSelector={true}
          disabled={disabled}
        />
      </FormSection>
      <FormSection title={pricingTitle} description={t('serviceConfig.pricingDescription')}>
        {configurationType === 'Fixed' && (
          <FixedServiceConfigPanel
            configuration={fixedConfig}
            planFixedConfig={planFixedConfig}
            quantity={configuration.quantity ?? null}
            isProduct={service?.item_kind === 'product'}
            onConfigurationChange={handleFixedConfigChange}
            onPlanFixedConfigChange={onPlanFixedConfigChange}
            disabled={disabled}
          />
        )}

        {configurationType === 'Hourly' && (
          <HourlyServiceConfigPanel
            configuration={hourlyConfig}
            userTypeRates={userTypeRates}
            onConfigurationChange={handleHourlyConfigChange}
            onUserTypeRatesChange={onUserTypeRatesChange}
            disabled={disabled}
          />
        )}

        {configurationType === 'Usage' && (
          <UsageServiceConfigPanel
            configuration={usageConfig}
            rateTiers={rateTiers}
            onConfigurationChange={handleUsageConfigChange}
            onRateTiersChange={onRateTiersChange}
            disabled={disabled}
          />
        )}

        {configurationType === 'Bucket' && (
          <BucketServiceConfigPanel
            configuration={bucketConfig}
            onConfigurationChange={handleBucketConfigChange}
            disabled={disabled}
            contractLineBillingFrequency={contractLineBillingFrequency}
          />
        )}

        {/* Bucket Overlay Section - Only for Hourly and Usage types */}
        {(configurationType === 'Hourly' || configurationType === 'Usage') && onBucketOverlayChange && (
          <div className="space-y-field pt-block border-t border-dashed border-gray-200">
            <FormField
              layout="inline"
              label={configurationType === 'Hourly'
                ? t('serviceConfig.bucketOverlay.recommendHours', {
                    defaultValue: 'Recommend bucket of hours',
                  })
                : t('serviceConfig.bucketOverlay.recommendUsage', {
                    defaultValue: 'Recommend bucket of consumption',
                  })}
            >
              <Switch
                id="service-config-bucket-enabled"
                checked={Boolean(bucketOverlay)}
                onCheckedChange={(checked) => {
                  if (checked) {
                    onBucketOverlayChange({
                      total_minutes: undefined,
                      overage_rate: undefined,
                      allow_rollover: false,
                      billing_period: contractLineBillingFrequency as 'weekly' | 'monthly' || 'monthly'
                    });
                  } else {
                    onBucketOverlayChange(null);
                  }
                }}
              />
            </FormField>
            {bucketOverlay && (
              <BucketOverlayFields
                mode={configurationType === 'Hourly' ? 'hours' : 'usage'}
                value={bucketOverlay}
                onChange={(overlay) => onBucketOverlayChange(overlay)}
                unitLabel={configurationType === 'Usage' ? service?.unit_of_measure : undefined}
                automationId={`service-config-bucket-overlay`}
                billingFrequency={contractLineBillingFrequency || 'monthly'}
              />
            )}
          </div>
        )}
      </FormSection>
    </>
  );
}
