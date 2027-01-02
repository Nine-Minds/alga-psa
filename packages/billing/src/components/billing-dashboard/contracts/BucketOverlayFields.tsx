'use client';

import React from 'react';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Label } from '@alga-psa/ui/components/Label';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Info, Coins } from 'lucide-react';
import { BucketOverlayInput } from './ContractWizard';
import { SellHourBlockNote } from './SellHourBlockNote';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

type BucketOverlayMode = 'hours' | 'usage';

interface BucketOverlayFieldsProps {
  mode: BucketOverlayMode;
  value: BucketOverlayInput;
  onChange: (next: BucketOverlayInput) => void;
  unitLabel?: string;
  disabled?: boolean;
  automationId?: string;
  billingFrequency?: string;
  /** Contract or template currency; the overage rate is in this currency's own minor units. Omit to use the tenant default. */
  currencyCode?: string;
}

export function BucketOverlayFields({
  mode,
  value,
  onChange,
  unitLabel,
  disabled = false,
  automationId,
  billingFrequency = 'monthly',
  currencyCode,
}: BucketOverlayFieldsProps) {
  const { t } = useTranslation('msp/contracts');
  const { fractionDigits } = useCurrencyFormat();
  const rateScale = 10 ** (currencyCode ? fractionDigits(currencyCode) : 2);
  const resolvedUnitLabel =
    mode === 'hours'
      ? t('bucketOverlay.units.hours', { defaultValue: 'hours' })
      : unitLabel && unitLabel.trim().length > 0
        ? unitLabel
        : t('bucketOverlay.units.units', { defaultValue: 'units' });

  const handleIncludedChange = (included: number | undefined) => {
    if (included === undefined) {
      onChange({
        ...value,
        total_minutes: undefined
      });
      return;
    }

    const totalMinutes =
      mode === 'hours'
        ? Math.round(included * 60)
        : Math.round(included);

    onChange({
      ...value,
      total_minutes: totalMinutes,
      billing_period: value.billing_period ?? (billingFrequency as 'monthly' | 'weekly')
    });
  };

  const handleOverageChange = (cents: number) => {
    onChange({
      ...value,
      overage_rate: cents,
      billing_period: value.billing_period ?? (billingFrequency as 'monthly' | 'weekly')
    });
  };

  const handleRolloverChange = (checked: boolean) => {
    onChange({
      ...value,
      allow_rollover: checked,
      billing_period: value.billing_period ?? (billingFrequency as 'monthly' | 'weekly')
    });
  };

  return (
    <div className="mt-field space-y-field rounded-md border border-primary-100 bg-primary-50 p-tile">
      <div className="space-y-toolbar">
        <div className="flex items-center gap-toolbar">
          <Label className="font-medium">
            {t('bucketOverlay.includedLabel', {
              defaultValue: 'Included {{units}}',
              units: resolvedUnitLabel,
            })}
          </Label>
          <Tooltip
            content={t('bucketOverlay.includedTooltip', {
              defaultValue: 'Amount of {{units}} included each billing period before overages apply.',
              units: resolvedUnitLabel,
            })}
          >
            <Info className="h-4 w-4 text-primary-500" />
          </Tooltip>
        </div>
        <NumericInput
          id={automationId ? `${automationId}-included` : undefined}
          data-automation-id={automationId ? `${automationId}-included` : undefined}
          disabled={disabled}
          maxDecimals={mode === 'hours' ? 2 : 0}
          min={0}
          step={mode === 'hours' ? 0.25 : 1}
          value={value.total_minutes == null
              ? undefined
              : mode === 'hours' ? value.total_minutes / 60 : value.total_minutes}
          onChange={handleIncludedChange}
        />
      </div>

      <div className="space-y-toolbar">
        <div className="flex items-center gap-toolbar">
          <Label className="font-medium flex items-center gap-toolbar">
            <Coins className="h-4 w-4 text-primary-500" />
            {t('bucketOverlay.overageRateLabel', { defaultValue: 'Overage rate' })}
            <span className="text-xs text-muted-foreground">
              / {mode === 'hours'
                ? t('bucketOverlay.units.hour', { defaultValue: 'hour' })
                : resolvedUnitLabel}
            </span>
          </Label>
          <Tooltip
            content={t('bucketOverlay.overageRateTooltip', {
              defaultValue: 'Charge applied for each {{unit}} beyond the included amount.',
              unit: mode === 'hours'
                ? t('bucketOverlay.units.hour', { defaultValue: 'hour' })
                : resolvedUnitLabel,
            })}
          >
            <Info className="h-4 w-4 text-primary-500" />
          </Tooltip>
        </div>
        <CurrencyInput
          id={automationId ? `${automationId}-overage` : undefined}
          data-automation-id={automationId ? `${automationId}-overage` : undefined}
          disabled={disabled}
          currencyCode={currencyCode}
          min={0}
          value={value.overage_rate === undefined ? undefined : value.overage_rate / rateScale}
          onChange={(rate) => handleOverageChange(Math.round((rate ?? 0) * rateScale))}
        />
      </div>

      <div className="flex items-start gap-toolbar pt-fact">
        <Checkbox
          id={automationId ? `${automationId}-rollover` : 'allow-rollover'}
          checked={value.allow_rollover ?? false}
          onChange={(event) => handleRolloverChange(event.currentTarget.checked)}
          disabled={disabled}
        />
        <div className="flex flex-col">
          <Label htmlFor={automationId ? `${automationId}-rollover` : 'allow-rollover'} className="font-medium">
            {t('bucketOverlay.rolloverLabel', {
              defaultValue: 'Allow unused {{units}} to roll over',
              units: resolvedUnitLabel,
            })}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t('bucketOverlay.rolloverDescription', {
              defaultValue: 'If enabled, any unused balance carries into the next period.',
            })}
          </p>
        </div>
      </div>

      {mode === 'hours' && (
        <SellHourBlockNote id={automationId ? `${automationId}-sell-hour-block-note` : 'bucket-overlay-sell-hour-block-note'} />
      )}
    </div>
  );
}
