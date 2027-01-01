'use client';
import { getNextContractServiceBoundary } from '@alga-psa/billing/actions/contractLineSemanticsActions';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';

import React, { useMemo, useState, useEffect } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { IContractLineService, IService, IContractLineFixedConfig } from '@alga-psa/types';
import { updateContractLineFixedConfig, getContractLineById } from '@alga-psa/billing/actions/contractLineAction';
import {
  IContractLineServiceConfiguration,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IContractLineServiceRateTier,
  IUserTypeRate
} from '@alga-psa/types';
import { updateContractLineService } from '@alga-psa/billing/actions/contractLineServiceActions';
import {
  getConfigurationForService,
  getConfigurationWithDetails
} from '@alga-psa/billing/actions/contractLineServiceConfigurationActions';
import type { UsageMeasurementMode } from '@alga-psa/types';
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider';
import { FormField } from '@alga-psa/ui/components/FormField';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { ServiceConfigurationPanel } from '../service-configurations/ServiceConfigurationPanel';
import {
  BucketOverlayInput,
  getBucketOverlay,
  upsertBucketOverlay,
  deleteBucketOverlay
} from '../../../actions/bucketOverlayActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContractLineServiceFormProps {
  planService: IContractLineService;
  services: IService[]; // services might need updating to include service_type_name if not already done
  // Removed serviceCategories prop
  onClose: () => void;
  onServiceUpdated: () => void;
}

// Removed IServiceCategory import

