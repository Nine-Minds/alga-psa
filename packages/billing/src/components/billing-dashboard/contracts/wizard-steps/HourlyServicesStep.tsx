'use client';

import { BillingTimingField } from '../BillingTimingField';
import { ContractLineFrequencyResolution } from '../ContractLineFrequencyResolution';
import React, { useState, useEffect } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { Button } from '@alga-psa/ui/components/Button';
import { ContractWizardData } from '../ContractWizard';
import { ServiceCatalogPicker, ServiceCatalogPickerItem } from '../ServiceCatalogPicker';
import { Plus, X, Clock, Coins } from 'lucide-react';
import { getCurrencySymbol } from '@alga-psa/core';
import { BillingFrequencyOverrideSelect } from '../BillingFrequencyOverrideSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { listBucketBusinessHoursSchedules } from '@alga-psa/billing/actions/bucketPoolActions';
import { BucketPoolDraftEditor } from './BucketPoolDraftEditor';
import { alternateLineFrequency, applyAlternateLineFrequency } from './alternateLineFrequency';
import { resolveContractAuthoringRate } from '../../../../lib/contractAuthoringRate';
import { DEFAULT_HOURLY_MINUTES } from '../../../../constants/billing';
import { wholeMinutes } from '../../../../lib/billing/compute/hourlyTerms';
import { PrepaidBlockLinesEditor } from '../PrepaidBlockLinesEditor';

interface HourlyServicesStepProps {
  data: ContractWizardData;
  updateData: (data: Partial<ContractWizardData>) => void;
}

