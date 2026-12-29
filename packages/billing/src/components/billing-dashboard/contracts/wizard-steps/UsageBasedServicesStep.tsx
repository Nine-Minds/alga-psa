'use client';


import { BillingTimingField } from '../BillingTimingField';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import { ContractLineFrequencyResolution } from '../ContractLineFrequencyResolution';
import React, { useState, useEffect } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Input } from '@alga-psa/ui/components/Input';
import { UnitOfMeasureInput } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { ContractWizardData } from '../ContractWizard';
import { ServiceCatalogPicker, ServiceCatalogPickerItem } from '../ServiceCatalogPicker';
import { X, Activity, Coins } from 'lucide-react';
import { getCurrencySymbol } from '@alga-psa/core';
import { BillingFrequencyOverrideSelect } from '../BillingFrequencyOverrideSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listBucketBusinessHoursSchedules } from '@alga-psa/billing/actions/bucketPoolActions';
import { BucketPoolDraftEditor } from './BucketPoolDraftEditor';
import { alternateLineFrequency, applyAlternateLineFrequency } from './alternateLineFrequency';
import { resolveContractAuthoringRate } from '../../../../lib/contractAuthoringRate';

interface UsageBasedServicesStepProps {
  data: ContractWizardData;
  updateData: (data: Partial<ContractWizardData>) => void;
}