const ContractLineServiceForm: React.FC<ContractLineServiceFormProps> = ({
  planService,
  services,
  // Removed serviceCategories destructuring
  onClose,
  onServiceUpdated
}) => {
  const { t } = useTranslation('msp/contract-lines');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [contractLineBillingFrequency, setContractLineBillingFrequency] = useState<string | undefined>(undefined);
  const [contractLineMode, setContractLineMode] = useState<'Fixed' | 'Hourly' | 'Usage' | 'Bucket'>('Fixed');
  const tenant = useTenant()!;

  const service = services.find(s => s.service_id === planService.service_id);
  const mapContractLineTypeToMode = (
    lineType: string | null | undefined
  ): 'Fixed' | 'Hourly' | 'Usage' | 'Bucket' => {
    if (lineType === 'Hourly') return 'Hourly';
    if (lineType === 'Usage') return 'Usage';
    if (lineType === 'Bucket') return 'Bucket';
    return 'Fixed';
  };

  // State for configuration
  const [baseConfig, setBaseConfig] = useState<Partial<IContractLineServiceConfiguration>>({
    contract_line_id: planService.contract_line_id,
    service_id: planService.service_id,
    configuration_type: 'Fixed',
    quantity: planService.quantity ?? 1,
    custom_rate: planService.custom_rate
  });

  const [typeConfig, setTypeConfig] = useState<Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig> | null>(null);
  const [planFixedConfig, setPlanFixedConfig] = useState<Partial<IContractLineFixedConfig>>({
    enable_proration: false,
    billing_cycle_alignment: 'start'
  });
  const [rateTiers, setRateTiers] = useState<IContractLineServiceRateTier[]>([]);
  const [userTypeRates, setUserTypeRates] = useState<IUserTypeRate[]>([]);
  // Measurement mode is a semantic transition, not a plain column edit: the
  // saved value is compared against what was loaded so an unchanged mode never
  // runs the conversion guard, and a changed one always does.
  const [effectiveBoundary, setEffectiveBoundary] = useState<string | null>(null);
  const [initialMeasurementMode, setInitialMeasurementMode] = useState<UsageMeasurementMode>('additive');

  // Bucket overlay state
  const [bucketOverlay, setBucketOverlay] = useState<BucketOverlayInput | null>(null);
  const [initialBucketOverlay, setInitialBucketOverlay] = useState<BucketOverlayInput | null>(null);

  // Load existing configuration if available
  useEffect(() => {
    const loadConfiguration = async () => {
      if (!planService.contract_line_id || !planService.service_id) return;

      setIsLoading(true);
      try {
        // Fetch contract line to get billing frequency
        const contractLine = await getContractLineById(planService.contract_line_id);
        if (isReturnedActionError(contractLine)) {
          setError(getErrorMessage(contractLine));
          return;
        }
        if (contractLine) {
          setContractLineBillingFrequency(contractLine.billing_frequency);
          setContractLineMode(mapContractLineTypeToMode(contractLine.contract_line_type));
        }

        // Check if configuration exists
        const config = await getConfigurationForService(planService.contract_line_id, planService.service_id);
        if (isReturnedActionError(config)) {
          setError(getErrorMessage(config));
          return;
        }

        if (config) {
          // Load full configuration details
          const boundary = await getNextContractServiceBoundary(planService.contract_line_id);
          const configDetails = await getConfigurationWithDetails(config.config_id, typeof boundary === 'string' ? boundary : undefined);
          if (isReturnedActionError(configDetails)) {
            setError(getErrorMessage(configDetails));
            return;
          }
          const details: any = configDetails;

          setBaseConfig({
            ...configDetails.baseConfig,
            quantity: configDetails.baseConfig.quantity ?? planService.quantity,
            custom_rate: configDetails.baseConfig.custom_rate ?? planService.custom_rate
          });

          setTypeConfig(configDetails.typeConfig);
          if (typeof boundary === 'string') setEffectiveBoundary(boundary);
          setInitialMeasurementMode(
            (configDetails.typeConfig as Partial<IContractLineServiceUsageConfig> | null)?.measurement_mode === 'period_total'
              ? 'period_total'
              : 'additive'
          );

          // Set plan fixed config if available
          if (details.planFixedConfig) {
            setPlanFixedConfig(details.planFixedConfig);
          }

          if (configDetails.rateTiers) {
            setRateTiers(configDetails.rateTiers);
          }

          if (details.userTypeRates) {
            setUserTypeRates(details.userTypeRates);
          }
        } else {
          // No configuration exists, use defaults
          const defaultMode = mapContractLineTypeToMode(contractLine?.contract_line_type);
          setBaseConfig({
            contract_line_id: planService.contract_line_id,
            service_id: planService.service_id,
            configuration_type: defaultMode,
            quantity: planService.quantity ?? 1,
            custom_rate: planService.custom_rate
          });
        }

        // Load bucket overlay if this is an Hourly or Usage service
        if (service && (service.billing_method === 'hourly' || service.billing_method === 'usage')) {
          try {
            const overlay = await getBucketOverlay(planService.contract_line_id, planService.service_id);
            if (isActionMessageError(overlay) || isActionPermissionError(overlay)) {
              console.error('Error loading bucket overlay:', getErrorMessage(overlay));
              return;
            }
            if (overlay) {
              setBucketOverlay(overlay);
              setInitialBucketOverlay(overlay);
            }
          } catch (err) {
            console.error('Error loading bucket overlay:', err);
            // Don't fail the whole form if bucket overlay fails to load
          }
        }
      } catch (error) {
        console.error('Error loading service configuration:', error);
        setError(t('forms.serviceForm.errors.failedToLoadServiceConfiguration', {
          defaultValue: 'Failed to load service configuration',
        }));
      } finally {
        setIsLoading(false);
      }
    };

    loadConfiguration();
  }, [planService, service, t]);

  const handleConfigurationChange = (updates: Partial<IContractLineServiceConfiguration>) => {
    setBaseConfig(prev => ({ ...prev, ...updates }));
  };

  const defaultSource = useMemo<'catalog default' | 'contract override' | 'none'>(() => {
    const configuredCustomRate = baseConfig.custom_rate;
    if (configuredCustomRate !== undefined && configuredCustomRate !== null) {
      return 'contract override';
    }

    const catalogDefaultRate = service?.default_rate;
    if (catalogDefaultRate !== undefined && catalogDefaultRate !== null) {
      return 'catalog default';
    }

    return 'none';
  }, [baseConfig.custom_rate, service?.default_rate]);

  const handleTypeConfigChange = (
    type: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket',
    config: Partial<IContractLineServiceFixedConfig | IContractLineServiceHourlyConfig | IContractLineServiceUsageConfig | IContractLineServiceBucketConfig>
  ) => {
    setTypeConfig(config);
  };

  const handlePlanFixedConfigChange = (updates: Partial<IContractLineFixedConfig>) => {
    setPlanFixedConfig(prev => ({ ...prev, ...updates }));
  };

  const handleRateTiersChange = (tiers: IContractLineServiceRateTier[]) => {
    setRateTiers(tiers);
  };

  const handleUserTypeRatesChange = (rates: IUserTypeRate[]) => {
    setUserTypeRates(rates);
  };

  const handleSubmit = async () => {
    if (isSubmitting || isLoading) return;
    if (!planService.contract_line_id || !planService.service_id) {
      setError(t('forms.serviceForm.errors.missingPlanOrServiceInformation', {
        defaultValue: 'Missing plan or service information',
      }));
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const typeConfigToPersist = typeConfig || undefined;

      // Update the plan service with the new configuration
      const updateResult = await updateContractLineService(
        planService.contract_line_id,
        planService.service_id,
        {
          quantity: baseConfig.quantity,
          customRate: baseConfig.custom_rate,
          typeConfig: typeConfigToPersist && effectiveBoundary ? {...typeConfigToPersist, effective_period_start: effectiveBoundary} : typeConfigToPersist
        },
        rateTiers // Pass the rateTiers state here
      );
      if (isReturnedActionError(updateResult)) {
        setError(getErrorMessage(updateResult));
        setIsSubmitting(false);
        return;
      }

      // If this is a Fixed configuration, also update the plan fixed config
      if (baseConfig.configuration_type === 'Fixed') {
        const fixedConfigResult = await updateContractLineFixedConfig(
          planService.contract_line_id,
          planFixedConfig
        );
        if (isReturnedActionError(fixedConfigResult)) {
          setError(getErrorMessage(fixedConfigResult));
          setIsSubmitting(false);
          return;
        }
      }

      // Handle bucket overlay for Hourly and Usage services
      if (service && (service.billing_method === 'hourly' || service.billing_method === 'usage')) {
        const hadBucketOverlay = initialBucketOverlay !== null;
        const hasBucketOverlay = bucketOverlay !== null;

        if (hasBucketOverlay && bucketOverlay) {
          // Save or update bucket overlay
          const result = await upsertBucketOverlay(
            planService.contract_line_id,
            planService.service_id,
            bucketOverlay,
            baseConfig.quantity,
            baseConfig.custom_rate
          );
          if (isActionMessageError(result) || isActionPermissionError(result)) {
            setError(getErrorMessage(result));
            setIsSubmitting(false);
            return;
          }
        } else if (hadBucketOverlay && !hasBucketOverlay) {
          // Delete bucket overlay if it was removed
          const result = await deleteBucketOverlay(
            planService.contract_line_id,
            planService.service_id
          );
          if (isActionMessageError(result) || isActionPermissionError(result)) {
            setError(getErrorMessage(result));
            setIsSubmitting(false);
            return;
          }
        }
      }

      onServiceUpdated();
    } catch (error) {
      console.error('Error updating service:', error);
      setError(t('forms.serviceForm.errors.failedToUpdateService', {
        defaultValue: 'Failed to update service',
      }));
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={true}
      onClose={onClose}
      title={t('forms.serviceForm.title', { defaultValue: 'Edit service configuration' })}
      width="sections"
      footer={!isLoading && (
        <FormActions
          id="service-config-actions"
          form="service-config-form"
          mode="edit"
          cancelId="cancel-service-config-button"
          saveId="save-service-config-button"
          isSaving={isSubmitting}
          onCancel={onClose}
        />
      )}
    >
      <Form id="service-config-form" onSubmit={handleSubmit} error={error}>
        {effectiveBoundary && (baseConfig.configuration_type === 'Fixed' || baseConfig.configuration_type === 'Usage') && (
          <FormField
            label={t('forms.serviceForm.effectiveFrom', {defaultValue: 'Quantity or measurement change effective from'})}
            help={t('forms.serviceForm.effectiveHelp', { defaultValue: 'Changes take effect at this service-period boundary. Earlier periods retain their pricing and measurement.' })}
          >
            <DatePicker
              id="service-configuration-effective-boundary"
              clearable
              value={dateFromString(effectiveBoundary)}
              onChange={(date) => setEffectiveBoundary(dateToString(date))}
            />
          </FormField>
        )}

        {isLoading ? (
          <div className="py-empty text-center">
            {t('forms.serviceForm.loading', { defaultValue: 'Loading service configuration...' })}
          </div>
        ) : (
          <ServiceConfigurationPanel
            configuration={{
              ...baseConfig,
              configuration_type: baseConfig.configuration_type || contractLineMode
            }}
            service={service}
            effectiveMode={baseConfig.configuration_type || contractLineMode}
            defaultSource={defaultSource}
            typeConfig={typeConfig}
            planFixedConfig={planFixedConfig}
            rateTiers={rateTiers}
            userTypeRates={userTypeRates}
            onConfigurationChange={handleConfigurationChange}
            onTypeConfigChange={handleTypeConfigChange}
            onPlanFixedConfigChange={handlePlanFixedConfigChange}
            onRateTiersChange={handleRateTiersChange}
            onUserTypeRatesChange={handleUserTypeRatesChange}
            contractLineBillingFrequency={contractLineBillingFrequency}
            // Pass bucket overlay props
            bucketOverlay={bucketOverlay}
            onBucketOverlayChange={setBucketOverlay}
          />
        )}
      </Form>
    </Dialog>
  );
};

export default ContractLineServiceForm;
