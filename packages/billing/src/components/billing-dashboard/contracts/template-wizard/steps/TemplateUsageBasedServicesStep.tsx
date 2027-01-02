'use client';

import React from 'react';
import { BucketOverlayInput, TemplateWizardData } from '../TemplateWizard';
import { Label } from '@alga-psa/ui/components/Label';
import { ServiceCatalogPicker, ServiceCatalogPickerItem } from '../../ServiceCatalogPicker';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { UnitOfMeasureInput } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { BarChart3, X } from 'lucide-react';
import { TemplateServicePreviewSection } from '../TemplateServicePreviewSection';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import { BucketOverlayFields } from '../../BucketOverlayFields';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TemplateUsageBasedServicesStepProps {
  data: TemplateWizardData;
  updateData: (data: Partial<TemplateWizardData>) => void;
}

export function TemplateUsageBasedServicesStep({
  data,
  updateData,
}: TemplateUsageBasedServicesStepProps) {
  const { t } = useTranslation('msp/contracts');

  const handleAddService = () => {
    updateData({
      usage_services: [
        ...(data.usage_services ?? []),
        { service_id: '', service_name: '', unit_of_measure: '', bucket_overlay: undefined },
      ],
    });
  };

  const handleRemoveService = (index: number) => {
    const next = (data.usage_services ?? []).filter((_, i) => i !== index);
    updateData({ usage_services: next });
  };

  const handleServiceChange = (index: number, item: ServiceCatalogPickerItem) => {
    const next = [...(data.usage_services ?? [])];
    next[index] = {
      ...next[index],
      service_id: item.service_id,
      service_name: item.service_name,
      unit_of_measure: item.unit_of_measure || next[index].unit_of_measure || '',
    };
    updateData({ usage_services: next });
  };

  const handleUnitChange = (index: number, unit: string) => {
    const next = [...(data.usage_services ?? [])];
    next[index] = { ...next[index], unit_of_measure: unit };
    updateData({ usage_services: next });
  };

  const defaultOverlay = (billingFrequency: string): BucketOverlayInput => ({
    total_minutes: undefined,
    overage_rate: undefined,
    allow_rollover: false,
    billing_period: billingFrequency === 'weekly' ? 'weekly' : 'monthly',
  });

  const toggleBucketOverlay = (index: number, enabled: boolean) => {
    const next = [...(data.usage_services ?? [])];
    if (enabled) {
      const existing = next[index]?.bucket_overlay;
      next[index] = {
        ...next[index],
        bucket_overlay: existing ? { ...existing } : defaultOverlay(data.billing_frequency),
      };
    } else {
      next[index] = {
        ...next[index],
        bucket_overlay: undefined,
      };
    }
    updateData({ usage_services: next });
  };

  const updateBucketOverlay = (index: number, overlay: BucketOverlayInput) => {
    const next = [...(data.usage_services ?? [])];
    next[index] = {
      ...next[index],
      bucket_overlay: { ...overlay },
    };
    updateData({ usage_services: next });
  };

  // Build preview services list
  const previewServices = React.useMemo(() => {
    const items: Array<{
      id: string;
      name: string;
      serviceId: string;
    }> = [];

    // Add individual services
    for (const service of data.usage_services ?? []) {
      if (service.service_id) {
        items.push({
          id: `service-${service.service_id}`,
          name:
            service.service_name ||
            t('templateUsage.preview.unknownService', { defaultValue: 'Unknown service' }),
          serviceId: service.service_id,
        });
      }
    }

    return items;
  }, [data.usage_services, t]);

  const handlePreviewRemoveService = (itemId: string) => {
    if (itemId.startsWith('service-')) {
      // Remove individual service
      const serviceId = itemId.replace('service-', '');
      const serviceIndex = (data.usage_services ?? []).findIndex((s) => s.service_id === serviceId);
      if (serviceIndex !== -1) {
        handleRemoveService(serviceIndex);
      }
    }
  };

  return (
    <ReflectionContainer id="template-usage-services-step">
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
            {t('templateUsage.heading', { defaultValue: 'Usage-based services' })}
          </h3>
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('templateUsage.description', {
              defaultValue:
                "Select services that are billed based on usage or consumption. Rates will be determined by the service's pricing in the client's currency when the contract is created.",
            })}
          </p>
        </div>

        <div className="p-tile bg-accent-50 border border-accent-200 rounded-md mb-block">
          <p className="text-sm text-accent-900">
            <strong>
              {t('templateUsage.info.title', { defaultValue: 'What are usage-based services?' })}
            </strong>{' '}
            {t('templateUsage.info.description', {
              defaultValue:
                "These services are billed based on actual consumption or usage metrics. Each unit consumed is multiplied by the service's unit rate to calculate the invoice amount.",
            })}
          </p>
        </div>

        <TemplateServicePreviewSection
          services={previewServices}
          serviceType="usage"
          onRemoveService={handlePreviewRemoveService}
        />

        <div className="space-y-field">
          <Label className="flex items-center gap-toolbar">
            <BarChart3 className="h-4 w-4" />
            {t('templateUsage.fields.services', { defaultValue: 'Services' })}
          </Label>

          {(data.usage_services ?? []).map((service, index) => (
            <div
              key={index}
              className="flex items-start gap-field p-tile border border-[rgb(var(--color-border-200))] rounded-md bg-[rgb(var(--color-border-50))]"
            >
              <div className="flex-1 space-y-field">
                <div className="space-y-label">
                  <Label htmlFor={`template-usage-service-${index}`} className="text-sm">
                    {t('templateUsage.fields.serviceNumber', {
                      index: index + 1,
                      defaultValue: 'Service {{index}}',
                    })}
                  </Label>
                  <ServiceCatalogPicker
                    id={`template-usage-service-${index}`}
                    value={service.service_id}
                    selectedLabel={service.service_name}
                    onSelect={(item) => handleServiceChange(index, item)}
                    itemKinds={['service']}
                    placeholder={t('templateUsage.placeholders.selectService', {
                      defaultValue: 'Select a service',
                    })}
                  />
                </div>

                <div className="space-y-label">
                  <Label htmlFor={`template-unit-${index}`} className="text-sm">
                    {t('templateUsage.fields.unitOfMeasureOptional', {
                      defaultValue: 'Unit of measure (optional)',
                    })}
                  </Label>
                  <UnitOfMeasureInput
                    id={`template-unit-${index}`}
                    value={service.unit_of_measure ?? ''}
                    onChange={(unit: string) => handleUnitChange(index, unit)}
                    allowClear
                    loadCustomUnits={listTenantUnitsOfMeasure}
                    registerCustomUnit={registerTenantUnitOfMeasure}
                  />
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {t('templateUsage.help.unitOfMeasure', {
                      defaultValue: 'Override the default unit of measure for this service.',
                    })}
                  </p>
                </div>

                <div className="space-y-field pt-line border-t border-dashed border-blue-100">
                  <SwitchWithLabel
                    label={t('templateUsage.fields.setBucketAllocation', {
                      defaultValue: 'Set bucket allocation',
                    })}
                    checked={Boolean(service.bucket_overlay)}
                    onCheckedChange={(checked) => toggleBucketOverlay(index, Boolean(checked))}
                  />
                  {service.bucket_overlay && (
                    <BucketOverlayFields
                      mode="usage"
                      unitLabel={service.unit_of_measure}
                      value={service.bucket_overlay ?? defaultOverlay(data.billing_frequency)}
                      onChange={(next) => updateBucketOverlay(index, next)}
                      automationId={`template-usage-bucket-${index}`}
                      billingFrequency={data.billing_frequency}
                      currencyCode={data.currency_code || undefined}
                    />
                  )}
                </div>
              </div>

              <Button
                id={`template-usage-remove-service-${index}`}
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
            id="template-usage-add-service"
            type="button"
            variant="secondary"
            onClick={handleAddService}
            label={t('templateUsage.actions.addService', { defaultValue: 'Add service' })}
          />
        </div>
      </div>
    </ReflectionContainer>
  );
}