export function UsageBasedServicesStep({ data, updateData }: UsageBasedServicesStepProps) {
  const { t } = useTranslation('msp/contracts');
  const [bucketSchedules, setBucketSchedules] = React.useState<Array<{
    schedule_id: string;
    schedule_name: string;
    is_default: boolean;
  }>>([]);

  React.useEffect(() => {
    let isActive = true;
    void (async () => {
      try {
        const schedules = await listBucketBusinessHoursSchedules();
        if (isActive && Array.isArray(schedules)) {
          setBucketSchedules(schedules.map((schedule) => ({
            schedule_id: schedule.schedule_id,
            schedule_name: schedule.schedule_name,
            is_default: Boolean(schedule.is_default),
          })));
        }
      } catch {
        // The schedule list is a convenience for the after-hours rule; if it
        // cannot be loaded, the rule simply has no schedule to pick from.
      }
    })();
    return () => {
      isActive = false;
    };
  }, []);
  const [rateInputs, setRateInputs] = useState<Record<number, string>>({});
  // Legacy default_rate (untagged), shown as a hint when no service_prices row exists for the contract currency.
  const [legacyDefaultRates, setLegacyDefaultRates] = useState<Record<number, number | null>>({});
  const [missingCurrencyPrice, setMissingCurrencyPrice] = useState<Record<number, boolean>>({});

  useEffect(() => {
    const inputs: Record<number, string> = {};
    data.usage_services?.forEach((service, index) => {
      if (service.unit_rate !== undefined) {
        inputs[index] = (service.unit_rate / 100).toFixed(2);
      }
    });
    setRateInputs(inputs);
  }, [data.usage_services]);

  const handleAddService = () => {
    updateData({
      usage_services: [
        ...(data.usage_services ?? []),
        {
          service_id: '',
          service_name: '',
          unit_rate: undefined,
          unit_of_measure: '',
        },
      ],
    });
  };

  const handleRemoveService = (index: number) => {
    const next = (data.usage_services ?? []).filter((_, i) => i !== index);
    updateData({ usage_services: next });
  };

  const handleServiceChange = (index: number, item: ServiceCatalogPickerItem) => {
    const next = [...(data.usage_services ?? [])];
    // Shared authoring precedence: contract-currency price, then the
    // currency-untagged catalog default_rate, else manual entry.
    const resolved = resolveContractAuthoringRate(item, data.currency_code);
    const resolvedRate = resolved.rate ?? undefined;
    next[index] = {
      ...next[index],
      service_id: item.service_id,
      service_name: item.service_name,
      unit_rate: resolvedRate,
      unit_of_measure: item.unit_of_measure || next[index].unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label,
    };
    updateData({ usage_services: next });
    setLegacyDefaultRates((prev) => ({
      ...prev,
      [index]: item.default_rate > 0 ? item.default_rate : null,
    }));
    // A resolved catalog default still means there is no exact contract-currency
    // price, so the row keeps its provenance hint.
    setMissingCurrencyPrice((prev) => ({ ...prev, [index]: resolved.source !== 'currency-price' }));
  };

  const handleRateChange = (index: number, cents: number) => {
    const next = [...(data.usage_services ?? [])];
    const previousRate = next[index].unit_rate;
    next[index] = { ...next[index], unit_rate: cents };
    updateData({ usage_services: next });
    // A changed rate is the author's own value; stop attributing it to the
    // catalog. An unchanged blur keeps the provenance hint.
    if (previousRate !== cents) {
      setMissingCurrencyPrice((prev) => ({ ...prev, [index]: false }));
      setLegacyDefaultRates((prev) => ({ ...prev, [index]: null }));
    }
  };

  const handleUnitChange = (index: number, unit: string) => {
    const next = [...(data.usage_services ?? [])];
    next[index] = { ...next[index], unit_of_measure: unit };
    updateData({ usage_services: next });
  };

  const currencySymbol = getCurrencySymbol(data.currency_code);

  const formatCurrency = (cents: number | undefined) => {
    if (!cents) return `${currencySymbol}0.00`;
    return `${currencySymbol}${(cents / 100).toFixed(2)}`;
  };

  // The frequency lives on each line, and a resumed line's own value is what the
  // save writes, so the group control reads and writes those lines.
  const alternateBillingFrequency = alternateLineFrequency({
    groupFrequency: data.usage_billing_frequency,
    contractFrequency: data.billing_frequency,
    lines: data.usage_services ?? [],
  });

  return (
    <div className="space-y-6">
      <div className="mb-6">
        <h3 className="text-lg font-semibold mb-2">
          {t('wizardUsage.heading', { defaultValue: 'Usage-based services' })}
        </h3>
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('wizardUsage.description', {
            defaultValue: 'Configure services that are billed based on usage or consumption. Perfect for metered services like data transfer, API calls, or storage.',
          })}
        </p>
      </div>

      <div className="mb-6 space-y-1">
        <Label className="text-sm font-medium">
          {t('wizardUsage.billingTimingLabel', { defaultValue: 'Billing timing' })}
        </Label>
        <BillingTimingField id="usage-billing-timing" lineType="Usage" value="arrears" onChange={() => undefined} />
      </div>

      <div className="p-4 bg-[rgb(var(--color-accent-50))] border border-[rgb(var(--color-accent-200))] rounded-md mb-6">
        <p className="text-sm text-[rgb(var(--color-accent-800))]">
          <strong>{t('wizardUsage.explainer.title', { defaultValue: 'What are usage-based services?' })}</strong>{' '}
          {t('wizardUsage.explainer.description', {
            defaultValue: 'These services are billed based on actual consumption or usage metrics. Each unit consumed will be multiplied by the unit rate to calculate the invoice amount.',
          })}
        </p>
      </div>

      <div className="space-y-4">
        <Label className="text-sm flex items-center gap-2">
          <Activity className="h-4 w-4" />
          {t('wizardUsage.labels.services', { defaultValue: 'Services' })}
        </Label>

        {(data.usage_services ?? []).map((service, index) => (
          <div
            key={index}
            className="flex items-start gap-3 p-4 border border-[rgb(var(--color-border-200))] rounded-md bg-[rgb(var(--color-border-50))]"
          >
            <div className="flex-1 space-y-3">
              <div className="space-y-2">
                <Label htmlFor={`usage-service-${index}`} className="text-sm">
                  {t('wizardUsage.labels.serviceItem', {
                    defaultValue: 'Service {{index}}',
                    index: index + 1,
                  })}
                </Label>
                {service.cadence_owner && (
                  <ContractLineFrequencyResolution
                    lineId={`draft-usage_services-${index}`}
                    cadenceOwner={service.cadence_owner}
                    storedBillingFrequency={service.billing_frequency}
                    draftBillingFrequency={service.billing_frequency}
                    clientBillingCycle={data.client_billing_cycle}
                    onChange={(patch) => updateData({ usage_services: (data.usage_services ?? []).map((entry, i) => i === index ? { ...entry, ...patch } : entry) })}
                  />
                )}
                <ServiceCatalogPicker
                  id={`usage-service-${index}`}
                  value={service.service_id}
                  selectedLabel={service.service_name}
                  onSelect={(item) => handleServiceChange(index, item)}
                  itemKinds={['service']}
                  currencyCode={data.currency_code}
                  placeholder={t('wizardUsage.labels.selectServicePlaceholder', {
                    defaultValue: 'Select a service',
                  })}
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor={`unit-rate-${index}`} className="text-sm flex items-center gap-2 h-5">
                    <Coins className="h-3 w-3" />
                    {t('wizardUsage.labels.ratePerUnit', { defaultValue: 'Rate per unit' })}
                  </Label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[rgb(var(--color-text-400))]">
                      {currencySymbol}
                    </span>
                    <Input
                      id={`unit-rate-${index}`}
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
                      placeholder={t('wizardUsage.labels.ratePerUnitPlaceholder', { defaultValue: '0.00' })}
                      className="pl-10"
                    />
                  </div>
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {service.unit_rate
                      ? t('wizardUsage.labels.ratePerUnitValue', {
                        defaultValue: '{{rate}}/{{unit}}',
                        rate: formatCurrency(service.unit_rate),
                        unit: service.unit_of_measure || t('wizardUsage.values.defaultUnit', { defaultValue: 'unit' }),
                      })
                      : t('wizardUsage.labels.enterUnitRate', { defaultValue: 'Enter the unit rate' })}
                  </p>
                  {service.service_id && missingCurrencyPrice[index] ? (
                    legacyDefaultRates[index] ? (
                      <p className="text-xs text-[rgb(var(--color-text-400))]">
                        {t('wizardUsage.labels.catalogDefaultRateHint', {
                          defaultValue:
                            'No {{currency}} catalog price; using the catalog default rate.',
                          currency: data.currency_code,
                        })}
                      </p>
                    ) : (
                      <p className="text-xs text-amber-700">
                        {t('wizardUsage.labels.noCurrencyPriceEnterRate', {
                          defaultValue:
                            'No {{currency}} price in the catalog. Enter a unit rate.',
                          currency: data.currency_code,
                        })}
                      </p>
                    )
                  ) : null}
                </div>

                <div className="space-y-2">
                  <Label htmlFor={`unit-measure-${index}`} className="text-sm flex items-center gap-2 h-5">
                    {t('wizardUsage.labels.unitOfMeasure', { defaultValue: 'Unit of measure' })}
                  </Label>
                  <UnitOfMeasureInput
                    id={`unit-measure-${index}`}
                    value={service.unit_of_measure ?? ''}
                    onChange={(unit: string) => handleUnitChange(index, unit)}
                    loadCustomUnits={listTenantUnitsOfMeasure}
                    registerCustomUnit={registerTenantUnitOfMeasure}
                  />
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {t('wizardUsage.labels.unitOfMeasureHint', { defaultValue: 'Choose the unit this service bills on.' })}
                  </p>
                </div>
              </div>

            </div>

            <Button
              id={`remove-usage-service-${index}`}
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

        <CreateButton
          id="add-usage-service-button"
          type="button"
          variant="outline"
          onClick={handleAddService}
          className="w-full"
          label={t('wizardUsage.actions.addUsageBasedService', { defaultValue: 'Add usage-based service' })}
        />
      </div>

      {(data.usage_services?.length ?? 0) === 0 && (
        <div className="p-4 bg-[rgb(var(--color-border-50))] border border-[rgb(var(--color-border-200))] rounded-md">
          <p className="text-sm text-[rgb(var(--color-text-500))] text-center">
            {t('wizardUsage.emptyState', {
              defaultValue: 'No usage-based services added yet. Click “Add usage-based service” above or “Skip” if you don’t need consumption billing.',
            })}
          </p>
        </div>
      )}

      <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-muted p-4">
        <BucketPoolDraftEditor
          pools={(data.bucket_pools ?? []).filter((pool) => (pool.line_key ?? 'hourly') === 'usage')}
          lineServices={(data.usage_services ?? [])
            .filter((service) => service.service_id)
            .map((service) => ({
              service_id: service.service_id,
              service_name: service.service_name || service.service_id,
            }))}
          schedules={bucketSchedules}
          lineKey="usage"
          onChange={(pools) => {
            updateData({
              bucket_pools: [
                ...(data.bucket_pools ?? []).filter((pool) => (pool.line_key ?? 'hourly') !== 'usage'),
                ...pools,
              ],
            });
          }}
        />
      </div>

      {(data.usage_services?.length ?? 0) > 0 && (
        <Alert variant="info" className="mt-6">
          <AlertDescription>
            <h4 className="text-sm font-semibold mb-2">
              {t('wizardUsage.summary.title', { defaultValue: 'Usage-based summary' })}
            </h4>
            <div className="text-sm space-y-1">
              <p>
                <strong>{t('wizardUsage.summary.labels.services', { defaultValue: 'Services:' })}</strong>{' '}
                {data.usage_services?.length ?? 0}
              </p>
              <div className="mt-2 space-y-1">
                {data.usage_services?.map(
                  (service, idx) =>
                    service.unit_rate && (
                      <p key={idx} className="text-xs">
                        • {service.service_name || t('wizardUsage.labels.serviceItem', {
                          defaultValue: 'Service {{index}}',
                          index: idx + 1,
                        })}: {t('wizardUsage.labels.ratePerUnitValue', {
                          defaultValue: '{{rate}}/{{unit}}',
                          rate: formatCurrency(service.unit_rate),
                          unit: service.unit_of_measure || t('wizardUsage.values.defaultUnit', { defaultValue: 'unit' }),
                        })}
                      </p>
                    )
                )}
              </div>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* Under client cadence the engine bills one client period at a time and
          never reads the line frequency, so no alternate frequency is offered. */}
      {(data.usage_services?.length ?? 0) > 0 && (data.cadence_owner ?? 'client') !== 'client' && (
        <BillingFrequencyOverrideSelect
          contractBillingFrequency={data.billing_frequency}
          value={alternateBillingFrequency}
          onChange={(value) => updateData({
            usage_billing_frequency: value,
            // Written onto each line too: a resumed line's own frequency takes
            // precedence when the contract is saved, so leaving it would keep
            // billing the stored frequency while this control said otherwise.
            usage_services: applyAlternateLineFrequency(data.usage_services ?? [], value),
          })}
          label={t('wizardUsage.alternateFrequencyLabel', { defaultValue: 'Alternate billing frequency (optional)' })}
        />
      )}
    </div>
  );
}
