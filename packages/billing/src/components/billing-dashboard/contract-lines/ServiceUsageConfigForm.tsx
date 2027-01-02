// server/src/components/billing-dashboard/contract-lines/ServiceUsageConfigForm.tsx
'use client';

import React from 'react';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { UnitOfMeasureInput } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Info } from 'lucide-react';
import { ServiceTierEditor, TierConfig } from './ServiceTierEditor'; // Import the tier editor and its config type
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';

// Define the shape of the configuration for a single service
export interface ServiceUsageConfig {
    base_rate?: number;
    unit_of_measure?: string;
    unit_code?: string;
    enable_tiered_pricing?: boolean;
    minimum_usage?: number;
    tiers?: TierConfig[]; // Use the imported TierConfig
}

// Define validation errors specific to one service's config
export type ServiceValidationErrors = {
    base_rate?: string;
    unit_of_measure?: string;
    minimum_usage?: string;
    tiers?: string; // Single string for tier-related errors for this service
};

interface ServiceUsageConfigFormProps {
    serviceId: string;
    serviceName: string;
    config: ServiceUsageConfig;
    validationErrors?: ServiceValidationErrors;
    saveAttempted: boolean;
    disabled?: boolean;
    onConfigChange: (serviceId: string, field: keyof ServiceUsageConfig, value: any) => void;
    onTiersChange: (serviceId: string, tiers: TierConfig[]) => void; // Specific handler for tiers array
    /** Contract currency code; drives the in-field symbol. */
    currencyCode: string;
}

