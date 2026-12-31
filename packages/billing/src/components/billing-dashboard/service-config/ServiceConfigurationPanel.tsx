'use client';

import React, { useState, useEffect } from 'react';
import { Card, CardHeader, CardContent, CardTitle, CardDescription } from '@alga-psa/ui/components/Card';
import { UnitOfMeasureInput, type UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { ServiceTaxSettings } from './ServiceTaxSettings';
import { ServiceRateTiers } from './ServiceRateTiers';
import { IService } from '@alga-psa/types';
import { getServiceById, updateService } from '@alga-psa/billing/actions/serviceActions';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface ServiceConfigurationPanelProps {
  serviceId: string;
  onUpdate?: () => void;
}

export function ServiceConfigurationPanel({ serviceId, onUpdate }: ServiceConfigurationPanelProps) {
  const { t } = useTranslation('msp/service-catalog');
  const { formatCurrency } = useFormatters();
  const [service, setService] = useState<IService | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchData = async () => {
      try {
        setLoading(true);
        setError(null);
        
        // Fetch service data
        const serviceData = await getServiceById(serviceId);
        if (isActionMessageError(serviceData) || isActionPermissionError(serviceData)) {
          setError(getErrorMessage(serviceData));
          setService(null);
          return;
        }
        if (serviceData) {
          setService(serviceData);
        } else {
          setError(t('serviceDetail.errors.notFound', { defaultValue: 'Service not found' }));
        }
      } catch (err) {
        console.error('Error fetching service:', err);
        setError(t('serviceDetail.errors.load', {
          defaultValue: 'Failed to load service configuration',
        }));
      } finally {
        setLoading(false);
      }
    };

    if (serviceId) {
      fetchData();
    }
  }, [serviceId, t]);

  const handleServiceUpdate = async () => {
    try {
      setLoading(true);
      const updatedService = await getServiceById(serviceId);
      if (isActionMessageError(updatedService) || isActionPermissionError(updatedService)) {
        setError(getErrorMessage(updatedService));
        setService(null);
        return;
      }
      if (updatedService) {
        setService(updatedService);
      }
      
      if (onUpdate) {
        onUpdate();
      }
    } catch (err) {
      console.error('Error refreshing service data:', err);
    } finally {
      setLoading(false);
    }
  };

  if (loading && !service) {
    return (
      <Card className="w-full">
        <CardContent className="pt-card-y">
          <div className="flex justify-center items-center h-40">
            <p className="text-muted-foreground">
              {t('serviceDetail.loading', { defaultValue: 'Loading service configuration...' })}
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (error || !service) {
    return (
      <Card className="w-full">
        <CardContent className="pt-card-y">
          <div className="flex justify-center items-center h-40">
            <p className="text-red-500">
              {error || t('serviceDetail.errors.notFound', { defaultValue: 'Service not found' })}
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-block">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>
            {t('serviceDetail.title', {
              serviceName: service.service_name,
              defaultValue: 'Service configuration: {{serviceName}}',
            })}
          </CardTitle>
          <CardDescription>
            {t('serviceDetail.description', {
              defaultValue: 'Configure service details, pricing, and tax settings',
            })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-block">
            <div>
              <h3 className="text-lg font-medium mb-head">
                {t('serviceDetail.sections.unitOfMeasure', {
                  defaultValue: 'Unit of measure',
                })}
              </h3>
              <UnitOfMeasureInput
                id={`service-config-unit-${service.service_id}`}
                value={{ code: service.unit_code || '', label: service.unit_of_measure }}
                onChange={async (value: UnitSelection | string) => {
                  if (typeof value === 'string') return;
                  const result = await updateService(service.service_id, { unit_of_measure: value.label, unit_code: value.code });
                  if (!isActionMessageError(result) && !isActionPermissionError(result)) await handleServiceUpdate();
                }}
                loadCustomUnits={listTenantUnitsOfMeasure}
                registerCustomUnit={registerTenantUnitOfMeasure}
                onSaveComplete={handleServiceUpdate}
                serviceType={service.service_type_name}
                required
              />
            </div>
            
            <div>
              <h3 className="text-lg font-medium mb-title">
                {t('serviceDetail.sections.baseRate', { defaultValue: 'Base rate' })}
              </h3>
              <p className="text-sm text-muted-foreground mb-head">
                {t('serviceDetail.baseRate.summary', {
                  rate: service.default_rate == null ? '—' : formatCurrency(
                    service.default_rate,
                    service.prices?.[0]?.currency_code || 'USD',
                  ),
                  unit: service.unit_of_measure,
                  defaultValue: '{{rate}} per {{unit}}',
                })}
              </p>
              <p className="text-sm text-muted-foreground">
                {t('serviceDetail.baseRate.help', {
                  defaultValue: 'The base rate can be overridden with quantity-based tiers below.',
                })}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      <ServiceTaxSettings 
        service={service} 
        onUpdate={handleServiceUpdate}
      />

      <ServiceRateTiers 
        service={service}
        onUpdate={handleServiceUpdate}
      />
    </div>
  );
}
