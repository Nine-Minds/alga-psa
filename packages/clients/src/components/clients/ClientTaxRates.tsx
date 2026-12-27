import React, { useState, useEffect } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { ITaxRate, IClientTaxRate } from '@alga-psa/types';
import { ITaxRegion } from '@alga-psa/types';
import { getActiveTaxRegionsAsync } from '../../lib/billingHelpers';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import Drawer from '@alga-psa/ui/components/Drawer'; // Correct: Use default import
import TaxRateCreateForm from './TaxRateCreateForm';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

import { useClientBillingWritePermissions } from './useClientBillingWritePermissions';

interface ClientTaxRatesProps {
    clientId: string;
    clientTaxRate: IClientTaxRate | null | undefined;
    taxRates: ITaxRate[];
    onAssignDefault: (taxRateId: string) => Promise<void>;
    onChangeDefault: (newTaxRateId: string) => Promise<void>;
    onTaxRateCreated: () => Promise<void>;
}

const ClientTaxRates: React.FC<ClientTaxRatesProps> = ({
    clientId,
    clientTaxRate,
    taxRates,
    onAssignDefault,
    onChangeDefault,
    onTaxRateCreated
}) => {
    const { canCreateTaxRate, canUpdateClient } = useClientBillingWritePermissions(clientId);
    const { t } = useTranslation('msp/clients');
    const [taxRegions, setTaxRegions] = useState<Pick<ITaxRegion, 'region_code' | 'region_name'>[]>([]);
    const [isLoadingTaxRegions, setIsLoadingTaxRegions] = useState(true);
    const [errorTaxRegions, setErrorTaxRegions] = useState<string | null>(null);
    const [selectedRateToAdd, setSelectedRateToAdd] = useState<string>('');
    const [isAssigning, setIsAssigning] = useState(false);
    const [isEditing, setIsEditing] = useState(false);
    const [selectedRateToChange, setSelectedRateToChange] = useState<string>('');
    const [isSavingChange, setIsSavingChange] = useState(false);
    const [isCreateDrawerOpen, setIsCreateDrawerOpen] = useState(false);

    useEffect(() => {
        const fetchTaxRegions = async () => {
            try {
                setIsLoadingTaxRegions(true);
                const regions = await getActiveTaxRegionsAsync();
                setTaxRegions(regions);
                setErrorTaxRegions(null);
            } catch (error) {
                console.error('Error loading tax regions:', error);
                setErrorTaxRegions(t('clientTaxRates.loadTaxRegionsError', { defaultValue: 'Failed to load tax regions.' }));
                setTaxRegions([]);
            } finally {
                setIsLoadingTaxRegions(false);
            }
        };
        fetchTaxRegions();
    }, [t]);

    const defaultTaxRateDetails = clientTaxRate
        ? taxRates.find(tr => tr.tax_rate_id === clientTaxRate.tax_rate_id)
        : null;

    const defaultTaxRegion = defaultTaxRateDetails
        ? taxRegions.find(reg => reg.region_code === defaultTaxRateDetails.region_code)
        : null;

    const regionName = defaultTaxRegion?.region_name || defaultTaxRateDetails?.region_code || t('clientTaxRates.na', { defaultValue: 'N/A' });
    const taxPercentage = defaultTaxRateDetails?.tax_percentage;
    const description = defaultTaxRateDetails?.description;

    const taxRateOptions = isLoadingTaxRegions ? [] : taxRates.map((taxRate): { value: string; label: string } => {
        const taxRegion = taxRegions.find(reg => reg.region_code === taxRate.region_code);
        const regionLabel = taxRegion?.region_name || taxRate.region_code || t('clientTaxRates.unknownRegion', { defaultValue: 'Unknown region' });
        return {
            value: taxRate.tax_rate_id || '',
            label: t('clientTaxRates.taxRateOption', {
                defaultValue: '{{regionLabel}} - {{percentage}}% ({{description}})',
                regionLabel,
                percentage: taxRate.tax_percentage,
                description: taxRate.description || t('clientTaxRates.noDescription', { defaultValue: 'No description' })
            })
        };
    });

    const handleAssignClick = async () => {
        if (!selectedRateToAdd) return;
        setIsAssigning(true);
        try {
            await onAssignDefault(selectedRateToAdd);
            setSelectedRateToAdd('');
        } catch (error) {
            console.error("Failed to assign default tax rate:", error);
        } finally {
            setIsAssigning(false);
        }
    };

    const handleSaveChangesClick = async () => {
        if (!selectedRateToChange || selectedRateToChange === clientTaxRate?.tax_rate_id) return;
        setIsSavingChange(true);
        try {
            await onChangeDefault(selectedRateToChange);
            setIsEditing(false);
        } catch (error) {
            console.error("Failed to change default tax rate:", error);
        } finally {
            setIsSavingChange(false);
        }
    };

    const handleCreateSuccess = async () => {
        setIsCreateDrawerOpen(false);
        toast.success(t('clientTaxRates.taxRateCreatedSuccess', { defaultValue: 'Tax rate created successfully.' }));
        await onTaxRateCreated();
    };

    const handleCreateError = (error: Error) => {
        console.error("Failed to create tax rate:", error);
        toast.error(t('clientTaxRates.taxRateCreateError', { defaultValue: 'Failed to create tax rate: {{message}}', message: error.message }));
    };

    return (
        <Card data-client-id={clientId}>
            <CardHeader>
                <CardTitle className="flex justify-between items-center">
                    <span>{t('clientTaxRates.title', { defaultValue: 'Default client tax rate' })}</span>
                    {defaultTaxRateDetails && !isEditing && (
                        <Button id="change-default-tax-rate-button" disabled={!canUpdateClient} variant="outline" size="sm" onClick={() => { setSelectedRateToChange(clientTaxRate?.tax_rate_id || ''); setIsEditing(true); }}>
                            {t('clientTaxRates.change', { defaultValue: 'Change' })}
                        </Button>
                    )}
                </CardTitle>
            </CardHeader>
            <CardContent>
                {isLoadingTaxRegions ? (
                    <p>{t('clientTaxRates.loadingTaxDetails', { defaultValue: 'Loading tax details...' })}</p>
                ) : errorTaxRegions ? (
                    <p className="text-red-600">{errorTaxRegions}</p>
                ) : defaultTaxRateDetails ? (
                    isEditing ? (
                        // Editing Mode
                        <div className="space-y-4">
                            <CustomSelect
                                value={selectedRateToChange}
                                onValueChange={setSelectedRateToChange}
                                options={taxRateOptions}
                                placeholder={t('clientTaxRates.selectNewDefaultRate', { defaultValue: 'Select new default rate' })}
                                disabled={isSavingChange}
                            />
                            <div className="flex justify-end gap-2">
                                {/* Removed DrawerTrigger wrapper */}
                                <Button id="create-new-tax-rate-button-editing" variant="outline" size="sm" disabled={!canCreateTaxRate} onClick={() => setIsCreateDrawerOpen(true)}>
                                    {t('clientTaxRates.createNewRate', { defaultValue: 'Create new tax rate' })}
                                </Button>
                                <Button id="cancel-change-tax-rate-button" variant="ghost" size="sm" onClick={() => setIsEditing(false)} disabled={isSavingChange}>
                                    {t('clientTaxRates.cancel', { defaultValue: 'Cancel' })}
                                </Button>
                                <Button
                                    id="save-change-tax-rate-button"
                                    size="sm"
                                    onClick={handleSaveChangesClick}
                                    disabled={!canUpdateClient || !selectedRateToChange || selectedRateToChange === clientTaxRate?.tax_rate_id || isSavingChange}
                                >
                                    {isSavingChange ? t('common:actions.saving') : t('clientTaxRates.saveChange', { defaultValue: 'Save change' })}
                                </Button>
                            </div>
                        </div>
                    ) : (
                        // Display Mode
                        <div className="space-y-2">
                            <div>
                                <span className="font-semibold text-sm text-gray-600">{t('clientTaxRates.region', { defaultValue: 'Region:' })}</span>
                                <span className="ml-2 text-sm">{regionName}</span>
                            </div>
                            <div>
                                <span className="font-semibold text-sm text-gray-600">{t('clientTaxRates.taxPercentage', { defaultValue: 'Tax percentage:' })}</span>
                                <span className="ml-2 text-sm">{taxPercentage !== undefined ? `${taxPercentage}%` : t('clientTaxRates.na', { defaultValue: 'N/A' })}</span>
                            </div>
                            <div>
                                <span className="font-semibold text-sm text-gray-600">{t('clientTaxRates.description', { defaultValue: 'Description:' })}</span>
                                <span className="ml-2 text-sm">{description || t('clientTaxRates.na', { defaultValue: 'N/A' })}</span>
                            </div>
                        </div>
                    )
                ) : (
                    // Assigning Mode
                    <div className="space-y-4">
                        <p className="mb-4">{t('clientTaxRates.noDefaultAssigned', { defaultValue: 'No default tax rate assigned.' })}</p>
                        <div className="flex items-center gap-4">
                            <div className="flex-1">
                                <CustomSelect
                                    value={selectedRateToAdd}
                                    onValueChange={setSelectedRateToAdd}
                                    options={taxRateOptions}
                                    placeholder={isLoadingTaxRegions ? t('clientTaxRates.loadingRates', { defaultValue: 'Loading rates...' }) : t('clientTaxRates.selectRateToAssign', { defaultValue: 'Select tax rate to assign' })}
                                    disabled={isLoadingTaxRegions || isAssigning}
                                />
                            </div>
                            <Button
                                id="assign-default-tax-rate-button"
                                onClick={handleAssignClick}
                                disabled={!canUpdateClient || !selectedRateToAdd || isAssigning}
                                size="default"
                            >
                                {isAssigning ? t('clientTaxRates.assigning', { defaultValue: 'Assigning...' }) : t('clientTaxRates.assignDefaultRate', { defaultValue: 'Assign default rate' })}
                            </Button>
                        </div>
                        <div className="flex justify-start">
                             {/* Removed DrawerTrigger wrapper */}
                            <Button id="create-new-tax-rate-button-assigning" variant="outline" size="sm" disabled={!canCreateTaxRate} onClick={() => setIsCreateDrawerOpen(true)}>
                                {t('clientTaxRates.createNewRate', { defaultValue: 'Create new tax rate' })}
                            </Button>
                        </div>
                    </div>
                )}
            </CardContent>

            {/* Drawer for Creating New Tax Rate */}
            <Drawer isOpen={canCreateTaxRate && isCreateDrawerOpen} onClose={() => setIsCreateDrawerOpen(false)} id="create-tax-rate-drawer">
                 {/* Use standard elements for header */}
                 <div className="p-4 border-b"> {/* Added padding and border */}
                    <h2 className="text-lg font-semibold">{t('clientTaxRates.createDrawerTitle', { defaultValue: 'Create new tax rate' })}</h2>
                    <p className="text-sm text-muted-foreground">{t('clientTaxRates.createDrawerDescription', { defaultValue: 'Enter the details for the new tax rate.' })}</p>
                 </div>
                <TaxRateCreateForm canCreate={canCreateTaxRate} onSuccess={handleCreateSuccess} onError={handleCreateError} onCancel={() => setIsCreateDrawerOpen(false)} />
            </Drawer>
        </Card>
    );
};

export default ClientTaxRates;
