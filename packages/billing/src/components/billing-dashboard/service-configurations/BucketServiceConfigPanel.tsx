'use client'

import React, { useState, useEffect } from 'react';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Card } from '@alga-psa/ui/components/Card';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { FormField } from '@alga-psa/ui/components/FormField';
import { IContractLineServiceBucketConfig } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useBillingFrequencyOptions, useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';

interface BucketServiceConfigPanelProps {
  configuration: Partial<IContractLineServiceBucketConfig>;
  onConfigurationChange: (updates: Partial<IContractLineServiceBucketConfig>) => void;
  className?: string;
  disabled?: boolean;
  contractLineBillingFrequency?: string;
}

export function BucketServiceConfigPanel({
  configuration,
  onConfigurationChange,
  className = '',
  disabled = false,
  contractLineBillingFrequency
}: BucketServiceConfigPanelProps) {
  const { t } = useTranslation('msp/service-catalog');
  const billingFrequencyOptions = useBillingFrequencyOptions();
  const formatBillingFrequency = useFormatBillingFrequency();
  const [totalMinutes, setTotalMinutes] = useState<number>(configuration.total_minutes || 0);
  const [billingPeriod, setBillingPeriod] = useState<string>(configuration.billing_period || 'monthly');
  const [overageRate, setOverageRate] = useState<number>(configuration.overage_rate || 0);
  const [allowRollover, setAllowRollover] = useState<boolean>(configuration.allow_rollover || false);
  const [validationErrors, setValidationErrors] = useState<{
    totalMinutes?: string;
    overageRate?: string;
  }>({});

  // Update local state when props change
  useEffect(() => {
    setTotalMinutes(configuration.total_minutes || 0);
    setBillingPeriod(configuration.billing_period || 'monthly');
    setOverageRate(configuration.overage_rate || 0);
    setAllowRollover(configuration.allow_rollover || false);
  }, [configuration]);

  // Validate inputs when they change
  useEffect(() => {
    const errors: {
      totalMinutes?: string;
      overageRate?: string;
    } = {};

    if (totalMinutes <= 0) {
      errors.totalMinutes = t('bucketConfig.fields.totalMinutes.errorPositive', {
        defaultValue: 'Total minutes must be greater than zero',
      });
    }

    if (overageRate < 0) {
      errors.overageRate = t('bucketConfig.fields.overageRate.errorNegative', {
        defaultValue: 'Overage rate cannot be negative',
      });
    }

    setValidationErrors(errors);
  }, [totalMinutes, overageRate, t]);

  const handleTotalMinutesChange = (minutes: number | undefined) => {
    const value = minutes ?? 0;
    setTotalMinutes(value);
    onConfigurationChange({ total_minutes: value });
  };

  const handleBillingPeriodChange = (value: string) => {
    setBillingPeriod(value);
    onConfigurationChange({ billing_period: value });
  };

  const handleOverageRateChange = (rate: number | undefined) => {
    const value = Math.round((rate ?? 0) * 100); // Store in cents
    setOverageRate(value);
    onConfigurationChange({ overage_rate: value });
  };

  const handleAllowRolloverChange = (checked: boolean) => {
    setAllowRollover(checked);
    onConfigurationChange({ allow_rollover: checked });
  };

  return (
    <Card className={`p-card ${className}`}>
      <div className="space-y-head">
        <h3 className="text-md font-medium">
          {t('bucketConfig.title', { defaultValue: 'Bucket hours configuration' })}
        </h3>
        
        <div className="grid gap-field">
          <FormField
            label={t('bucketConfig.fields.totalMinutes.label', { defaultValue: 'Total minutes' })}
            help={t('bucketConfig.fields.totalMinutes.help', {
              defaultValue: 'The total number of minutes included in this bucket contract line',
            })}
            error={validationErrors.totalMinutes}
          >
            <NumericInput
              id="bucket-total-minutes"
              disabled={disabled}
              maxDecimals={0}
              min={1}
              value={totalMinutes || undefined}
              onChange={handleTotalMinutesChange}
            />
          </FormField>

          <FormField label={t('bucketConfig.fields.billingPeriod.label', { defaultValue: 'Billing period' })}>
            <div className="space-y-head">
              <CustomSelect
                id="bucket-billing-period"
                options={billingFrequencyOptions}
                onValueChange={handleBillingPeriodChange}
                value={billingPeriod}
                placeholder={t('bucketConfig.fields.billingPeriod.placeholder', {
                  defaultValue: 'Select billing period',
                })}
                className="w-full"
                disabled={disabled}
              />
              {contractLineBillingFrequency && billingPeriod !== contractLineBillingFrequency ? (
                <p className="text-sm text-amber-600 mt-1 flex items-center gap-1">
                  <span className="font-semibold">
                    {t('bucketConfig.fields.billingPeriod.mismatchPrefix', {
                      defaultValue: 'Mismatch:',
                    })}
                  </span>
                  {t('bucketConfig.fields.billingPeriod.mismatch', {
                    billingPeriod: formatBillingFrequency(billingPeriod),
                    contractLineBillingFrequency: formatBillingFrequency(contractLineBillingFrequency),
                    defaultValue:
                      'Bucket billing period ({{billingPeriod}}) should match contract line billing frequency ({{contractLineBillingFrequency}})',
                  })}
                </p>
              ) : (
                <p className="text-sm text-muted-foreground mt-1">
                  {t('bucketConfig.fields.billingPeriod.help', {
                    defaultValue: 'The period over which the bucket hours are allocated',
                  })}
                </p>
              )}
            </div>
          </FormField>

          <FormField
            label={t('bucketConfig.fields.overageRate.label', { defaultValue: 'Overage rate' })}
            help={t('bucketConfig.fields.overageRate.help', {
              defaultValue: 'The hourly rate charged for hours used beyond the bucket limit',
            })}
            error={validationErrors.overageRate}
          >
            <CurrencyInput
              id="bucket-overage-rate"
              disabled={disabled}
              min={0}
              value={overageRate / 100}
              onChange={handleOverageRateChange}
            />
          </FormField>

          <FormField
            layout="inline"
            label={t('bucketConfig.fields.allowRollover', {
              defaultValue: 'Allow unused hours to roll over to next period',
            })}
          >
            <Switch
              id="bucket-allow-rollover"
              checked={allowRollover}
              onCheckedChange={handleAllowRolloverChange}
              disabled={disabled}
            />
          </FormField>
        </div>
      </div>
    </Card>
  );
}
