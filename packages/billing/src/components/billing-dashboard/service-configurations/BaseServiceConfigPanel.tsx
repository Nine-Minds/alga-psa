'use client'

import React, { useState, useEffect } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { Label } from '@alga-psa/ui/components/Label';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertCircle } from 'lucide-react';
import { IContractLineServiceConfiguration } from '@alga-psa/types';
import { IService } from '@alga-psa/types';
import { ConfigurationTypeSelector } from './ConfigurationTypeSelector';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface BaseServiceConfigPanelProps {
  configuration: Partial<IContractLineServiceConfiguration>;
  service?: IService;
  effectiveMode?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket';
  defaultSource?: 'catalog default' | 'contract override' | 'none';
  onConfigurationChange: (updates: Partial<IContractLineServiceConfiguration>) => void;
  onTypeChange?: (type: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket') => void;
  showTypeSelector?: boolean;
  className?: string;
  disabled?: boolean;
  error?: string | null;
}

export function BaseServiceConfigPanel({
  configuration,
  service,
  effectiveMode,
  defaultSource,
  onConfigurationChange,
  onTypeChange,
  showTypeSelector = true,
  className = '',
  disabled = false,
  error = null
}: BaseServiceConfigPanelProps) {
  const { t } = useTranslation('msp/service-catalog');
  const [validationErrors, setValidationErrors] = useState<{
    custom_rate?: string;
    quantity?: string;
  }>({});

  // Validate inputs when they change
  useEffect(() => {
    const errors: {
      custom_rate?: string;
      quantity?: string;
    } = {};

    if (configuration.custom_rate != null && configuration.custom_rate < 0) {
      errors.custom_rate = t('serviceConfig.fields.customRate.errorNegative', {
        defaultValue: 'Rate cannot be negative',
      });
    }

    if (configuration.quantity !== undefined && configuration.quantity < 0) {
      errors.quantity = t('serviceConfig.fields.quantity.errorNegative', {
        defaultValue: 'Quantity cannot be negative',
      });
    }

    setValidationErrors(errors);
  }, [configuration.custom_rate, configuration.quantity, t]);

  const handleTypeChange = (type: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket') => {
    if (onTypeChange) {
      onTypeChange(type);
    }
  };

  const formatModeLabel = (mode: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket') => {
    switch (mode) {
      case 'Fixed':
        return t('serviceConfig.modes.Fixed', { defaultValue: 'Fixed price' });
      case 'Hourly':
        return t('serviceConfig.modes.Hourly', { defaultValue: 'Hourly rate' });
      case 'Usage':
        return t('serviceConfig.modes.Usage', { defaultValue: 'Usage-based' });
      case 'Bucket':
        return t('serviceConfig.modes.Bucket', { defaultValue: 'Bucket hours' });
    }
  };

  const formatDefaultSource = (
    source: 'catalog default' | 'contract override' | 'none',
  ) => {
    switch (source) {
      case 'catalog default':
        return t('serviceConfig.defaultSources.catalog default', {
          defaultValue: 'catalog default',
        });
      case 'contract override':
        return t('serviceConfig.defaultSources.contract override', {
          defaultValue: 'contract override',
        });
      case 'none':
      default:
        return t('serviceConfig.defaultSources.none', { defaultValue: 'none' });
    }
  };

  return (
    <Card className={`p-card ${className}`}>
      <div className="space-y-field">
        <div className="flex justify-between items-center">
          <h3 className="text-md font-medium">
            {t('serviceConfig.title', { defaultValue: 'Service configuration' })}
          </h3>
          {service && (
            <div className="text-sm text-muted-foreground">
              {t('serviceConfig.serviceLabel', { defaultValue: 'Service' })}:{' '}
              <span className="font-medium">{service.service_name}</span>
            </div>
          )}
        </div>

        <div className="grid gap-toolbar sm:grid-cols-2 text-sm text-muted-foreground">
          <p>
            {t('serviceConfig.effectiveModeLabel', { defaultValue: 'Effective mode' })}:{' '}
            <span className="font-medium text-foreground">
              {formatModeLabel(effectiveMode || configuration.configuration_type || 'Fixed')}
            </span>
          </p>
          <p>
            {t('serviceConfig.defaultSourceLabel', { defaultValue: 'Default source' })}:{' '}
            <span className="font-medium text-foreground">
              {formatDefaultSource(defaultSource || 'none')}
            </span>
          </p>
        </div>
        
        {error && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        
        {showTypeSelector && onTypeChange && (
          <div>
            <Label>
              {t('serviceConfig.fields.configurationType', {
                defaultValue: 'Configuration type',
              })}
            </Label>
            <ConfigurationTypeSelector
              value={configuration.configuration_type || 'Fixed'}
              onChange={handleTypeChange}
              disabled={disabled}
              showWarningOnChange={!!configuration.config_id}
            />
          </div>
        )}
        
        <div className={`grid gap-field ${configuration.configuration_type !== 'Hourly' && configuration.configuration_type !== 'Usage' ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {/* Quantity - only shown for Fixed-style allocations. Hourly bills
              time entries and Usage bills recorded usage_tracking records, so
              neither consumes a configured quantity; showing one here would
              present a number billing ignores. */}
          {configuration.configuration_type !== 'Hourly' && configuration.configuration_type !== 'Usage' && (
            <div>
              <Label htmlFor="service-quantity">
                {t('serviceConfig.fields.quantity.label', { defaultValue: 'Quantity' })}
              </Label>
              <NumericInput
                id="service-quantity"
                disabled={disabled}
                className={validationErrors.quantity ? 'border-red-500' : ''}
                maxDecimals={0}
                min={0}
                value={configuration.quantity}
                onChange={(quantity) => onConfigurationChange({ quantity })}
              />
              {validationErrors.quantity ? (
                <p className="text-sm text-red-500 mt-help">{validationErrors.quantity}</p>
              ) : (
                <p className="text-sm text-muted-foreground mt-fact">
                  {t('serviceConfig.fields.quantity.help', {
                    defaultValue: 'Number of units of this service',
                  })}
                </p>
              )}
            </div>
          )}

          <div>
            <Label htmlFor="service-custom-rate">
              {t('serviceConfig.fields.customRate.label', {
                defaultValue: 'Custom rate',
              })}
            </Label>
            <CurrencyInput
              id="service-custom-rate"
              placeholder={
                service?.default_rate != null
                  ? t('serviceConfig.fields.customRate.placeholderDefault', {
                      rate: service.default_rate.toFixed(2),
                      defaultValue: 'Default: {{rate}}',
                    })
                  : undefined
              } // Display default as decimal
              disabled={disabled}
              className={validationErrors.custom_rate ? 'border-red-500' : ''}
              min={0}
              value={configuration.custom_rate}
              onChange={(rate) => onConfigurationChange({ custom_rate: rate ?? null })}
            />
            {validationErrors.custom_rate ? (
              <p className="text-sm text-red-500 mt-help">{validationErrors.custom_rate}</p>
            ) : (
              <p className="text-sm text-muted-foreground mt-fact">
                {service?.default_rate != null
                  ? t('serviceConfig.fields.customRate.helpUseDefault', {
                      rate: service.default_rate.toFixed(2),
                      defaultValue: 'Leave blank to use default rate ({{rate}})',
                    })
                  : t('serviceConfig.fields.customRate.helpCustom', {
                      defaultValue: 'Custom rate for this service',
                    })}
              </p>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
