'use client';

import React, { useMemo } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ServiceCatalogPicker, ServiceCatalogPickerItem } from '../../ServiceCatalogPicker';
import { X, Package } from 'lucide-react';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { TemplateWizardData } from '../TemplateWizard';
import { TemplateServicePreviewSection } from '../TemplateServicePreviewSection';
import { getRecurringAuthoringPreview } from '../../recurringAuthoringPreview';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { FixedServiceConfigPanel } from '../../../service-configurations/FixedServiceConfigPanel';
import { isUnitFixedService } from '../../../../../lib/fixedServiceBasis';

interface TemplateFixedFeeServicesStepProps {
  data: TemplateWizardData;
  updateData: (data: Partial<TemplateWizardData>) => void;
}

export function TemplateFixedFeeServicesStep({
  data,
  updateData,
}: TemplateFixedFeeServicesStepProps) {
  const { t } = useTranslation('msp/contracts');
  const cadenceOwnerOptions = useMemo(() => ([
    {
      value: 'client',
      label: t('templateFixed.cadenceOwner.client.label', {
        defaultValue: 'Invoice on client billing schedule',
      }),
      description: t('templateFixed.cadenceOwner.client.description', {
        defaultValue:
          'Use the client billing calendar so contracts created from this template stay aligned with the client billing cadence.',
      }),
    },
    {
      value: 'contract',
      label: t('templateFixed.cadenceOwner.contract.label', {
        defaultValue: 'Invoice on contract anniversary',
      }),
      description: t('templateFixed.cadenceOwner.contract.description', {
        defaultValue:
          'Use this contract line anniversary schedule. Contract cadence currently supports monthly, quarterly, semi-annual, and annual recurring billing.',
      }),
    },
  ]), [t]);
  const billingTimingOptions = useMemo(
    () => ([
      {
        value: 'arrears',
        label: t('templateFixed.billingTiming.arrears', {
          defaultValue: 'Arrears - invoice after the period closes',
        }),
      },
      {
        value: 'advance',
        label: t('templateFixed.billingTiming.advance', {
          defaultValue: 'Advance - invoice at the start of the period',
        }),
      },
    ]),
    [t]
  );

  const recurringPreview = getRecurringAuthoringPreview({
    cadenceOwner: data.cadence_owner,
    billingTiming: data.billing_timing,
    billingFrequency: data.billing_frequency,
    enableProration: data.enable_proration,
  }, t);

  const handleAddService = () => {
    updateData({
      fixed_services: [
        ...data.fixed_services,
        { service_id: '', service_name: '', quantity: 1, pricing_basis: 'bundle', unit_rate: undefined },
      ],
    });
  };

  const handleRemoveService = (index: number) => {
    const next = data.fixed_services.filter((_, i) => i !== index);
    updateData({ fixed_services: next });
  };

  const handleServiceChange = (index: number, item: ServiceCatalogPickerItem) => {
    const next = [...data.fixed_services];
    next[index] = {
      ...next[index],
      service_id: item.service_id,
      service_name: item.service_name,
    };
    updateData({ fixed_services: next });
  };

  const handleQuantityChange = (index: number, quantity: number) => {
    const next = [...data.fixed_services];
    next[index] = { ...next[index], quantity };
    updateData({ fixed_services: next });
  };

  const handleConfigurationChange = (
    index: number,
    updates: { pricing_basis?: 'bundle' | 'unit' | null; base_rate?: number | null },
  ) => {
    const next = [...data.fixed_services];
    const current = next[index];
    const pricingBasis: 'bundle' | 'unit' =
      updates.pricing_basis === 'unit' ? 'unit' : updates.pricing_basis === 'bundle' ? 'bundle' : (current.pricing_basis ?? 'bundle');
    // Switching to a bundle allocation drops the unit rate; an allocation
    // keeps its historical minimum of 1.
    const switchedToBundle = updates.pricing_basis === 'bundle' && current.pricing_basis === 'unit';
    next[index] = {
      ...current,
      pricing_basis: pricingBasis,
      unit_rate: pricingBasis === 'unit'
        ? (updates.base_rate !== undefined ? updates.base_rate : current.unit_rate)
        : undefined,
      quantity: switchedToBundle ? Math.max(1, current.quantity ?? 1) : current.quantity,
    };
    updateData({ fixed_services: next });
  };

  // Build preview services list
  const previewServices = React.useMemo(() => {
    const items: Array<{
      id: string;
      name: string;
      quantity?: number;
      recurringUnits?: boolean;
      serviceId: string;
    }> = [];

    // Add individual services
    for (const service of data.fixed_services) {
      if (service.service_id) {
        items.push({
          id: `service-${service.service_id}`,
          name:
            service.service_name ||
            t('templateFixed.preview.unknownService', { defaultValue: 'Unknown service' }),
          quantity: service.quantity ?? 1,
          recurringUnits: isUnitFixedService(service),
          serviceId: service.service_id,
        });
      }
    }

    return items;
  }, [data.fixed_services, t]);

  const handlePreviewQuantityChange = (itemId: string, quantity: number) => {
    if (itemId.startsWith('service-')) {
      const serviceId = itemId.replace('service-', '');
      const serviceIndex = data.fixed_services.findIndex((s) => s.service_id === serviceId);
      if (serviceIndex !== -1) {
        handleQuantityChange(serviceIndex, quantity);
      }
    }
  };

  const handlePreviewRemoveService = (itemId: string) => {
    if (itemId.startsWith('service-')) {
      // Remove individual service
      const serviceId = itemId.replace('service-', '');
      const serviceIndex = data.fixed_services.findIndex((s) => s.service_id === serviceId);
      if (serviceIndex !== -1) {
        handleRemoveService(serviceIndex);
      }
    }
  };

  return (
    <ReflectionContainer id="template-fixed-fee-services-step">
      <div className="space-y-field">
        <p className="text-xs text-[rgb(var(--color-text-400))]" data-automation-id="template-frequency-guidance">
          {t('templateBasics.help.billingFrequencyContractCadence', {
            defaultValue: "Applies when lines bill on the contract's own cadence.",
          })}
          {(data.cadence_owner ?? 'client') === 'client' ? ' ' + t('templateBasics.help.billingFrequencyFollowsClient', {
            defaultValue: "Lines that invoice on the client's billing schedule follow that client's billing cycle instead, or their billing profile's if it sets one; their rate is charged once per billing period.",
          }) : null}
        </p>

        <div className="mb-block">
          <h3 className="text-lg font-semibold mb-title">
            {t('templateFixed.heading', { defaultValue: 'Fixed fee services' })}
          </h3>
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('templateFixed.description', {
              defaultValue:
                'Configure services that are billed at a fixed rate each billing cycle. You can still track time, but billing is based on this flat amount.',
            })}
          </p>
        </div>

        <div className="grid gap-field sm:grid-cols-2">
          <div className="space-y-label">
            <Label htmlFor="template-fixed-invoice-title" className="text-sm">
              {t('templateFixed.invoiceTitleLabel', { defaultValue: 'Invoice title (optional)' })}
            </Label>
            <Input
              id="template-fixed-invoice-title"
              value={data.invoice_line_description ?? ''}
              onChange={(event) => updateData({ invoice_line_description: event.target.value })}
              placeholder={t('templateFixed.invoiceTitlePlaceholder', { defaultValue: 'Defaults to the line name' })}
            />
          </div>
          <div className="space-y-label">
            <Label htmlFor="template-fixed-invoice-subtitle" className="text-sm">
              {t('templateFixed.invoiceSubtitleLabel', { defaultValue: 'Invoice subtitle (optional)' })}
            </Label>
            <Input
              id="template-fixed-invoice-subtitle"
              value={data.invoice_line_subtitle ?? ''}
              onChange={(event) => updateData({ invoice_line_subtitle: event.target.value })}
              placeholder={t('templateFixed.invoiceSubtitlePlaceholder', {
                defaultValue: 'e.g. Managed endpoint and backup services',
              })}
            />
          </div>
        </div>

        <div className="p-tile bg-accent-50 border border-accent-200 rounded-md">
          <p className="text-sm text-accent-900">
            <strong>
              {t('templateFixed.info.title', { defaultValue: 'What are fixed fee services?' })}
            </strong>{' '}
            {t('templateFixed.info.description', {
              defaultValue:
                "These services have a set recurring price. You'll still track time entries for these services, but billing is based on the fixed rate, not hours worked.",
            })}
          </p>
        </div>

        <div className="space-y-field">
          <div>
            <Label className="text-sm font-medium">
              {t('templateFixed.cadenceOwner.label', { defaultValue: 'Cadence owner' })}
            </Label>
            <p className="text-xs text-[rgb(var(--color-text-400))] mt-label">
              {t('templateFixed.cadenceOwner.help', {
                defaultValue:
                  'Choose which schedule should define recurring service periods for contracts created from this template.',
              })}
            </p>
          </div>
          <RadioGroup
            id="template-wizard-cadence-owner"
            name="template-wizard-cadence-owner"
            options={cadenceOwnerOptions}
            value={data.cadence_owner ?? 'client'}
            onChange={(value) =>
              updateData({ cadence_owner: value as TemplateWizardData['cadence_owner'] })
            }
          />
        </div>

        <div className="grid gap-field md:grid-cols-2">
          <div className="space-y-label">
            <Label htmlFor="template-fixed-billing-timing" className="text-sm font-medium">
              {t('templateFixed.fields.billingTiming', { defaultValue: 'Billing timing for fixed-fee lines' })}
            </Label>
            <CustomSelect
              id="template-fixed-billing-timing"
              value={data.billing_timing ?? 'arrears'}
              onValueChange={(value) =>
                updateData({ billing_timing: value as TemplateWizardData['billing_timing'] })
              }
              options={billingTimingOptions.map((option) => ({
                value: option.value,
                label: option.label,
              }))}
              placeholder={t('templateFixed.placeholders.billingTiming', {
                defaultValue: 'Select billing timing',
              })}
            />
            <p className="text-xs text-[rgb(var(--color-text-400))]">
              {recurringPreview.firstInvoiceSummary}
            </p>
          </div>

          <div className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))] space-y-field">
            <div className="flex items-center justify-between">
              <Label htmlFor="template-fixed-enable-proration" className="text-sm font-medium">
                {t('templateFixed.fields.adjustPartialPeriods', {
                  defaultValue: 'Adjust for partial periods',
                })}
              </Label>
              <Switch
                id="template-fixed-enable-proration"
                checked={Boolean(data.enable_proration)}
                onCheckedChange={(checked) => updateData({ enable_proration: checked })}
              />
            </div>
            <p className="text-xs text-[rgb(var(--color-text-400))]">
              {t('templateFixed.help.adjustPartialPeriods', {
                defaultValue:
                  'Use this when contracts created from the template should scale the recurring fee if service starts or ends inside a period.',
              })}
            </p>
          </div>
        </div>

        <div className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))] space-y-head text-sm">
          <p>
            <strong>{t('templateFixed.preview.cadenceOwnerLabel', { defaultValue: 'Cadence owner:' })}</strong>{' '}
            {recurringPreview.cadenceOwnerLabel}
          </p>
          <p>{recurringPreview.cadenceOwnerSummary}</p>
          <p>
            <strong>{t('templateFixed.preview.billingTimingLabel', { defaultValue: 'Billing timing:' })}</strong>{' '}
            {recurringPreview.billingTimingLabel}
          </p>
          <p>{recurringPreview.billingTimingSummary}</p>
          <p>{recurringPreview.partialPeriodSummary}</p>
          <p>
            <strong>{recurringPreview.materializedPeriodsHeading}:</strong>
          </p>
          <p>{recurringPreview.materializedPeriodsSummary}</p>
          <ul className="list-disc pl-indent space-y-fact">
            {recurringPreview.materializedPeriods.map((period) => (
              <li key={`${period.servicePeriodLabel}:${period.invoiceWindowLabel}`}>
                <span>
                  <strong>{t('templateFixed.preview.serviceLabel', { defaultValue: 'Service:' })}</strong>{' '}
                  {period.servicePeriodLabel}
                </span>
                <span className="block">
                  <strong>
                    {t('templateFixed.preview.invoiceWindowLabel', { defaultValue: 'Invoice window:' })}
                  </strong>{' '}
                  {period.invoiceWindowLabel}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <TemplateServicePreviewSection
          services={previewServices}
          serviceType="fixed"
          onQuantityChange={handlePreviewQuantityChange}
          onRemoveService={handlePreviewRemoveService}
        />

        <div className="space-y-field">
          <Label className="flex items-center gap-toolbar">
            <Package className="h-4 w-4" />
            {t('templateFixed.fields.services', { defaultValue: 'Services' })}
          </Label>

          {data.fixed_services.map((service, index) => (
            <div
              key={index}
              className="flex items-start gap-field p-tile border border-[rgb(var(--color-border-200))] rounded-md bg-[rgb(var(--color-border-50))]"
            >
              <div className="flex-1 space-y-field">
                <div className="space-y-label">
                  <Label htmlFor={`template-fixed-service-${index}`} className="text-sm">
                    {t('templateFixed.fields.serviceNumber', {
                      index: index + 1,
                      defaultValue: 'Service {{index}}',
                    })}
                  </Label>
                  <ServiceCatalogPicker
                    id={`template-fixed-service-${index}`}
                    value={service.service_id}
                    selectedLabel={service.service_name}
                    onSelect={(item) => handleServiceChange(index, item)}
                    itemKinds={['service']}
                    placeholder={t('templateFixed.placeholders.selectService', {
                      defaultValue: 'Select a service',
                    })}
                  />
                </div>

                <div className="space-y-label">
                  <Label htmlFor={`template-fixed-quantity-${index}`} className="text-sm">
                    {isUnitFixedService(service)
                      ? t('templateFixed.fields.recurringQuantity', {
                          defaultValue: 'Recurring quantity',
                        })
                      : t('templateFixed.fields.quantityOptional', {
                          defaultValue: 'Quantity (optional)',
                        })}
                  </Label>
                  <NumericInput
                    id={`template-fixed-quantity-${index}`}
                    min={isUnitFixedService(service) ? 0 : 1}
                    value={service.quantity ?? (isUnitFixedService(service) ? 0 : 1)}
                    maxDecimals={0}
                    onChange={(quantity) => {
                      // An emptied field changes nothing; the quantity comes back when it is left.
                      if (quantity === undefined) return;
                      handleQuantityChange(index, isUnitFixedService(service) ? quantity : Math.max(1, quantity));
                    }}
                    className="w-24"
                  />
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {isUnitFixedService(service)
                      ? t('templateFixed.help.recurringQuantity', {
                          defaultValue:
                            'Starting seat/unit count. It can be adjusted when a contract is created from this template.',
                        })
                      : t('templateFixed.help.quantity', {
                          defaultValue: 'Suggested quantity when creating contracts',
                        })}
                  </p>
                </div>

                <FixedServiceConfigPanel
                  idPrefix={`template-fixed-${index}-`}
                  currencyCode={data.currency_code || undefined}
                  configuration={{ pricing_basis: service.pricing_basis ?? 'bundle', base_rate: service.unit_rate }}
                  quantity={service.quantity ?? 1}
                  planFixedConfig={{ enable_proration: data.enable_proration }}
                  onConfigurationChange={(updates) => handleConfigurationChange(index, updates)}
                  onPlanFixedConfigChange={() => undefined}
                  hideProration
                />

                {isUnitFixedService(service) && (
                  <p className="text-xs text-[rgb(var(--color-text-400))]" id={`template-fixed-unit-rate-help-${index}`}>
                    {t('templateFixed.help.unitRateOptional', {
                      defaultValue:
                        "Optional. Leave the unit rate empty to use this service's catalog price in the client's currency when a contract is created.",
                    })}
                  </p>
                )}
              </div>

              <Button
                id={`template-fixed-remove-service-${index}`}
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => handleRemoveService(index)}
                className="text-[rgb(var(--color-destructive))] hover:text-[rgb(var(--color-destructive))] hover:bg-[rgb(var(--color-destructive)/0.1)]"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ))}

          <CreateButton
            id="template-fixed-add-service"
            type="button"
            variant="secondary"
            onClick={handleAddService}
            label={t('templateFixed.actions.addService', { defaultValue: 'Add service' })}
          />
        </div>
      </div>
    </ReflectionContainer>
  );
}
