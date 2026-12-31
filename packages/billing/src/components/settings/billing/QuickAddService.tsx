'use client'
import React, { useState, useEffect, useMemo, useRef } from 'react'
import { Switch } from '@alga-psa/ui/components/Switch'
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button'
import { CreateButton } from '@alga-psa/ui/components/CreateButton'
import { Input } from '@alga-psa/ui/components/Input'
import { UnitOfMeasureInput, type UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput'
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions'
import CustomSelect from '@alga-psa/ui/components/CustomSelect'
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker'
import { EditableServiceTypeSelect } from '@alga-psa/ui/components/EditableServiceTypeSelect'
import { createServiceWithPricing, type CreateServiceInput, createServiceTypeInline, updateServiceTypeInline, deleteServiceTypeInline } from '@alga-psa/billing/actions/serviceActions'
import { getDefaultBillingSettings } from '@alga-psa/billing/actions/billingSettingsActions'
import { CURRENCY_OPTIONS } from '@alga-psa/core'
import { rateTextToMinorUnits } from '@alga-psa/billing/lib/currency/rateInput'
// Import getTaxRates and ITaxRate instead
import { getTaxRates } from '@alga-psa/billing/actions/taxRateActions'; // Removed getActiveTaxRegions
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { getTenantTaxSettings } from '@alga-psa/billing/actions/taxSettingsActions';
import {
  INHERIT_TAX_RATE_VALUE,
  NON_TAXABLE_VALUE,
  fromTaxRateSelectionValue,
  toTaxRateCreateField,
  toTaxRateSelectionValue,
} from './catalogTaxSelection';
import { ITaxRate, IServiceType, IService } from '@alga-psa/types'; // Removed ITaxRegion
// Note: getServiceCategories might be removable if categories are fully replaced by service types
import { getServiceCategories } from '@alga-psa/billing/actions/categoryActions'
import { IServiceCategory } from '@alga-psa/types'; // Added IServiceType
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider'
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling'
import { useTranslation } from '@alga-psa/ui/lib/i18n/client'

interface QuickAddServiceProps {
  onServiceAdded: () => void;
  allServiceTypes: { id: string; name: string }[];
  onServiceTypesChange: () => void; // Add callback to refresh service types
  // Optional controlled mode props for quick create integration
  isOpen?: boolean;
  onClose?: () => void;
  // Optional ID for the trigger button (to avoid duplicate IDs when multiple instances exist)
  triggerId?: string;
}

// Updated interface to use custom_service_type_id
// and tax_rate_id instead of old tax fields
interface ServiceFormData {
  service_name: string;
  custom_service_type_id: string; // Required for form state
  billing_method: 'fixed' | 'hourly' | 'usage' | '';
  unit_of_measure: string;
  unit_code: string;
  tax_rate_id?: string | null;
  description?: string | null;
  category_id?: string | null; // Added category field
  // Additional fields for form
  sku?: string;
  inventory_count?: number;
  seat_limit?: number;
  license_term?: string;
}

// Removed old SERVICE_TYPE_OPTIONS

// Removed hardcoded SERVICE_CATEGORY_OPTIONS - will use fetched categories instead

const LICENSE_TERM_OPTION_VALUES = ['monthly', 'annual', 'perpetual'] as const;
const BILLING_METHOD_OPTION_VALUES = ['fixed', 'hourly', 'usage'] as const;

export function QuickAddService({ onServiceAdded, allServiceTypes, onServiceTypesChange, isOpen, onClose, triggerId = 'add-service' }: QuickAddServiceProps) {
  const { t } = useTranslation('msp/billing-settings');
  // Support both controlled (isOpen/onClose) and uncontrolled (internal state) modes
  const isControlled = isOpen !== undefined;
  const [internalOpen, setInternalOpen] = useState(false)
  // A save may finish after the default resolves. Reset from the latest cached value.
  const defaultCurrency = useRef('');

  // In controlled mode, use external state; in uncontrolled mode, use internal state
  const dialogOpen = isControlled ? isOpen : internalOpen;
  const [hasLoadedDialogLookups, setHasLoadedDialogLookups] = useState(false);

  useEffect(() => {
    if (!dialogOpen || defaultCurrency.current) return;
    let cancelled = false;
    getDefaultBillingSettings()
      .then((settings) => {
        if (cancelled || isActionMessageError(settings) || isActionPermissionError(settings)) return;
        const currency = settings.defaultCurrencyCode;
        if (!currency) return;

        defaultCurrency.current = currency;
        setPrices((prev) => prev.map((price) =>
          price.currency_code ? price : { ...price, currency_code: currency }
        ));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [dialogOpen]);

  // Handler for closing the dialog - resets form state and calls appropriate close handler
  const handleDialogClose = () => {
    setPrices([{ currency_code: defaultCurrency.current, rate: 0 }]);
    setPriceInputs(['']);
    if (isControlled && onClose) {
      onClose();
    } else {
      setInternalOpen(false);
    }
  };
  const [triggerButton, setTriggerButton] = useState<HTMLButtonElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [categories, setCategories] = useState<IServiceCategory[]>([]) // Keep for now, might be replaced
  // State for tax rates instead of regions
  const [taxRates, setTaxRates] = useState<ITaxRate[]>([]);
  const [defaultTaxRateLabel, setDefaultTaxRateLabel] = useState<string | null>(null);
  // Renamed states back to focus only on tax rates
  const [isLoadingTaxRates, setIsLoadingTaxRates] = useState(true);
  const [errorTaxRates, setErrorTaxRates] = useState<string | null>(null);
  const tenant = useTenant()
  // State for multi-currency pricing (rate stored in cents)
  const [prices, setPrices] = useState<Array<{ currency_code: string; rate: number }>>([
    { currency_code: '', rate: 0 }
  ])
  // State for price input display values (allows temporary invalid states during editing)
  const [priceInputs, setPriceInputs] = useState<string[]>([''])
  const billingMethodOptions = useMemo(
    () =>
      BILLING_METHOD_OPTION_VALUES.map((value) => ({
        value,
        label:
          value === 'fixed'
            ? t('common.billingMethod.fixedFee', { defaultValue: 'Fixed fee' })
            : value === 'hourly'
              ? t('common.billingMethod.hourly', { defaultValue: 'Hourly' })
              : t('common.billingMethod.usage', { defaultValue: 'Usage' }),
      })),
    [t]
  )
  const licenseTermOptions = useMemo(
    () =>
      LICENSE_TERM_OPTION_VALUES.map((value) => ({
        value,
        label: t(`common.licenseTerm.${value}`, {
          defaultValue: value.charAt(0).toUpperCase() + value.slice(1),
        }),
      })),
    [t]
  )

  // Initialize service state
  const [serviceData, setServiceData] = useState<ServiceFormData>({
    service_name: '',
    custom_service_type_id: '',
    billing_method: '',
    unit_of_measure: '',
    unit_code: '',
    // is_taxable and region_code removed
    tax_rate_id: undefined, // undefined = inherit tenant default; null = non-taxable
    description: '',
    category_id: null, // Added
    sku: '',
    inventory_count: 0,
    seat_limit: 0,
    license_term: 'monthly'
  })
  const selectedServiceTypeName = useMemo(
    () => allServiceTypes.find((type) => type.id === serviceData.custom_service_type_id)?.name,
    [allServiceTypes, serviceData.custom_service_type_id]
  )

  // This useEffect might be removable if categories are fully replaced by service types
  useEffect(() => {
    if (!dialogOpen || hasLoadedDialogLookups) return;
    setHasLoadedDialogLookups(true);

    const fetchCategories = async () => {
      try {
        const fetchedCategories = await getServiceCategories()
        if (isActionMessageError(fetchedCategories) || isActionPermissionError(fetchedCategories)) {
          setError(getErrorMessage(fetchedCategories))
          setCategories([])
          return
        }
        setCategories(fetchedCategories)
      } catch (error) {
        console.error('Error fetching categories:', error)
        setError(t('quickAddService.errors.fetchCategories', {
          defaultValue: 'Failed to fetch categories'
        }))
      }
    }

    // Fetch tax rates instead of regions
    // Fetch only tax rates (as they contain description/region_code)
    const fetchTaxRates = async () => {
       setIsLoadingTaxRates(true);
       setErrorTaxRates(null);
       try {
           const rates = await getTaxRates();
           // Log fetched rates to confirm structure (optional, can be removed later)
           console.log('[QuickAddService] Fetched Tax Rates:', rates);
           if (isActionMessageError(rates) || isActionPermissionError(rates)) {
             setErrorTaxRates(getErrorMessage(rates));
             setTaxRates([]);
             return;
           }
           setTaxRates(rates);
       } catch (error) {
           console.error('Error loading tax rates:', error);
           const errorMessage = error instanceof Error
             ? error.message
             : t('quickAddService.errors.fetchTaxRates', {
                 defaultValue: 'Failed to load tax rates.'
               });
           setErrorTaxRates(errorMessage);
           setTaxRates([]); // Clear rates on error
       } finally {
           setIsLoadingTaxRates(false);
       }
    };

     fetchCategories(); // Keep fetching categories for now
     fetchTaxRates(); // Call fetchTaxRates
   }, [dialogOpen, hasLoadedDialogLookups, t]);

  // Fetch the tenant default separately so a late settings response can label
  // the inherit option without overwriting a user's explicit tax choice.
  useEffect(() => {
    if (!dialogOpen) return;
    let cancelled = false;
    getTenantTaxSettings()
      .then((settings) => {
        if (cancelled) return;
        if (isActionMessageError(settings) || isActionPermissionError(settings)) return;
        const rate = settings?.default_tax_rate;
        setDefaultTaxRateLabel(
          rate
            ? `${rate.description || rate.region_code} — ${Number(rate.tax_percentage).toFixed(2)}%`
            : null
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [dialogOpen]);

  const saving = useRef(false);
  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving.current) return;
    saving.current = true;
    setIsSaving(true);
    try {
      const normalizedPrices = prices
        .map((price, index) => {
          const rawInput = (priceInputs[index] ?? '').trim()
          if (rawInput === '') {
            return null
          }

          // Minor units are the currency's own, so a rate typed as 50 on a JPY price is
          // ¥50 — a fixed ×100 stored 5000 and the invoice billed ¥5,000.
          return { ...price, rate: rateTextToMinorUnits(rawInput, price.currency_code) }
        })
        .filter((p): p is { currency_code: string; rate: number } => p !== null)

      // Removed category_id validation

// Find the selected service type
const selectedServiceType = allServiceTypes.find(t => t.id === serviceData.custom_service_type_id);

if (!selectedServiceType) {
  setError(t('quickAddService.validation.selectedTypeNotFound', {
    defaultValue: 'Selected service type not found'
  }));
  return;
}

// Create base data without the service type IDs
// Use the first price as the default_rate
const primaryPrice = normalizedPrices[0] ?? prices[0];
const baseData = {
  service_name: serviceData.service_name,
  billing_method: serviceData.billing_method as 'fixed' | 'hourly' | 'usage', // Cast to remove empty string type
  default_rate: primaryPrice.rate,
  currency_code: primaryPrice.currency_code, // Include currency code
    unit_of_measure: serviceData.unit_of_measure,
    unit_code: serviceData.unit_code || (serviceData.billing_method === 'hourly' ? 'HUR' : serviceData.billing_method === 'fixed' ? 'C62' : undefined),
  // is_taxable and region_code removed
  // Inherit (undefined) omits the field so the server resolves the tenant
  // default; non-taxable is an explicit null; otherwise an explicit rate id.
  ...toTaxRateCreateField(serviceData.tax_rate_id),
  category_id: serviceData.category_id || null, // Use selected category_id from form
  description: serviceData.description || '', // Include description field
};

// Create the final data with the custom service type ID
// At this point, we've already validated that custom_service_type_id is not empty
const submitData: CreateServiceInput = {
  ...baseData,
  custom_service_type_id: serviceData.custom_service_type_id,
};

console.log('[QuickAddService] Submitting service data:', submitData);
console.log('[QuickAddService] Unit of measure value:', submitData.unit_of_measure);
const pricesToSave = normalizedPrices.length > 0 ? normalizedPrices : prices;
// One transaction: a failed price write cannot leave a service with no prices.
const createdService = await createServiceWithPricing(submitData, pricesToSave);
console.log('[QuickAddService] Service created successfully:', createdService);

if (isActionPermissionError(createdService)) {
  handleError(createdService.permissionError);
  return;
}
if (isActionMessageError(createdService)) {
  setError(getErrorMessage(createdService));
  return;
}


      onServiceAdded()
      // Close dialog - in controlled mode this is handled by parent via onServiceAdded callback
      if (!isControlled) {
        setInternalOpen(false);
      }
      // Reset form
      setServiceData({
        service_name: '',
        custom_service_type_id: '',
        billing_method: '',
        unit_of_measure: '',
        unit_code: '',
        description: '',
        // is_taxable and region_code removed
        tax_rate_id: undefined, // Reset to inherit tenant default
        category_id: null, // Reset category
        // Reset optional fields too
        sku: '',
        inventory_count: 0,
        seat_limit: 0,
        license_term: 'monthly'
      })
      setPrices([{ currency_code: defaultCurrency.current, rate: 0 }])
      setPriceInputs([''])
      setError(null)
    } catch (error) {
      console.error('[QuickAddService] Error creating service:', error)
      setError(t('quickAddService.errors.create', { defaultValue: 'Failed to create service' }))
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  }

  // Removed unused categoryOptions derived from fetched categories

  // Removed regionMap creation

  return (
    <>
      {/* Only render trigger button in uncontrolled mode */}
      {!isControlled && (
        <CreateButton
          ref={setTriggerButton}
          id={triggerId}
          onClick={() => setInternalOpen(true)}
          label={t('quickAddService.actions.trigger', { defaultValue: 'New service' })}
        />
      )}
      <Dialog
        isOpen={dialogOpen}
        onClose={handleDialogClose}
        title={t('quickAddService.dialog.title', { defaultValue: 'New service' })}
        footer={
          <FormActions
            id="quick-add-service"
            isSaving={isSaving}
            cancelId='cancel-button'
            saveId='save-button'
            mode="create"
            onCancel={handleDialogClose}
            form="quick-add-service-form"
          />
        }
      >
        <Form id="quick-add-service-form" onSubmit={handleSubmit} error={error ?? errorTaxRates}>
          <FormField
            label={t('quickAddService.fields.serviceName.label', { defaultValue: 'Service name' })}
            required
            error={!serviceData.service_name.trim()
              ? t('quickAddService.validation.serviceNameRequired', {
                defaultValue: 'Service name is required'
              })
              : null}
          >
            <Input
              id="serviceName"
              value={serviceData.service_name}
              onChange={(e) => setServiceData({ ...serviceData, service_name: e.target.value })}
              placeholder={t('quickAddService.fields.serviceName.placeholder', {
                defaultValue: 'Service name'
              })}
            />
          </FormField>

          {/* Updated to Service Type dropdown using EditableServiceTypeSelect */}
          <FormField
            label={t('quickAddService.fields.serviceType.label', {
              defaultValue: 'Service type'
            })}
            required
            error={(!serviceData.custom_service_type_id || serviceData.custom_service_type_id.trim() === '')
              ? t('quickAddService.validation.serviceTypeRequired', {
                defaultValue: 'Service type is required'
              })
              : null}
          >
            <EditableServiceTypeSelect
              value={serviceData.custom_service_type_id}
              onChange={(value) => {
                // Keep service-type taxonomy and billing-mode selection independent.
                setServiceData({
                  ...serviceData,
                  custom_service_type_id: value,
                });
              }}
              serviceTypes={allServiceTypes}
              onCreateType={async (name) => {
                const result = await createServiceTypeInline(name);
                if (isActionMessageError(result) || isActionPermissionError(result)) {
                  throw new Error(getErrorMessage(result));
                }
                onServiceTypesChange(); // Refresh the service types list
              }}
              onUpdateType={async (id, name) => {
                const result = await updateServiceTypeInline(id, name);
                if (isActionMessageError(result) || isActionPermissionError(result)) {
                  throw new Error(getErrorMessage(result));
                }
                onServiceTypesChange(); // Refresh the service types list
              }}
              onDeleteType={async (id) => {
                const result = await deleteServiceTypeInline(id);
                if (isActionMessageError(result) || isActionPermissionError(result)) {
                  throw new Error(getErrorMessage(result));
                }
                onServiceTypesChange(); // Refresh the service types list
              }}
              placeholder={t('quickAddService.fields.serviceType.placeholder', {
                defaultValue: 'Select service type...'
              })}
            />
          </FormField>

          <FormField
            label={t('quickAddService.fields.billingMethod.label', { defaultValue: 'Billing method' })}
            required
            error={serviceData.billing_method ? null : t('quickAddService.validation.billingMethodRequired', {
              defaultValue: 'Billing method is required'
            })}
          >
            <CustomSelect
              options={billingMethodOptions}
              value={serviceData.billing_method}
              onValueChange={(value) => setServiceData({ ...serviceData, billing_method: value as 'fixed' | 'hourly' | 'usage' | '', ...(value === 'hourly' ? { unit_of_measure: 'Hour', unit_code: 'HUR' } : value === 'fixed' ? { unit_of_measure: 'Each', unit_code: 'C62' } : {}) })}
              placeholder={t('quickAddService.fields.billingMethod.placeholder', {
                defaultValue: 'Select billing method...'
              })}
            />
          </FormField>

          <FormField label={t('quickAddService.fields.description.label', { defaultValue: 'Description' })}>
            <Input
              id="description"
              value={serviceData.description || ''}
              onChange={(e) => setServiceData({ ...serviceData, description: e.target.value })}
              placeholder={t('quickAddService.fields.description.placeholder', {
                defaultValue: 'Service description'
              })}
            />
          </FormField>

          {/* Multi-Currency Pricing Section */}
          <FormField
            label={`${t('quickAddService.fields.pricing.label', { defaultValue: 'Pricing' })} (${serviceData.billing_method === 'fixed'
              ? t('quickAddService.fields.pricing.rateType.monthly', { defaultValue: 'Monthly' })
              : serviceData.billing_method === 'hourly'
                ? t('quickAddService.fields.pricing.rateType.perHour', { defaultValue: 'Per hour' })
                : serviceData.billing_method === 'usage'
                  ? t('quickAddService.fields.pricing.rateType.usage', { defaultValue: 'Usage' })
                  : t('quickAddService.fields.pricing.rateType.rate', { defaultValue: 'Rate' })})`}
            required
            help={t('quickAddService.fields.pricing.help', {
              defaultValue: 'Add prices in multiple currencies. The first currency is the primary rate.'
            })}
            error={!prices[0].currency_code
              ? t('quickAddService.validation.currencyRequired', {
                defaultValue: 'Select a currency or wait for the default currency to load.'
              })
              : (priceInputs[0] ?? '').trim() === ''
                ? t('quickAddService.validation.priceRequired', { defaultValue: 'At least one price is required' })
                : null}
          >
            <div className="space-y-head">
              {prices.map((price, index) => (
                <div key={index} className="flex items-center gap-toolbar">
                  <div className="w-28">
                    <CurrencyPicker
                      id={`price-currency-${index}`}
                      options={CURRENCY_OPTIONS.filter(c =>
                        c.value === price.currency_code ||
                        !prices.some(p => p.currency_code === c.value)
                      ).map(c => ({ value: c.value, label: c.label }))}
                      value={price.currency_code}
                      onValueChange={(value) => {
                        const newPrices = [...prices];
                        newPrices[index] = { ...newPrices[index], currency_code: value };
                        setPrices(newPrices);
                      }}
                      placeholder={t('quickAddService.fields.pricing.placeholders.currency', {
                        defaultValue: 'Currency'
                      })}
                    />
                  </div>
                  <CurrencyInput
                    id={`price-rate-${index}`}
                    containerClassName="flex-1"
                    currencyCode={price.currency_code}
                    min={0}
                    value={textToNumber(priceInputs[index])}
                    onChange={(rate) => {
                      const newInputs = [...priceInputs];
                      newInputs[index] = numberToText(rate);
                      setPriceInputs(newInputs);
                      if (!price.currency_code) return;
                      const newPrices = [...prices];
                      newPrices[index] = { ...newPrices[index], rate: rateTextToMinorUnits(rate ?? 0, price.currency_code) };
                      setPrices(newPrices);
                    }}
                  />
                  {prices.length > 1 && (
                    <Button
                      id={`remove-price-${index}`}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive hover:bg-destructive/10"
                      onClick={() => {
                        const newPrices = prices.filter((_, i) => i !== index);
                        const newInputs = priceInputs.filter((_, i) => i !== index);
                        setPrices(newPrices);
                        setPriceInputs(newInputs);
                      }}
                    >
                      {t('quickAddService.actions.remove', { defaultValue: 'Remove' })}
                    </Button>
                  )}
                </div>
              ))}
              <CreateButton
                id="add-currency-btn"
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  // Find currencies not yet added
                  const usedCurrencies = prices.map(p => p.currency_code);
                  const availableCurrency = CURRENCY_OPTIONS.find(c => !usedCurrencies.includes(c.value));
                  if (availableCurrency) {
                    setPrices([...prices, { currency_code: availableCurrency.value, rate: 0 }]);
                    setPriceInputs([...priceInputs, '']);
                  }
                }}
                disabled={!prices[0].currency_code || prices.length >= CURRENCY_OPTIONS.length}
                label={t('quickAddService.actions.addCurrency', { defaultValue: 'Add currency' })}
              />
            </div>
          </FormField>

          {/* Unit of Measure */}
          {Boolean(serviceData.billing_method) && (
            <FormField
              label={t('quickAddService.fields.unitOfMeasure.label', { defaultValue: 'Unit of measure' })}
              required={serviceData.billing_method === 'usage'}
              help={t('quickAddService.fields.unitOfMeasure.help', {
                defaultValue: 'The measurable unit for billing (e.g., GB, API call, user)'
              })}
              error={serviceData.billing_method === 'usage' && !serviceData.unit_of_measure.trim()
                ? t('quickAddService.validation.unitOfMeasureRequired', { defaultValue: 'Unit of measure is required' })
                : null}
            >
              <UnitOfMeasureInput
                id="quick-add-service-unit-of-measure"
                value={{ code: serviceData.unit_code, label: serviceData.unit_of_measure }}
                onChange={(value: UnitSelection | string) => { if (typeof value !== 'string') setServiceData({ ...serviceData, unit_of_measure: value.label, unit_code: value.code }); }}
                loadCustomUnits={listTenantUnitsOfMeasure}
                registerCustomUnit={registerTenantUnitOfMeasure}
                serviceType={serviceData.billing_method}
                placeholder={t('quickAddService.fields.unitOfMeasure.placeholder', {
                  defaultValue: 'e.g., GB, API call, user'
                })}
              />
            </FormField>
          )}

          {/* Removed separate Category dropdown (category_id) */}

          {/* Replaced Is Taxable Switch and Tax Region Select with Tax Rate Select */}
          <FormField
            label={t('quickAddService.fields.taxRate.label', { defaultValue: 'Tax rate' })}
          >
            <CustomSelect
              id="quick-add-service-tax-rate-select"
              value={toTaxRateSelectionValue(serviceData.tax_rate_id)}
              placeholder={
                isLoadingTaxRates
                  ? t('quickAddService.fields.taxRate.loading', {
                    defaultValue: 'Loading tax rates...'
                  })
                  : t('quickAddService.fields.taxRate.placeholder', {
                    defaultValue: 'Select tax rate (optional)'
                  })
              }
              onValueChange={(value) => setServiceData({
                ...serviceData,
                tax_rate_id: fromTaxRateSelectionValue(value),
              })}
              options={[
                {
                  value: INHERIT_TAX_RATE_VALUE,
                  label: defaultTaxRateLabel
                    ? t('quickAddService.fields.taxRate.inheritNamed', {
                      defaultValue: 'Use tenant default ({{rate}})',
                      rate: defaultTaxRateLabel,
                    })
                    : t('quickAddService.fields.taxRate.inherit', {
                      defaultValue: 'Use tenant default',
                    }),
                },
                {
                  value: NON_TAXABLE_VALUE,
                  label: t('quickAddService.fields.taxRate.nonTaxable', {
                    defaultValue: 'Non-taxable',
                  }),
                },
                ...taxRates.map(r => {
                  const descriptionPart =
                    r.description || r.region_code || t('common.notAvailable', { defaultValue: 'N/A' });

                  const percentageValue = typeof r.tax_percentage === 'string'
                    ? parseFloat(r.tax_percentage)
                    : Number(r.tax_percentage);
                  const percentagePart = !isNaN(percentageValue) ? percentageValue.toFixed(2) : '0.00';

                  return {
                    value: r.tax_rate_id,
                    label: `${descriptionPart} - ${percentagePart}%`
                  };
                }),
              ]}
              disabled={isLoadingTaxRates}
              allowClear={false}
            />
          </FormField>

          {/* Product-specific fields */}
          {/* Conditional fields based on Service Type Name */}
          {selectedServiceTypeName === 'Hardware' && (
            <>
              <FormField
                label={t('quickAddService.fields.sku.label', { defaultValue: 'SKU' })}
                required
                error={serviceData.sku ? null : t('quickAddService.validation.skuRequiredForHardware', {
                  defaultValue: 'SKU is required for hardware'
                })}
              >
                <Input
                  id="sku"
                  value={serviceData.sku || ''}
                  onChange={(e) => setServiceData({ ...serviceData, sku: e.target.value })}
                  placeholder={t('quickAddService.fields.sku.placeholder', { defaultValue: 'SKU' })}
                />
              </FormField>
              <FormField
                label={t('quickAddService.fields.inventoryCount.label', {
                  defaultValue: 'Inventory count'
                })}
              >
                <NumericInput
                  id="inventoryCount"
                  maxDecimals={0}
                  value={serviceData.inventory_count || undefined}
                  onChange={(count) => setServiceData({ ...serviceData, inventory_count: count ?? 0 })}
                />
              </FormField>
            </>
          )}

          {/* License-specific fields */}
          {selectedServiceTypeName === 'Software License' && (
            <>
              <FormField label={t('quickAddService.fields.seatLimit.label', { defaultValue: 'Seat limit' })}>
                <NumericInput
                  id="seatLimit"
                  maxDecimals={0}
                  value={serviceData.seat_limit || undefined}
                  onChange={(count) => setServiceData({ ...serviceData, seat_limit: count ?? 0 })}
                />
              </FormField>
              <FormField
                label={t('quickAddService.fields.licenseTerm.label', {
                  defaultValue: 'License term'
                })}
              >
                <CustomSelect
                  options={licenseTermOptions}
                  value={serviceData.license_term || 'monthly'}
                  onValueChange={(value) => setServiceData({ ...serviceData, license_term: value })} // Corrected prop name
                  placeholder={t('quickAddService.fields.licenseTerm.placeholder', {
                    defaultValue: 'Select license term...'
                  })}
                />
              </FormField>
            </>
          )}

        </Form>
      </Dialog>
    </>
  )
}
