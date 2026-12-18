'use client'
import React, { useState, useEffect, useMemo, useRef } from 'react'
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog'
import { Button } from '@alga-psa/ui/components/Button'
import { Input } from '@alga-psa/ui/components/Input'
import { UnitOfMeasureInput, type UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput'
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions'
import { Label } from '@alga-psa/ui/components/Label'
import CustomSelect from '@alga-psa/ui/components/CustomSelect'
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker'
import { EditableServiceTypeSelect } from '@alga-psa/ui/components/EditableServiceTypeSelect'
import { Switch } from '@alga-psa/ui/components/Switch'
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert'
import { createServiceWithPricing, type CreateServiceInput, createServiceTypeInline, updateServiceTypeInline, deleteServiceTypeInline } from '@alga-psa/billing/actions/serviceActions'
import { getDefaultBillingSettings } from '@alga-psa/billing/actions/billingSettingsActions'
import { CURRENCY_OPTIONS, getCurrencySymbol } from '@alga-psa/core'
import { minorUnitsToRateText, rateTextToMinorUnits } from '@alga-psa/billing/lib/currency/rateInput'
// Import getTaxRates and ITaxRate instead
import { getTaxRates } from '@alga-psa/billing/actions/taxRateActions'; // Removed getActiveTaxRegions
import { getTenantTaxSettings } from '@alga-psa/billing/actions/taxSettingsActions';
import {
  INHERIT_TAX_RATE_VALUE,
  NON_TAXABLE_VALUE,
  fromTaxRateSelectionValue,
  toTaxRateCreateField,
  toTaxRateSelectionValue,
} from './catalogTaxSelection';
import { ITaxRate } from '@alga-psa/types'; // Removed ITaxRegion
// Note: getServiceCategories might be removable if categories are fully replaced by service types
import { getServiceCategories } from '@alga-psa/billing/actions/categoryActions'
import { IService, IServiceCategory, IServiceType } from '@alga-psa/types' // Added IServiceType
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider'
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
  default_rate: number;
  currency_code: string; // Currency of the default_rate (ISO 4217 code)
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
  const [defaultCurrency, setDefaultCurrency] = useState('USD');

  // In controlled mode, use external state; in uncontrolled mode, use internal state
  const dialogOpen = isControlled ? isOpen : internalOpen;
  const [hasLoadedDialogLookups, setHasLoadedDialogLookups] = useState(false);
  const hasLoadedDefaultCurrencyRef = useRef(false);
  const hasEditedPricesRef = useRef(false);

  useEffect(() => {
    if (!dialogOpen || hasLoadedDefaultCurrencyRef.current) return;
    let cancelled = false;
    getDefaultBillingSettings()
      .then((settings) => {
        if (cancelled) return;
        hasLoadedDefaultCurrencyRef.current = true;
        const currency = settings.defaultCurrencyCode || 'USD';
        setDefaultCurrency(currency);
        setPrices((prev) =>
          !hasEditedPricesRef.current && prev.length === 1 && prev[0].rate === 0
            ? [{ currency_code: currency, rate: 0 }]
            : prev
        );
        setServiceData((prev) => ({ ...prev, currency_code: currency }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [dialogOpen]);

  // Handler for closing the dialog - resets form state and calls appropriate close handler
  const handleDialogClose = () => {
    hasEditedPricesRef.current = false;
    setPrices([{ currency_code: defaultCurrency, rate: 0 }]);
    setPriceInputs(['']);
    setHasAttemptedSubmit(false);
    setValidationErrors([]);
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
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const tenant = useTenant()
  // State for multi-currency pricing (rate stored in cents)
  const [prices, setPrices] = useState<Array<{ currency_code: string; rate: number }>>([
    { currency_code: defaultCurrency, rate: 0 }
  ])
  // State for price input display values (allows temporary invalid states during editing)
  const [priceInputs, setPriceInputs] = useState<string[]>([''])
  const billingMethodOptions = useMemo(
    () =>
      BILLING_METHOD_OPTION_VALUES.map((value) => ({
        value,
        label:
          value === 'fixed'
            ? t('common.billingMethod.fixedFee', { defaultValue: 'Fixed Fee' })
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
    default_rate: 0,
    currency_code: defaultCurrency,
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setHasAttemptedSubmit(true)
    const errors: string[] = []
    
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

      // Validate required fields
      if (!serviceData.service_name.trim()) {
        errors.push(t('quickAddService.validation.serviceNameRequired', {
          defaultValue: 'Service name is required'
        }))
      }
      if (!serviceData.custom_service_type_id || serviceData.custom_service_type_id.trim() === '') { // Check ID is not empty
        errors.push(t('quickAddService.validation.serviceTypeRequired', {
          defaultValue: 'Service type is required'
        })) // Updated label
      }
      // Allow $0.00 services, but require the user to enter a price (including "0").
      if ((priceInputs[0] ?? '').trim() === '') {
        errors.push(t('quickAddService.validation.priceRequired', {
          defaultValue: 'At least one price is required'
        }))
      }
      if (!serviceData.billing_method) {
        errors.push(t('quickAddService.validation.billingMethodRequired', {
          defaultValue: 'Billing method is required'
        }))
      }
      if (serviceData.billing_method === 'usage' && !serviceData.unit_of_measure.trim()) {
        errors.push(t('quickAddService.validation.unitOfMeasureRequired', { defaultValue: 'Usage services require a unit.' }));
      }
      
      if (errors.length > 0) {
        setValidationErrors(errors)
        return
      }
      
      setValidationErrors([])
      // Removed category_id validation

      // Find the selected service type name for conditional checks
      // Validate product-specific fields
      if (selectedServiceTypeName === 'Hardware') { // Check name
        if (!serviceData.sku) {
          setError(t('quickAddService.validation.skuRequiredForHardware', {
            defaultValue: 'SKU is required for Hardware'
          }))
          return
        }
      }

      // Validate license-specific fields
      if (selectedServiceTypeName === 'Software License') { // Check name
        if (!serviceData.license_term) {
          setError(t('quickAddService.validation.licenseTermRequired', {
            defaultValue: 'License term is required for Software Licenses'
          }))
          return
        }
      }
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
        default_rate: 0,
        currency_code: defaultCurrency,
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
      hasEditedPricesRef.current = false
      setPrices([{ currency_code: defaultCurrency, rate: 0 }])
      setPriceInputs([''])
      setError(null)
      setHasAttemptedSubmit(false)
      setValidationErrors([])
    } catch (error) {
      console.error('[QuickAddService] Error creating service:', error)
      setError(t('quickAddService.errors.create', { defaultValue: 'Failed to create service' }))
    }
  }

  // Removed unused categoryOptions derived from fetched categories

  // Removed regionMap creation

  return (
    <>
      {/* Only render trigger button in uncontrolled mode */}
      {!isControlled && (
        <Button
          ref={setTriggerButton}
          id={triggerId}
          onClick={() => setInternalOpen(true)}
        >
          {t('quickAddService.actions.trigger', { defaultValue: 'Add Service' })}
        </Button>
      )}
      <Dialog
        isOpen={dialogOpen}
        onClose={handleDialogClose}
        title={t('quickAddService.dialog.title', { defaultValue: 'Add New Service' })}
        className="max-w-[550px]"
        footer={(
          <div className="flex justify-end space-x-2">
            <Button id='cancel-button' type="button" variant="outline" onClick={handleDialogClose}>
              {t('quickAddService.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id='save-button'
              type="button"
              onClick={() => (document.getElementById('quick-add-service-form') as HTMLFormElement | null)?.requestSubmit()}
              className={
                !serviceData.service_name ||
                !serviceData.custom_service_type_id ||
                (priceInputs[0] ?? '').trim() === '' ||
                !serviceData.billing_method
                  ? 'opacity-50'
                  : ''
              }
            >
              {t('quickAddService.actions.save', { defaultValue: 'Save Service' })}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          {error && <div className="text-red-500 mb-4">{error}</div>}
          {errorTaxRates && <div className="text-red-500 mb-4">{errorTaxRates}</div>} {/* Show tax rate error */}
          {hasAttemptedSubmit && validationErrors.length > 0 && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>
                {t('quickAddService.validation.summary', {
                  defaultValue: 'Please fix the following errors:'
                })}
                <ul className="list-disc pl-5 mt-1 text-sm">
                  {validationErrors.map((err, index) => (
                    <li key={index}>{err}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <form id="quick-add-service-form" onSubmit={handleSubmit} className="space-y-4" noValidate>
            <div>
              <Label htmlFor="serviceName" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddService.fields.serviceName.label', { defaultValue: 'Service Name *' })}
              </Label>
              <Input
                id="serviceName"
                value={serviceData.service_name}
                onChange={(e) => setServiceData({ ...serviceData, service_name: e.target.value })}
                placeholder={t('quickAddService.fields.serviceName.placeholder', {
                  defaultValue: 'Service Name'
                })}
                required
                className={hasAttemptedSubmit && !serviceData.service_name.trim() ? 'border-red-500' : ''}
              />
            </div>

            {/* Updated to Service Type dropdown using EditableServiceTypeSelect */}
            <div>
              <EditableServiceTypeSelect
                label={t('quickAddService.fields.serviceType.label', {
                  defaultValue: 'Service Type *'
                })}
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
                className={`w-full ${hasAttemptedSubmit && !serviceData.custom_service_type_id ? 'ring-1 ring-red-500' : ''}`}
              />
            </div>

            <div>
              <Label htmlFor="billingMethod" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddService.fields.billingMethod.label', { defaultValue: 'Billing Method *' })}
              </Label>
              <CustomSelect
                options={billingMethodOptions}
                value={serviceData.billing_method}
                onValueChange={(value) => setServiceData({ ...serviceData, billing_method: value as 'fixed' | 'hourly' | 'usage' | '', ...(value === 'hourly' ? { unit_of_measure: 'Hour', unit_code: 'HUR' } : value === 'fixed' ? { unit_of_measure: 'Each', unit_code: 'C62' } : {}) })}
                placeholder={t('quickAddService.fields.billingMethod.placeholder', {
                  defaultValue: 'Select billing method...'
                })}
                className={`w-full ${hasAttemptedSubmit && !serviceData.billing_method ? 'ring-1 ring-red-500' : ''}`}
              />
            </div>

            <div>
              <Label htmlFor="description" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddService.fields.description.label', { defaultValue: 'Description' })}
              </Label>
              <Input
                id="description"
                value={serviceData.description || ''}
                onChange={(e) => setServiceData({ ...serviceData, description: e.target.value })}
                placeholder={t('quickAddService.fields.description.placeholder', {
                  defaultValue: 'Service Description'
                })}
              />
            </div>

            {/* Multi-Currency Pricing Section */}
            <div className="border rounded-lg p-4 bg-muted">
              <div className="flex justify-between items-center mb-3">
                <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                  {t('quickAddService.fields.pricing.label', { defaultValue: 'Pricing *' })}
                  <span className="text-xs font-normal text-muted-foreground ml-2">
                    (
                    {serviceData.billing_method === 'fixed'
                      ? t('quickAddService.fields.pricing.rateType.monthly', { defaultValue: 'Monthly' })
                      : serviceData.billing_method === 'hourly'
                        ? t('quickAddService.fields.pricing.rateType.perHour', { defaultValue: 'Per Hour' })
                        : serviceData.billing_method === 'usage'
                          ? t('quickAddService.fields.pricing.rateType.usage', { defaultValue: 'Usage' })
                          : t('quickAddService.fields.pricing.rateType.rate', { defaultValue: 'Rate' })}
                    )
                  </span>
                </label>
                <Button
                  id="add-currency-btn"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    // Find currencies not yet added
                    const usedCurrencies = prices.map(p => p.currency_code);
                    const availableCurrency = CURRENCY_OPTIONS.find(c => !usedCurrencies.includes(c.value));
                    if (availableCurrency) {
                      hasEditedPricesRef.current = true;
                      setPrices([...prices, { currency_code: availableCurrency.value, rate: 0 }]);
                      setPriceInputs([...priceInputs, '']);
                    }
                  }}
                  disabled={prices.length >= CURRENCY_OPTIONS.length}
                >
                  {t('quickAddService.actions.addCurrency', { defaultValue: '+ Add Currency' })}
                </Button>
              </div>

              <div className="space-y-3">
                {prices.map((price, index) => (
                  <div key={index} className="flex items-center gap-3">
                    <div className="w-28">
                      <CurrencyPicker
                        id={`price-currency-${index}`}
                        options={CURRENCY_OPTIONS.filter(c =>
                          c.value === price.currency_code ||
                          !prices.some(p => p.currency_code === c.value)
                        ).map(c => ({ value: c.value, label: c.label }))}
                        value={price.currency_code}
                        onValueChange={(value) => {
                          hasEditedPricesRef.current = true;
                          const newPrices = [...prices];
                          newPrices[index] = { ...newPrices[index], currency_code: value };
                          setPrices(newPrices);
                        }}
                        placeholder={t('quickAddService.fields.pricing.placeholders.currency', {
                          defaultValue: 'Currency'
                        })}
                      />
                    </div>
                    <div className="relative flex-1">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                        {getCurrencySymbol(price.currency_code)}
                      </span>
                      <Input
                        id={`price-rate-${index}`}
                        type="text"
                        inputMode="decimal"
                        value={priceInputs[index] ?? ''}
                        onChange={(e) => {
                          // Allow any input during editing - only filter non-numeric except decimal
                          const value = e.target.value.replace(/[^0-9.]/g, '');
                          const decimalCount = (value.match(/\./g) || []).length;
                          if (decimalCount <= 1) {
                            hasEditedPricesRef.current = true;
                            const newInputs = [...priceInputs];
                            newInputs[index] = value;
                            setPriceInputs(newInputs);
                          }
                        }}
                        onBlur={() => {
                          hasEditedPricesRef.current = true;
                          // Convert to the currency's minor units and update prices on blur
                          const inputValue = priceInputs[index] ?? '';
                          const minorUnits = rateTextToMinorUnits(inputValue, price.currency_code);
                          const newPrices = [...prices];
                          newPrices[index] = { ...newPrices[index], rate: minorUnits };
                          setPrices(newPrices);
                          // Format the display value
                          const newInputs = [...priceInputs];
                          newInputs[index] = inputValue.trim() !== ''
                            ? minorUnitsToRateText(minorUnits, price.currency_code)
                            : '';
                          setPriceInputs(newInputs);
                        }}
                        placeholder={t('quickAddService.fields.pricing.placeholders.rate', {
                          defaultValue: '0.00'
                        })}
                        className={`pl-10 ${hasAttemptedSubmit && index === 0 && (priceInputs[0] ?? '').trim() === '' ? 'border-red-500' : ''}`}
                      />
                    </div>
                    {prices.length > 1 && (
                      <Button
                        id={`remove-price-${index}`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive/10 px-2"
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
              </div>
              <p className="text-xs text-muted-foreground mt-2">
                {t('quickAddService.fields.pricing.help', {
                  defaultValue: 'Add prices in multiple currencies. The first currency is the primary rate.'
                })}
              </p>
            </div>

            {/* Unit of Measure */}
            {Boolean(serviceData.billing_method) && (
              <div>
                <Label htmlFor="quick-add-service-unit-of-measure" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                  {t('quickAddService.fields.unitOfMeasure.label', {
                    defaultValue: 'Unit of Measure'
                  })}{serviceData.billing_method === 'usage' ? ' *' : ''}
                </Label>
                <UnitOfMeasureInput
                  id="quick-add-service-unit-of-measure"
                  value={{ code: serviceData.unit_code, label: serviceData.unit_of_measure }}
                  onChange={(value: UnitSelection | string) => { if (typeof value !== 'string') setServiceData({ ...serviceData, unit_of_measure: value.label, unit_code: value.code }); }}
                  loadCustomUnits={listTenantUnitsOfMeasure}
                  registerCustomUnit={registerTenantUnitOfMeasure}
                  required={serviceData.billing_method === 'usage'}
                  serviceType={serviceData.billing_method}
                  placeholder={t('quickAddService.fields.unitOfMeasure.placeholder', {
                    defaultValue: 'e.g., GB, API call, user'
                  })}
                />
                <p className="text-xs text-muted-foreground mt-1">
                  {t('quickAddService.fields.unitOfMeasure.help', {
                    defaultValue: 'The measurable unit for billing (e.g., GB, API call, user)'
                  })}
                </p>
              </div>
            )}

            {/* Removed separate Category dropdown (category_id) */}


            {/* Replaced Is Taxable Switch and Tax Region Select with Tax Rate Select */}
            <div>
              <Label htmlFor="taxRate" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddService.fields.taxRate.label', { defaultValue: 'Tax Rate (Optional)' })}
              </Label>
              <CustomSelect
                  id="quick-add-service-tax-rate-select"
                  value={toTaxRateSelectionValue(serviceData.tax_rate_id)}
                  placeholder={
                    isLoadingTaxRates
                      ? t('quickAddService.fields.taxRate.loading', {
                          defaultValue: 'Loading tax rates...'
                        })
                      : t('quickAddService.fields.taxRate.placeholder', {
                          defaultValue: 'Select Tax Rate (optional)'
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
            </div>

            {/* Product-specific fields */}
            {/* Conditional fields based on Service Type Name */}
            {selectedServiceTypeName === 'Hardware' && (
              <>
                <div>
                  <Label htmlFor="sku" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('quickAddService.fields.sku.label', { defaultValue: 'SKU' })}
                  </Label>
                  <Input
                    id="sku"
                    value={serviceData.sku || ''}
                    onChange={(e) => setServiceData({ ...serviceData, sku: e.target.value })}
                    placeholder={t('quickAddService.fields.sku.placeholder', { defaultValue: 'SKU' })}
                  />
                </div>
                <div>
                  <Label htmlFor="inventoryCount" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('quickAddService.fields.inventoryCount.label', {
                      defaultValue: 'Inventory Count'
                    })}
                  </Label>
                  <Input
                    id="inventoryCount"
                    type="number"
                    value={serviceData.inventory_count || 0}
                    onChange={(e) => setServiceData({ ...serviceData, inventory_count: parseInt(e.target.value) })}
                    placeholder={t('quickAddService.fields.inventoryCount.placeholder', {
                      defaultValue: 'Inventory Count'
                    })}
                  />
                </div>
              </>
            )}

            {/* License-specific fields */}
            {selectedServiceTypeName === 'Software License' && (
              <>
                <div>
                  <Label htmlFor="seatLimit" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('quickAddService.fields.seatLimit.label', { defaultValue: 'Seat Limit' })}
                  </Label>
                  <Input
                    id="seatLimit"
                    type="number"
                    value={serviceData.seat_limit || 0}
                    onChange={(e) => setServiceData({ ...serviceData, seat_limit: parseInt(e.target.value) })}
                    placeholder={t('quickAddService.fields.seatLimit.placeholder', {
                      defaultValue: 'Seat Limit'
                    })}
                  />
                </div>
                <div>
                  <Label htmlFor="licenseTerm" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('quickAddService.fields.licenseTerm.label', {
                      defaultValue: 'License Term'
                    })}
                  </Label>
                  <CustomSelect
                    options={licenseTermOptions}
                    value={serviceData.license_term || 'monthly'}
                    onValueChange={(value) => setServiceData({ ...serviceData, license_term: value })} // Corrected prop name
                    placeholder={t('quickAddService.fields.licenseTerm.placeholder', {
                      defaultValue: 'Select license term...'
                    })}
                    className="w-full"
                  />
                </div>
              </>
            )}

          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