export function HourlyServicesStep({ data, updateData }: HourlyServicesStepProps) {
  const { t } = useTranslation('msp/contracts');
  const [bucketSchedules, setBucketSchedules] = React.useState<Array<{
    schedule_id: string;
    schedule_name: string;
    is_default: boolean;
  }>>([]);
  const [bucketScheduleLoadError, setBucketScheduleLoadError] = React.useState(false);

  React.useEffect(() => {
    let isActive = true;
    void (async () => {
      try {
        const schedules = await listBucketBusinessHoursSchedules();
        if (isActive && Array.isArray(schedules)) {
          setBucketScheduleLoadError(false);
          setBucketSchedules(schedules.map((schedule) => ({
            schedule_id: schedule.schedule_id,
            schedule_name: schedule.schedule_name,
            is_default: Boolean(schedule.is_default),
          })));
        }
      } catch {
        if (isActive) setBucketScheduleLoadError(true);
      }
    })();
    return () => {
      isActive = false;
    };
  }, []);
  const [rateInputs, setRateInputs] = useState<Record<number, string>>({});
  // Legacy default_rate (untagged) from service_catalog, shown as a hint when no currency-specific price exists.
  const [legacyDefaultRates, setLegacyDefaultRates] = useState<Record<number, number | null>>({});
  // Marks rows where the picked service has no service_prices row in the contract currency.
  const [missingCurrencyPrice, setMissingCurrencyPrice] = useState<Record<number, boolean>>({});

  useEffect(() => {
    const inputs: Record<number, string> = {};
    data.hourly_services.forEach((service, index) => {
      if (service.hourly_rate !== undefined) {
        inputs[index] = (service.hourly_rate / 100).toFixed(2);
      }
    });
    setRateInputs(inputs);
  }, [data.hourly_services]);

  const handleAddService = () => {
    updateData({
      hourly_services: [
        ...data.hourly_services,
        { service_id: '', service_name: '', hourly_rate: undefined },
      ],
    });
  };

  const handleRemoveService = (index: number) => {
    const next = data.hourly_services.filter((_, i) => i !== index);
    updateData({ hourly_services: next });
  };

  const handleServiceChange = (index: number, item: ServiceCatalogPickerItem) => {
    const next = [...data.hourly_services];
    // Shared authoring precedence: contract-currency price, then the
    // currency-untagged catalog default_rate, else manual entry.
    const resolved = resolveContractAuthoringRate(item, data.currency_code);
    const resolvedRate = resolved.rate ?? undefined;
    next[index] = {
      ...next[index],
      service_id: item.service_id,
      service_name: item.service_name,
      hourly_rate: resolvedRate,
    };
    updateData({ hourly_services: next });
    setLegacyDefaultRates((prev) => ({
      ...prev,
      [index]: item.default_rate > 0 ? item.default_rate : null,
    }));
    // A resolved catalog default still means there is no exact contract-currency
    // price, so the row keeps its provenance hint.
    setMissingCurrencyPrice((prev) => ({ ...prev, [index]: resolved.source !== 'currency-price' }));
  };

  const handleRateChange = (index: number, cents: number) => {
    const next = [...data.hourly_services];
    const previousRate = next[index].hourly_rate;
    next[index] = { ...next[index], hourly_rate: cents };
    updateData({ hourly_services: next });
    // A changed rate is the author's own value; stop attributing it to the
    // catalog. An unchanged blur keeps the provenance hint.
    if (previousRate !== cents) {
      setMissingCurrencyPrice((prev) => ({ ...prev, [index]: false }));
      setLegacyDefaultRates((prev) => ({ ...prev, [index]: null }));
    }
  };

  const currencySymbol = getCurrencySymbol(data.currency_code);

  const formatCurrency = (cents: number | undefined) => {
    if (!cents) return `${currencySymbol}0.00`;
    return `${currencySymbol}${(cents / 100).toFixed(2)}`;
  };

  const formatBillingFrequency = useFormatBillingFrequency();
<<<<<<< HEAD
  // The frequency lives on each line, and a resumed line's own value is what the
  // save writes, so the group control reads and writes those lines. A Prepaid
  // Block entry states its own frequency too, and the block editor offers no
  // control for it, so this control is where its schedule is chosen as well —
  // otherwise a resumed quarterly block read "same as contract" here and kept
  // billing quarterly whatever was picked.
  const alternateBillingFrequency = alternateLineFrequency({
    groupFrequency: data.hourly_billing_frequency,
    contractFrequency: data.billing_frequency,
    lines: [...data.hourly_services, ...(data.prepaid_block_drafts ?? [])],
  });
=======
  // The wizard prefills both fields, so these are what the created lines will
  // bill under; an untouched wizard state still has the shared default.
  const effectiveMinimumBillableTime = data.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES;
  const effectiveRoundUpToNearest = data.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES;
>>>>>>> origin/main
  const hasAlternateBillingFrequency =
    alternateBillingFrequency !== undefined &&
    alternateBillingFrequency !== data.billing_frequency;

  return (
    <div className="space-y-6">
      <div className="mb-6">
        <h3 className="text-lg font-semibold mb-2">
          {t('wizardHourly.heading', { defaultValue: 'Hourly Services' })}
        </h3>
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('wizardHourly.description', {
            defaultValue: 'Configure services that are billed based on time tracked. Perfect for T&M (Time & Materials) work.',
          })}
        </p>
      </div>

      <div className="mb-6 space-y-1">
        <Label className="text-sm font-medium">
          {t('wizardHourly.billingTimingLabel', { defaultValue: 'Billing Timing' })}
        </Label>
        <BillingTimingField id="hourly-billing-timing" lineType="Hourly" value="arrears" onChange={() => undefined} />
      </div>

      <div className="p-4 bg-[rgb(var(--color-accent-50))] border border-[rgb(var(--color-accent-200))] rounded-md mb-6">
        <p className="text-sm text-[rgb(var(--color-accent-800))]">
          <strong>{t('wizardHourly.explainer.title', { defaultValue: 'What are Hourly Services?' })}</strong>{' '}
          {t('wizardHourly.explainer.description', {
            defaultValue: 'These services are billed based on actual time tracked. Each time entry will be multiplied by the hourly rate to calculate the invoice amount.',
          })}
        </p>
      </div>

      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="minimum-billable-time" className="flex items-center gap-2 font-semibold">
            <Clock className="h-4 w-4" />
            {t('wizardHourly.minimumBillableTime.label', { defaultValue: 'Minimum Billable Time (minutes)' })}
          </Label>
          <Input
            id="minimum-billable-time"
            type="number"
            min="0"
            value={data.minimum_billable_time ?? ''}
            onChange={(event) =>
              updateData({
                minimum_billable_time: wholeMinutes(event.target.value),
              })
            }
            placeholder={t('wizardHourly.minimumBillableTime.placeholder', { defaultValue: '15' })}
          />
          <p className="text-xs text-[rgb(var(--color-text-400))]">
            {t('wizardHourly.minimumBillableTime.hint', {
              defaultValue: 'e.g., 15 minutes - any time entry less than this will be rounded up',
            })}
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="round-up-to" className="flex items-center gap-2 font-semibold">
            <Clock className="h-4 w-4" />
            {t('wizardHourly.roundUpToNearest.label', { defaultValue: 'Round Up To Nearest (minutes)' })}
          </Label>
          <Input
            id="round-up-to"
            type="number"
            min="0"
            value={data.round_up_to_nearest ?? ''}
            onChange={(event) =>
              updateData({
                round_up_to_nearest: wholeMinutes(event.target.value),
              })
            }
            placeholder={t('wizardHourly.roundUpToNearest.placeholder', { defaultValue: '15' })}
          />
          <p className="text-xs text-[rgb(var(--color-text-400))]">
            {t('wizardHourly.roundUpToNearest.hint', {
              defaultValue: 'e.g., 15 minutes - time entries will be rounded up to the nearest interval',
            })}
          </p>
        </div>
      </div>

      <div className="space-y-4">
        <Label className="flex items-center gap-2 font-semibold">
          <Clock className="h-4 w-4" />
          {t('wizardHourly.labels.hourlyServices', { defaultValue: 'Hourly Services' })}
        </Label>

        {data.hourly_services.map((service, index) => (
          <div
            key={index}
            className="flex items-start gap-3 p-4 border border-[rgb(var(--color-border-200))] rounded-md bg-[rgb(var(--color-border-50))]"
          >
            <div className="flex-1 space-y-3">
              <div className="space-y-2">
                <Label htmlFor={`hourly-service-${index}`} className="text-sm">
                  {t('wizardHourly.labels.serviceItem', {
                    defaultValue: 'Service {{index}}',
                    index: index + 1,
                  })}
                </Label>
                {service.cadence_owner && (
                  <ContractLineFrequencyResolution
                    lineId={`draft-hourly_services-${index}`}
                    cadenceOwner={service.cadence_owner}
                    storedBillingFrequency={service.billing_frequency}
                    draftBillingFrequency={service.billing_frequency}
                    clientBillingCycle={data.client_billing_cycle}
                    onChange={(patch) => updateData({ hourly_services: (data.hourly_services ?? []).map((entry, i) => i === index ? { ...entry, ...patch } : entry) })}
                  />
                )}
                <ServiceCatalogPicker
                  id={`hourly-service-${index}`}
                  value={service.service_id}
                  selectedLabel={service.service_name}
                  onSelect={(item) => handleServiceChange(index, item)}
                  itemKinds={['service']}
                  currencyCode={data.currency_code}
                  placeholder={t('wizardHourly.labels.selectServicePlaceholder', { defaultValue: 'Select a service' })}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`hourly-rate-${index}`} className="text-sm flex items-center gap-2">
                  <Coins className="h-3 w-3" />
                  {t('wizardHourly.labels.hourlyRate', { defaultValue: 'Hourly Rate' })}
                </Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[rgb(var(--color-text-400))]">
                    {currencySymbol}
                  </span>
                  <Input
                    id={`hourly-rate-${index}`}
                    type="text"
                    inputMode="decimal"
                    value={rateInputs[index] ?? ''}
                    onChange={(event) => {
                      const value = event.target.value.replace(/[^0-9.]/g, '');
                      const decimalCount = (value.match(/\./g) || []).length;
                      if (decimalCount <= 1) {
                        setRateInputs((prev) => ({ ...prev, [index]: value }));
                      }
                    }}
                    onBlur={() => {
                      const inputValue = rateInputs[index] ?? '';
                      if (inputValue.trim() === '' || inputValue === '.') {
                        setRateInputs((prev) => ({ ...prev, [index]: '' }));
                        handleRateChange(index, 0);
                      } else {
                        const dollars = parseFloat(inputValue) || 0;
                        const cents = Math.round(dollars * 100);
                        handleRateChange(index, cents);
                        setRateInputs((prev) => ({ ...prev, [index]: (cents / 100).toFixed(2) }));
                      }
                    }}
                    placeholder={t('wizardHourly.labels.hourlyRatePlaceholder', { defaultValue: '0.00' })}
                    className="pl-10"
                  />
                </div>
                <p className="text-xs text-[rgb(var(--color-text-400))]">
                  {service.hourly_rate
                    ? t('wizardHourly.labels.hourlyRatePerHour', {
                      defaultValue: '{{rate}}/hour',
                      rate: formatCurrency(service.hourly_rate),
                    })
                    : t('wizardHourly.labels.enterHourlyRate', { defaultValue: 'Enter the hourly rate' })}
                </p>
                {service.service_id && missingCurrencyPrice[index] ? (
                  legacyDefaultRates[index] ? (
                    <p className="text-xs text-[rgb(var(--color-text-400))]">
                      {t('wizardHourly.labels.catalogDefaultRateHint', {
                        defaultValue:
                          'No {{currency}} catalog price; using the catalog default rate.',
                        currency: data.currency_code,
                      })}
                    </p>
                  ) : (
                    <p className="text-xs text-amber-700">
                      {t('wizardHourly.labels.noCurrencyPriceEnterRate', {
                        defaultValue:
                          'No {{currency}} price in the catalog. Enter an hourly rate.',
                        currency: data.currency_code,
                      })}
                    </p>
                  )
                ) : null}
              </div>

            </div>

            <Button
              id={`remove-hourly-service-${index}`}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => handleRemoveService(index)}
              className="mt-8 text-[rgb(var(--color-destructive))] hover:text-[rgb(var(--color-destructive))] hover:bg-[rgb(var(--color-destructive)/0.1)]"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        ))}

        <Button
          id="add-hourly-service-button"
          type="button"
          variant="outline"
          onClick={handleAddService}
          className="w-full"
        >
          <Plus className="h-4 w-4 mr-2" />
          {t('wizardHourly.actions.addHourlyService', { defaultValue: 'Add Hourly Service' })}
        </Button>
      </div>

      {data.hourly_services.length === 0 && (
        <div className="p-4 bg-[rgb(var(--color-border-50))] border border-[rgb(var(--color-border-200))] rounded-md">
          <p className="text-sm text-[rgb(var(--color-text-500))] text-center">
            {t('wizardHourly.emptyState', {
              defaultValue: 'No hourly services added yet. Click “Add Hourly Service” above or “Skip” if you don’t need time & materials billing.',
            })}
          </p>
        </div>
      )}

      <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-muted p-4">
        <BucketPoolDraftEditor
          pools={(data.bucket_pools ?? []).filter((pool) => (pool.line_key ?? 'hourly') === 'hourly')}
          lineServices={data.hourly_services
            .filter((service) => service.service_id)
            .map((service) => ({
              service_id: service.service_id,
              service_name: service.service_name || service.service_id,
            }))}
          schedules={bucketSchedules}
          lineKey="hourly"
          currencyCode={data.currency_code || 'USD'}
          scheduleLoadError={bucketScheduleLoadError}
          onChange={(pools) => {
            updateData({
              bucket_pools: [
                ...(data.bucket_pools ?? []).filter((pool) => (pool.line_key ?? 'hourly') !== 'hourly'),
                ...pools,
              ],
            });
          }}
        />
      </div>

      <div className="rounded-lg border border-[rgb(var(--color-border-200))] p-4">
        <PrepaidBlockLinesEditor
          idPrefix="wizard-prepaid-block"
          lines={data.prepaid_block_drafts ?? []}
          onChange={(lines) => updateData({ prepaid_block_drafts: lines })}
          currencyCode={data.currency_code || 'USD'}
        />
      </div>

      {/* Under client cadence the engine bills one client period at a time and
          never reads the line frequency, so no alternate frequency is offered. */}
      {(data.hourly_services.length > 0 || (data.prepaid_block_drafts ?? []).length > 0)
        && (data.cadence_owner ?? 'client') !== 'client' && (
        <BillingFrequencyOverrideSelect
          contractBillingFrequency={data.billing_frequency}
          value={alternateBillingFrequency}
          onChange={(value) => updateData({
            hourly_billing_frequency: value,
            // Written onto each line too: a resumed line's own frequency takes
            // precedence when the contract is saved, so leaving it would keep
            // billing the stored frequency while this control said otherwise.
            hourly_services: applyAlternateLineFrequency(data.hourly_services, value),
            // Prepaid Block entries are resolved against their OWN frequency
            // first as well (contractWizardActions, block entry policy), so the
            // choice has to reach them or the save discards it.
            ...(data.prepaid_block_drafts
              ? { prepaid_block_drafts: applyAlternateLineFrequency(data.prepaid_block_drafts, value) }
              : {}),
          })}
          label={t('wizardHourly.alternateFrequencyLabel', { defaultValue: 'Alternate Billing Frequency (Optional)' })}
        />
      )}

      {data.hourly_services.length > 0 && (
        <Alert variant="info" className="mt-6">
          <AlertDescription>
            <h4 className="text-sm font-semibold mb-2">
              {t('wizardHourly.summary.title', { defaultValue: 'Hourly Services Summary' })}
            </h4>
            <div className="text-sm space-y-1">
              <p>
                <strong>{t('wizardHourly.summary.labels.services', { defaultValue: 'Services:' })}</strong>{' '}
                {data.hourly_services.length}
              </p>
<<<<<<< HEAD
              {data.minimum_billable_time !== undefined && (
                <p>
                  <strong>{t('wizardHourly.summary.labels.minimumTime', { defaultValue: 'Minimum Time:' })}</strong>{' '}
                  {t('wizardHourly.summary.values.minutes', {
                    defaultValue: '{{count}} minutes',
                    count: data.minimum_billable_time,
                  })}
                </p>
              )}
              {data.round_up_to_nearest !== undefined && (
                <p>
                  <strong>{t('wizardHourly.summary.labels.roundUp', { defaultValue: 'Round Up:' })}</strong>{' '}
                  {t('wizardHourly.summary.values.everyMinutes', {
                    defaultValue: 'Every {{count}} minutes',
                    count: data.round_up_to_nearest,
                  })}
                </p>
              )}
              {hasAlternateBillingFrequency && alternateBillingFrequency && (
=======
              {/* An explicit 0 is "none", not "0 minutes": say what will bill. */}
              <p>
                <strong>{t('wizardHourly.summary.labels.minimumTime', { defaultValue: 'Minimum Time:' })}</strong>{' '}
                {effectiveMinimumBillableTime === 0
                  ? t('wizardHourly.summary.values.noMinimum', { defaultValue: 'No minimum' })
                  : t('wizardHourly.summary.values.minutes', {
                      defaultValue: '{{count}} minutes',
                      count: effectiveMinimumBillableTime,
                    })}
              </p>
              <p>
                <strong>{t('wizardHourly.summary.labels.roundUp', { defaultValue: 'Round Up:' })}</strong>{' '}
                {effectiveRoundUpToNearest === 0
                  ? t('wizardHourly.summary.values.noRounding', { defaultValue: 'No rounding' })
                  : t('wizardHourly.summary.values.everyMinutes', {
                      defaultValue: 'Every {{count}} minutes',
                      count: effectiveRoundUpToNearest,
                    })}
              </p>
              {hasAlternateBillingFrequency && data.hourly_billing_frequency && (
>>>>>>> origin/main
                <p>
                  <strong>
                    {t('wizardHourly.summary.labels.alternateFrequency', {
                      defaultValue: 'Alternate Billing Frequency:',
                    })}
                  </strong>{' '}
                  {formatBillingFrequency(alternateBillingFrequency)}
                </p>
              )}
            </div>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
