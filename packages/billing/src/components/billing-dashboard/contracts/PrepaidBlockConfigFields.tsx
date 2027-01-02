'use client';

import React from 'react';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { formatCurrencyFromMinorUnits, fromMinorUnits } from '@alga-psa/core';
import { PREPAID_BLOCK_MAX_ROLLOVER_PERIODS } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  blockRatePerHourMinor,
  effectiveBlockPriceMinor,
  majorToMinor,
  minorToMajor,
  type PrepaidBlockConfigDraft,
  withIssueMode,
} from './prepaidBlockConfigDraft';

export interface PrepaidBlockCoveredService {
  service_id: string;
  service_name: string;
  /** Minor units of the contract currency; 0/undefined when not priced yet. */
  hourly_rate?: number;
  /**
   * Catalog price per hour in the contract currency (minor units), behind the
   * follow-catalog estimate. Null = the service has no catalog price; undefined =
   * unknown here, so the estimate falls back to `hourly_rate`.
   */
  catalog_hourly_rate?: number | null;
}

interface PrepaidBlockConfigFieldsProps {
  /** Prefix for element ids (e.g. `prepaid-block-<lineId>` or `custom-line-prepaid-block`). */
  idPrefix: string;
  value: PrepaidBlockConfigDraft;
  onChange: (next: PrepaidBlockConfigDraft) => void;
  /** contracts.currency_code; money is entered and stored in this currency. */
  currencyCode: string;
  coveredServices: PrepaidBlockCoveredService[];
  disabled?: boolean;
  /** Show the validation messages (after a submit attempt). */
  errors?: string[];
  /**
   * Contract templates are currency-neutral: the price is a plain amount (scaled by
   * `currencyCode`'s fraction digits) that takes the client's currency when a contract
   * is created from the template, so the label names no currency.
   */
  neutralPrice?: boolean;
}

/**
 * Editor for a Prepaid Block line's config: block size, price, sold-as service,
 * how blocks are issued (every billing period with rollover, or on consumption
 * triggers) and expiry. Used by the Create Custom dialog and the
 * line card's inline editor.
 */