export function ServiceUsageConfigForm({
    serviceId,
    serviceName, // Use serviceName for labels/IDs if needed
    config,
    validationErrors = {},
    saveAttempted,
    disabled = false,
    onConfigChange,
    onTiersChange,
    currencyCode,
}: ServiceUsageConfigFormProps) {
    const { t } = useTranslation('msp/contract-lines');
    const handleSwitchChange = (field: keyof ServiceUsageConfig) =>
        (checked: boolean) => {
            onConfigChange(serviceId, field, checked);
        };

    const handleUnitOfMeasureChange = (value: { code: string; label: string } | string) => {
        if (typeof value === 'string') return;
        onConfigChange(serviceId, 'unit_of_measure', value.label);
        onConfigChange(serviceId, 'unit_code', value.code);
    };

    const isTiered = config.enable_tiered_pricing ?? false;
    const unit = config.unit_of_measure || '';

    return (
        <div className="space-y-field">
            {/* Basic Usage Settings */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-field">
                <div>
                    <Label htmlFor={`usage-contract-line-base-rate-${serviceId}`} className="inline-flex items-center">
                        {t('forms.usageConfig.labels.defaultRatePerUnit', { defaultValue: 'Default rate per unit' })} { !isTiered && <span className="text-destructive">*</span>}
                        <Tooltip content={t('forms.usageConfig.tooltips.defaultRatePerUnit', {
                            defaultValue: 'Rate per unit (used if tiered pricing is off).',
                        })}>
                            <Info className="h-4 w-4 text-muted-foreground ml-toolbar cursor-help" />
                        </Tooltip>
                    </Label>
                    <CurrencyInput
                        id={`usage-contract-line-base-rate-${serviceId}`}
                        disabled={disabled || isTiered}
                        className={`${saveAttempted && validationErrors.base_rate ? 'border-red-500' : ''}`}
                        currencyCode={currencyCode}
                        min={0}
                        value={config.base_rate == null ? undefined : config.base_rate / 100}
                        onChange={(rate) => onConfigChange(serviceId, 'base_rate', rate === undefined ? undefined : Math.round(rate * 100))}
                    />
                    {saveAttempted && validationErrors.base_rate && <p className="text-sm text-red-500 mt-help">{validationErrors.base_rate}</p>}
                </div>
                <div>
                    <Label htmlFor={`usage-contract-line-unit-of-measure-${serviceId}`} className="inline-flex items-center">
                        {t('forms.usageConfig.labels.unitOfMeasure', { defaultValue: 'Unit of measure' })} <span className="text-destructive">*</span>
                        <Tooltip content={t('forms.usageConfig.tooltips.unitOfMeasure', {
                            defaultValue: 'e.g., GB, User, Device.',
                        })}>
                            <Info className="h-4 w-4 text-muted-foreground ml-toolbar cursor-help" />
                        </Tooltip>
                    </Label>
                    <UnitOfMeasureInput
                        id={`usage-contract-line-unit-of-measure-${serviceId}`}
                        value={{ code: config.unit_code || '', label: unit }}
                        onChange={handleUnitOfMeasureChange}
                        loadCustomUnits={listTenantUnitsOfMeasure}
                        registerCustomUnit={registerTenantUnitOfMeasure}
                        placeholder={t('forms.usageConfig.placeholders.selectUnit', { defaultValue: 'Select unit' })}
                        disabled={disabled}
                        serviceType="Usage" // Assuming Usage type for now
                        className={saveAttempted && validationErrors.unit_of_measure ? 'border-red-500' : ''}
                    />
                    <p className="mt-help text-xs text-muted-foreground">{t('forms.usageConfig.catalogUnitPrecedence', { defaultValue: 'The catalog unit takes precedence over this usage-config unit.' })}</p>
                    {saveAttempted && validationErrors.unit_of_measure && <p className="text-sm text-red-500 mt-fact">{validationErrors.unit_of_measure}</p>}
                </div>
                <div>
                    <Label htmlFor={`minimum-usage-${serviceId}`} className="inline-flex items-center">
                        {t('forms.usageConfig.labels.minimumUsage', { defaultValue: 'Minimum usage' })}
                        <Tooltip content={t('forms.usageConfig.tooltips.minimumUsage', {
                            defaultValue: 'Minimum billable units per period.',
                        })}>
                            <Info className="h-4 w-4 text-muted-foreground ml-toolbar cursor-help" />
                        </Tooltip>
                    </Label>
                    <NumericInput
                        id={`minimum-usage-${serviceId}`}
                        disabled={disabled}
                        className={saveAttempted && validationErrors.minimum_usage ? 'border-red-500' : ''}
                        maxDecimals={0}
                        min={0}
                        value={config.minimum_usage}
                        onChange={(usage) => onConfigChange(serviceId, 'minimum_usage', usage)}
                    />
                    {saveAttempted && validationErrors.minimum_usage && <p className="text-sm text-red-500 mt-help">{validationErrors.minimum_usage}</p>}
                </div>
            </div>
             <p className="text-xs text-muted-foreground pt-head">
                <span className="text-destructive">*</span>{' '}
                {t('forms.usageConfig.requiredFieldHint', { defaultValue: 'Indicates a required field.' })}
             </p>

            {/* Tiered Pricing Section */}
            <div className="space-y-field pt-block">
                <div className="flex items-center space-x-toolbar">
                    <Switch
                        id={`enable-tiered-pricing-${serviceId}`}
                        checked={isTiered}
                        onCheckedChange={handleSwitchChange('enable_tiered_pricing')}
                        disabled={disabled}
                    />
                    <Label htmlFor={`enable-tiered-pricing-${serviceId}`} className="cursor-pointer">
                        {t('forms.usageConfig.labels.enableTieredPricing', {
                            defaultValue: 'Enable tiered pricing for {{serviceName}}',
                            serviceName,
                        })}
                    </Label>
                </div>

                {isTiered && (
                    <ServiceTierEditor
                        serviceId={serviceId}
                        tiers={config.tiers || []}
                        unitOfMeasure={unit}
                        baseRate={config.base_rate} // Pass base rate for default new tier rate
                        validationError={saveAttempted ? validationErrors.tiers : undefined} // Only show tier error after save attempt
                        disabled={disabled}
                        onTiersChange={onTiersChange} // Pass the specific tier change handler
                    />
                )}
            </div>
        </div>
    );
}