export const PrepaidBlockConfigFields: React.FC<PrepaidBlockConfigFieldsProps> = ({
  idPrefix,
  value,
  onChange,
  currencyCode,
  coveredServices,
  disabled = false,
  errors = [],
  neutralPrice = false,
}) => {
  const { t } = useTranslation('msp/contracts');
  const { locale } = useFormatters();

  const soldAsId = value.soldAsServiceId ?? coveredServices[0]?.service_id ?? null;
  const soldAsService = coveredServices.find((s) => s.service_id === soldAsId);
  const catalogRate = soldAsService?.catalog_hourly_rate === undefined
    ? soldAsService?.hourly_rate
    : soldAsService.catalog_hourly_rate ?? undefined;
  const priceMinor = effectiveBlockPriceMinor(value, catalogRate);
  const noCatalogPrice = !value.priceManual && !neutralPrice && soldAsService?.catalog_hourly_rate === null;
  const hasExpiry = value.expiryMonths.trim() !== '';
  const isCadence = value.issueMode === 'cadence';
  const rateMinor = blockRatePerHourMinor(value.hours, priceMinor);
  // Templates are currency-neutral, so the per-hour rate is a plain amount there (no currency symbol).
  const rateText = rateMinor === undefined
    ? undefined
    : neutralPrice
      ? new Intl.NumberFormat(locale, {
        minimumFractionDigits: 0,
        maximumFractionDigits: 20,
      }).format(fromMinorUnits(rateMinor, locale, currencyCode))
      : formatCurrencyFromMinorUnits(rateMinor, locale, currencyCode);

  const set = (patch: Partial<PrepaidBlockConfigDraft>) => onChange({ ...value, ...patch });

  return (
    <div id={`${idPrefix}-fields`} className="space-y-field">
      <div className="grid gap-field md:grid-cols-2">
        <div className="space-y-label">
          <Label htmlFor={`${idPrefix}-hours`}>
            {t('prepaidBlock.fields.blockHours', { defaultValue: 'Block size (hours)' })}
          </Label>
          <NumericInput
            id={`${idPrefix}-hours`}
            disabled={disabled}
            maxDecimals={6}
            min={0}
            value={textToNumber(value.hours)}
            onChange={(hours) => set({ hours: numberToText(hours) })}
          />
          <p className="text-xs text-muted-foreground">
            {t('prepaidBlock.fields.blockHoursHelp', {
              defaultValue: 'Fractions are fine, for example 1.5 for 90 minutes.',
            })}
          </p>
        </div>

        <div className="space-y-fact">
          <div className="flex items-center justify-between gap-toolbar">
            <Label htmlFor={`${idPrefix}-follow-catalog`}>
              {t('prepaidBlock.fields.followCatalogPrice', { defaultValue: 'Follow the catalog price' })}
            </Label>
            <Switch
              id={`${idPrefix}-follow-catalog`}
              checked={!value.priceManual}
              disabled={disabled}
              onCheckedChange={(follow) =>
                set(follow ? { priceManual: false, priceMinor: undefined } : { priceManual: true, priceMinor })
              }
            />
          </div>
          <Label htmlFor={`${idPrefix}-price`}>
            {neutralPrice
              ? t('prepaidBlock.fields.blockPriceNeutral', { defaultValue: "Block price (in the client's currency)" })
              : t('prepaidBlock.fields.blockPrice', { defaultValue: 'Block price ({{currency}})', currency: currencyCode })}
          </Label>
          <CurrencyInput
            id={`${idPrefix}-price`}
            value={minorToMajor(priceMinor, currencyCode)}
            currencyCode={currencyCode}
            disabled={disabled}
            readOnly={!value.priceManual}
            aria-describedby={`${idPrefix}-price-help`}
            onChange={(major) => set({ priceMinor: majorToMinor(major, currencyCode), priceManual: true })}
          />
          <p id={`${idPrefix}-price-help`} className="text-xs text-muted-foreground">
            {value.priceManual
              ? t('prepaidBlock.fields.blockPriceCustomHelp', {
                defaultValue: 'Custom price. It is stored as entered and catalog price changes do not touch it.',
              })
              : t('prepaidBlock.fields.blockPriceCatalogHelp', {
                defaultValue: "Follows the catalog. Each block is priced at hours x the sold-as service's catalog price on the day it is issued, so scheduled price changes reach later blocks. Switch this off to set a custom price.",
              })}
          </p>
          {noCatalogPrice && (
            <p id={`${idPrefix}-price-no-catalog`} className="text-xs text-[rgb(var(--color-destructive))]">
              {t('prepaidBlock.fields.blockPriceNoCatalog', {
                defaultValue: 'The sold-as service has no catalog price in this currency yet. Add one, or switch off "Follow the catalog price" to set a custom one.',
              })}
            </p>
          )}
          {rateText !== undefined && (
            <p id={`${idPrefix}-rate-per-hour`} className="text-xs text-muted-foreground">
              {t('prepaidBlock.fields.ratePerHour', {
                defaultValue: 'Works out to {{rate}} per hour of the block.',
                rate: rateText,
              })}
            </p>
          )}
        </div>
      </div>

      {coveredServices.length > 1 && (
        <div className="space-y-label">
          <Label htmlFor={`${idPrefix}-sold-as`}>
            {t('prepaidBlock.fields.soldAs', { defaultValue: 'Invoice line is sold as' })}
          </Label>
          <CustomSelect
            id={`${idPrefix}-sold-as`}
            value={soldAsId ?? ''}
            disabled={disabled}
            onValueChange={(next) => set({ soldAsServiceId: next || null })}
            options={coveredServices.map((s) => ({ value: s.service_id, label: s.service_name }))}
          />
          <p className="text-xs text-muted-foreground">
            {t('prepaidBlock.fields.soldAsHelp', {
              defaultValue: 'Drives tax, GL and accounting export mapping for the block invoice line.',
            })}
          </p>
        </div>
      )}

      <div className="space-y-label">
        <Label htmlFor={`${idPrefix}-issue-mode`}>
          {t('prepaidBlock.fields.issueMode', { defaultValue: 'Issue blocks' })}
        </Label>
        <CustomSelect
          id={`${idPrefix}-issue-mode`}
          value={value.issueMode}
          disabled={disabled}
          onValueChange={(next) => onChange(withIssueMode(value, next === 'cadence' ? 'cadence' : 'consumption'))}
          options={[
            { value: 'cadence', label: t('prepaidBlock.fields.issueModeCadence', { defaultValue: 'Every billing period' }) },
            { value: 'consumption', label: t('prepaidBlock.fields.issueModeConsumption', { defaultValue: 'When the current block runs out or expires' }) },
          ]}
        />
      </div>

      {isCadence ? (
        <div className="space-y-field">
          <div className="space-y-label">
            <Label htmlFor={`${idPrefix}-rollover-periods`}>
              {t('prepaidBlock.fields.rolloverPeriods', { defaultValue: 'Unused hours' })}
            </Label>
            <CustomSelect
              id={`${idPrefix}-rollover-periods`}
              value={value.rolloverPeriods}
              disabled={disabled}
              onValueChange={(next) => set({ rolloverPeriods: next })}
              options={Array.from({ length: PREPAID_BLOCK_MAX_ROLLOVER_PERIODS + 1 }, (_, periods) => ({
                value: String(periods),
                label: periods === 0
                  ? t('prepaidBlock.fields.rolloverNone', { defaultValue: 'Expire at the end of the period' })
                  : t('prepaidBlock.fields.rolloverCarry', { defaultValue: 'Carry over {{count}} periods', count: periods }),
              }))}
            />
          </div>
          <p id={`${idPrefix}-cadence-note`} className="text-xs text-muted-foreground">
            {t('prepaidBlock.fields.cadenceNote', {
              defaultValue: "Billed in advance each period. Hours over the block bill at the line's hourly rate on the next invoice.",
            })}
          </p>
        </div>
      ) : (
        <>
        <div className="grid gap-field md:grid-cols-2">
          <div className="space-y-label">
            <Label htmlFor={`${idPrefix}-expiry-months`}>
              {t('prepaidBlock.fields.expiryMonths', { defaultValue: 'Expires after (months)' })}
            </Label>
            <NumericInput
              id={`${idPrefix}-expiry-months`}
              disabled={disabled}
              placeholder={t('prepaidBlock.fields.neverExpires', { defaultValue: 'Never expires' })}
              maxDecimals={0}
              min={1}
              max={120}
              value={textToNumber(value.expiryMonths)}
              onChange={(months) =>
                set({
                  expiryMonths: numberToText(months),
                  triggerOnExpiry: months === undefined ? false : value.triggerOnExpiry,
                })
              }
            />
            <p className="text-xs text-muted-foreground">
              {t('prepaidBlock.fields.expiryMonthsHelp', {
                defaultValue: 'Leave empty for hours that never expire. Unused hours are forfeited at expiry.',
              })}
            </p>
          </div>

          <div className="space-y-label">
            <Label htmlFor={`${idPrefix}-threshold`}>
              {t('prepaidBlock.fields.thresholdPercent', { defaultValue: 'Issue next block at usage (%)' })}
            </Label>
            <NumericInput
              id={`${idPrefix}-threshold`}
              disabled={disabled}
              placeholder={t('prepaidBlock.fields.noThreshold', { defaultValue: 'No threshold' })}
              maxDecimals={0}
              min={1}
              max={99}
              value={textToNumber(value.thresholdPercent)}
              onChange={(percent) => set({ thresholdPercent: numberToText(percent) })}
            />
          </div>
        </div>

        <div className="space-y-field rounded-md border border-[rgb(var(--color-border-200))] p-tile">
          <p className="text-sm font-medium">
            {t('prepaidBlock.fields.triggersHeading', { defaultValue: 'Invoice the next block when' })}
          </p>
          <div className="flex items-center justify-between gap-toolbar">
            <Label htmlFor={`${idPrefix}-trigger-exhaustion`}>
              {t('prepaidBlock.fields.triggerExhaustion', { defaultValue: 'The block runs out' })}
            </Label>
            <Switch
              id={`${idPrefix}-trigger-exhaustion`}
              checked={value.triggerOnExhaustion}
              disabled={disabled}
              onCheckedChange={(checked) => set({ triggerOnExhaustion: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-toolbar">
            <Label htmlFor={`${idPrefix}-trigger-expiry`}>
              {t('prepaidBlock.fields.triggerExpiry', { defaultValue: 'The block expires' })}
            </Label>
            <Switch
              id={`${idPrefix}-trigger-expiry`}
              checked={hasExpiry && value.triggerOnExpiry}
              disabled={disabled || !hasExpiry}
              onCheckedChange={(checked) => set({ triggerOnExpiry: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-field">
            <div>
              <Label htmlFor={`${idPrefix}-trigger-renewal`}>
                {t('prepaidBlock.fields.triggerRenewal', { defaultValue: 'The contract renews' })}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t('prepaidBlock.fields.triggerRenewalHint', {
                  defaultValue: 'Invoices a new block on each renewal (evergreen anniversary or activated renewal contract). Existing blocks keep their own expiry.',
                })}
              </p>
            </div>
            <Switch
              id={`${idPrefix}-trigger-renewal`}
              checked={value.triggerOnRenewal}
              disabled={disabled}
              onCheckedChange={(checked) => set({ triggerOnRenewal: checked })}
            />
          </div>
        </div>

        <div className="space-y-label">
          <Label htmlFor={`${idPrefix}-tier`}>
            {t('prepaidBlock.fields.tier', { defaultValue: 'Follow-on invoice' })}
          </Label>
          <CustomSelect
            id={`${idPrefix}-tier`}
            value={value.replenishmentTier}
            disabled={disabled}
            onValueChange={(next) => set({ replenishmentTier: next === 'auto_issue' ? 'auto_issue' : 'draft' })}
            options={[
              { value: 'draft', label: t('prepaidBlock.fields.tierDraft', { defaultValue: 'Create a draft for review' }) },
              { value: 'auto_issue', label: t('prepaidBlock.fields.tierAutoIssue', { defaultValue: 'Finalize and send automatically' }) },
            ]}
          />
        </div>
        </>
      )}

      {errors.length > 0 && (
        <ul id={`${idPrefix}-errors`} className="list-disc pl-indent text-sm text-destructive">
          {errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default PrepaidBlockConfigFields;
