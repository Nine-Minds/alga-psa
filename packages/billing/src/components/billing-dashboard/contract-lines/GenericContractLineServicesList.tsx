// server/src/components/billing-dashboard/GenericPlanServicesList.tsx
'use client';

import React, { useState, useEffect, useCallback } from 'react'; // Added useCallback
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Plus, MoreVertical, Settings } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { IContractLine, IContractLineService, IService, IServiceCategory, type FixedPricingBasis } from '@alga-psa/types';
import { getContractLineServicesWithConfigurations, addServiceToContractLine, removeServiceFromContractLine } from '@alga-psa/billing/actions/contractLineServiceActions';
import { getServices } from '@alga-psa/billing/actions/serviceActions';
import { getContractLineById } from '@alga-psa/billing/actions/contractLineAction'; // Import action to get plan details
import { getContractById } from '@alga-psa/billing/actions/contractActions';
import { getCurrencySymbol } from '@alga-psa/core'; // Import currency helper
import { getServiceCategories } from '@alga-psa/billing/actions/categoryActions'; // Added import
// Removed useTenant import as it wasn't used
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertCircle } from 'lucide-react';
import ContractLineServiceForm from './ContractLineServiceForm'; // Adjusted path
import TemplateLineServiceForm from './TemplateLineServiceForm';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Badge } from '@alga-psa/ui/components/Badge';
import { IContractLineServiceConfiguration } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  resolveContractAuthoringRate,
  type ResolvedContractAuthoringRate,
} from '../../../lib/contractAuthoringRate';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// Define billing method options
const BILLING_METHOD_OPTIONS: Array<{ value: 'fixed' | 'hourly' | 'usage'; labelKey: string; defaultLabel: string }> = [
  { value: 'fixed', labelKey: 'services.generic.billingMethod.fixed', defaultLabel: 'Fixed price' },
  { value: 'hourly', labelKey: 'services.generic.billingMethod.hourly', defaultLabel: 'Hourly' },
  { value: 'usage', labelKey: 'services.generic.billingMethod.usage', defaultLabel: 'Usage based' }
];

interface GenericPlanServicesListProps {
  contractLineId: string;
  onServicesChanged?: () => void; // Optional callback when services are added/removed
  disableEditing?: boolean; // New prop to disable edit actions
  /** Currency to price in. Contract templates pass their own currency; when omitted it is read from the owning contract. */
  currencyCode?: string;
  /**
   * The line is a contract template line: adding to a Fixed line offers a pricing
   * basis, and editing never touches live contract-line data.
   */
  isTemplate?: boolean;
}


interface EnhancedPlanService extends IContractLineService {
  configuration?: IContractLineServiceConfiguration;
  configurationType?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket';
  typeConfig?: any; // Type-specific configuration (Fixed, Hourly, Usage, or Bucket)
  // Added fields for display consistency
  service_name?: string;
  service_type_name?: string; // Changed from service_category
  billing_method?: 'fixed' | 'hourly' | 'usage' | null;
  unit_of_measure?: string;
  default_rate?: number | null;
}

const GenericPlanServicesList: React.FC<GenericPlanServicesListProps> = ({ contractLineId, onServicesChanged, disableEditing = false, currencyCode, isTemplate = false }) => {
  const { t } = useTranslation('msp/contract-lines');
  const { t: tCatalog } = useTranslation('msp/service-catalog');
  const { t: tContracts } = useTranslation('msp/contracts');
  const { money } = useCurrencyFormat();
  const [planServices, setPlanServices] = useState<EnhancedPlanService[]>([]);
  const [availableServices, setAvailableServices] = useState<IService[]>([]);
  // Removed serviceCategories state
  const [selectedServicesToAdd, setSelectedServicesToAdd] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingService, setEditingService] = useState<EnhancedPlanService | null>(null);
  const [planType, setPlanType] = useState<IContractLine['contract_line_type'] | null>(null); // State for plan type
  const [contractLineBillingFrequency, setContractLineBillingFrequency] = useState<string | null>(null);
  const [fetchedContractCurrency, setContractCurrency] = useState<string | null>(null); // Currency read from the owning contract
  const contractCurrency = currencyCode ?? fetchedContractCurrency ?? 'USD'; // an explicit currency (templates) always wins
  const [customRates, setCustomRates] = useState<Record<string, string>>({}); // Custom rates for services without matching currency
  const [pricingBases, setPricingBases] = useState<Record<string, FixedPricingBasis>>({}); // Template adds only; absent means bundle
  // Removed tenant state

  // Resolve the authoring rate for a catalog service using the shared
  // precedence: contract-currency price, then catalog default_rate.
  const resolveServiceRate = useCallback(
    (service: IService): ResolvedContractAuthoringRate =>
      resolveContractAuthoringRate(service, contractCurrency),
    [contractCurrency],
  );

  const addsAsTemplateUnit = (service: IService) =>
    isTemplate && planType === 'Fixed' && service.item_kind !== 'product' && pricingBases[service.service_id!] === 'unit';

  // A $0 catalog price cannot be copied into a per-unit template service, so the
  // rate input is offered for it too, showing the zero until replaced or blanked.
  const isZeroRateUnitAdd = (service: IService) => {
    const { rate } = resolveServiceRate(service);
    return addsAsTemplateUnit(service) && rate !== null && Math.round(rate) === 0;
  };
  const rateInputValue = (service: IService) =>
    customRates[service.service_id!] ?? (isZeroRateUnitAdd(service) ? '0.00' : '');
  const rateInputCents = (service: IService) => Math.round(parseFloat(rateInputValue(service)) * 100);

  const fetchData = useCallback(async () => { // Added useCallback
    if (!contractLineId) return;

    setIsLoading(true);
    setError(null);

    try {
      // Fetch plan details, services, and configurations
      const [planDetails, servicesResponse, servicesWithConfigurations] = await Promise.all([
        getContractLineById(contractLineId), // Fetch the plan details
        getServices(1, 999, { item_kind: 'any' }),
        getContractLineServicesWithConfigurations(contractLineId),
      ]);
      
      // Extract the services array from the paginated response
      const allAvailableServices = Array.isArray(servicesResponse)
        ? servicesResponse
        : (servicesResponse.services || []);

      if (isReturnedActionError(servicesWithConfigurations)) {
        setError(getErrorMessage(servicesWithConfigurations));
        return;
      }
      if (isReturnedActionError(planDetails)) {
        setError(getErrorMessage(planDetails));
        return;
      }

      if (!planDetails) {
        throw new Error(t('services.generic.errors.contractLineNotFound', {
          defaultValue: 'Contract line with ID {{id}} not found.',
          id: contractLineId,
        }));
      }
      setPlanType(planDetails.contract_line_type); // Store the plan type
      setContractLineBillingFrequency(planDetails.billing_frequency); // Store the billing frequency

      // Fetch contract to get currency
      if (planDetails.contract_id && !currencyCode) {
        const contract = await getContractById(planDetails.contract_id);
        if (isReturnedActionError(contract)) {
          setError(getErrorMessage(contract));
          return;
        }
        if (contract?.currency_code) {
          setContractCurrency(contract.currency_code);
        }
      }

      // Enhance services with details and configuration
      const enhancedServices: EnhancedPlanService[] = servicesWithConfigurations.map(configInfo => {
        // Find the corresponding full service details from the getServices() call
        // Note: configInfo.service already contains service_type_name from the updated action
        const fullServiceDetails = allAvailableServices.find(s => s.service_id === configInfo.configuration.service_id);

        return {
          contract_line_id: contractLineId,
          service_id: configInfo.configuration.service_id,
          quantity: configInfo.configuration.quantity,
          custom_rate: configInfo.configuration.custom_rate,
          tenant: configInfo.configuration.tenant,
          created_at: configInfo.configuration.created_at,
          updated_at: configInfo.configuration.updated_at,
          configuration: configInfo.configuration,
          configurationType: configInfo.configuration.configuration_type,
          typeConfig: configInfo.typeConfig, // Include type-specific config
          service_name: configInfo.service.service_name || t('services.generic.unknownService', { defaultValue: 'Unknown service' }),
          service_type_name: configInfo.service.service_type_name || t('common.notAvailable', { defaultValue: 'N/A' }), // Use directly from joined data
          billing_method: configInfo.service.billing_method,
          unit_of_measure: configInfo.service.unit_of_measure || t('common.notAvailable', { defaultValue: 'N/A' }),
          default_rate: configInfo.service.default_rate
        };
      });

      setPlanServices(enhancedServices);
      setAvailableServices(allAvailableServices); // Keep this to know which services *can* be added
    } catch (error) {
      console.error('Error fetching data:', error);
      setError(t('services.generic.errors.failedToLoadServicesData', {
        defaultValue: 'Failed to load services data',
      }));
    } finally {
      setIsLoading(false);
    }
  }, [contractLineId, currencyCode, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]); // Use fetchData in dependency array


  const handleAddService = async () => {
    if (!contractLineId || selectedServicesToAdd.length === 0) return;

    // Validate that all services without a resolvable catalog rate have custom rates
    for (const serviceId of selectedServicesToAdd) {
      const service = availableServices.find(s => s.service_id === serviceId);
      if (service && resolveServiceRate(service).rate === null) {
        const customRate = customRates[serviceId];
        if (!customRate || parseFloat(customRate) <= 0 || (addsAsTemplateUnit(service) && !(rateInputCents(service) > 0))) {
          setError(t('services.generic.errors.enterRateForService', {
            defaultValue: 'Please enter a rate for "{{serviceName}}" (no {{currency}} price configured)',
            serviceName: service.service_name,
            currency: contractCurrency,
          }));
          return;
        }
      }
      // Blank follows the catalog; anything else must be above zero.
      if (service && isZeroRateUnitAdd(service) && rateInputValue(service) !== '' && !(rateInputCents(service) > 0)) {
        setError(t('errors.service.unitRateZero', {
          defaultValue: 'Enter a price above zero for "{{service}}", or leave it blank to use the catalog price.',
          service: service.service_name,
        }));
        return;
      }
    }

    try {
      for (const serviceId of selectedServicesToAdd) {
        const serviceToAdd = availableServices.find(s => s.service_id === serviceId);
        if (serviceToAdd) {
          // Get rate: prefer the resolved catalog rate (contract-currency price,
          // then default_rate), otherwise the manual rate validated above.
          let rate: number | undefined;
          const resolved = resolveServiceRate(serviceToAdd);
          if (isZeroRateUnitAdd(serviceToAdd)) {
            rate = rateInputValue(serviceToAdd) === '' ? undefined : rateInputCents(serviceToAdd);
          } else if (resolved.rate !== null) {
            rate = resolved.rate;
          } else {
            rate = Math.round(parseFloat(customRates[serviceId]) * 100); // Convert to cents
          }

          const result = isTemplate && planType === 'Fixed'
            ? await addServiceToContractLine(contractLineId, serviceId, 1, rate, undefined, {
                pricing_basis: serviceToAdd.item_kind === 'product' ? 'bundle' : pricingBases[serviceId] ?? 'bundle',
              })
            : await addServiceToContractLine(
                contractLineId,
                serviceId,
                1, // Default quantity
                rate
              );
          if (isReturnedActionError(result)) {
            setError(getErrorMessage(result));
            return;
          }
        }
      }
      await fetchData(); // Ensure data is fetched before calling callback
      setSelectedServicesToAdd([]);
      setCustomRates({}); // Clear custom rates
      setPricingBases({});
      onServicesChanged?.(); // Call the callback if provided
    } catch (error) {
      console.error('Error adding services:', error);
      setError(t('services.generic.errors.failedToAddServices', {
        defaultValue: 'Failed to add services',
      }));
    }
  };

  const handleRemoveService = async (serviceId: string) => {
    if (!contractLineId) return;

    try {
      const result = await removeServiceFromContractLine(contractLineId, serviceId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      await fetchData(); // Ensure data is fetched before calling callback
      onServicesChanged?.(); // Call the callback if provided
    } catch (error) {
      console.error('Error removing service:', error);
      setError(t('services.generic.errors.failedToRemoveService', {
        defaultValue: 'Failed to remove service',
      }));
    }
  };

  const handleEditService = (service: EnhancedPlanService) => {
    setEditingService(service);
  };

  const handleServiceUpdated = () => {
    setEditingService(null);
    fetchData();
    onServicesChanged?.();
  };

  // The template editor only handles fixed configurations (not bucket overlays).
  const canEditService = (service: EnhancedPlanService) =>
    !disableEditing && (!isTemplate || service.configurationType === 'Fixed');

  const getConfigTypeVariant = (type?: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket'): 'info' | 'success' | 'warning' | 'default-muted' => {
    switch (type) {
      case 'Fixed': return 'info';
      case 'Hourly': return 'success';
      case 'Usage': return 'warning';
      case 'Bucket': return 'default-muted';
      default: return 'default-muted';
    }
  };

  const planServiceColumns: ColumnDefinition<EnhancedPlanService>[] = [
    {
      title: t('services.generic.columns.serviceName', { defaultValue: 'Service name' }),
      dataIndex: 'service_name',
      render: (value, record) => {
        // Check for bucket billing period mismatch
        const isBucket = record.configurationType === 'Bucket';
        const bucketConfig = isBucket ? record.typeConfig : null;
        const hasMismatch = isBucket &&
          bucketConfig &&
          contractLineBillingFrequency &&
          bucketConfig.billing_period !== contractLineBillingFrequency;

        return (
          <div className="flex items-center gap-2">
            <span>{value}</span>
            {hasMismatch && (
              <Badge variant="warning" className="text-xs">
                {t('services.generic.badges.billingMismatch', { defaultValue: 'Billing mismatch' })}
              </Badge>
            )}
          </div>
        );
      }
    },
    { title: t('services.generic.columns.serviceType', { defaultValue: 'Service type' }), dataIndex: 'service_type_name', keep: 4 }, // Changed title and dataIndex
    {
      title: t('services.generic.columns.billingMethod', { defaultValue: 'Billing method' }),
      dataIndex: 'billing_method',
      keep: 5,
      render: (value) => {
        const option = BILLING_METHOD_OPTIONS.find(opt => opt.value === value);
        if (option) {
          return t(option.labelKey, { defaultValue: option.defaultLabel });
        }
        return value || t('common.notAvailable', { defaultValue: 'N/A' });
      },
    },
    {
      title: t('services.generic.columns.derivedConfigType', { defaultValue: 'Derived config type' }), // Changed title slightly for clarity
      id: 'derived_config_type',
      dataIndex: 'billing_method',
      keep: 6, // Use billing_method and unit_of_measure from record
      sortable: false,
      render: (_, record) => { // Use record instead of value
        let derivedType: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket' | undefined; // Allow undefined

        if (record.billing_method === 'fixed') {
          derivedType = 'Fixed';
        } else if (record.billing_method === 'hourly') {
          derivedType = 'Hourly';
        } else if (record.billing_method === 'usage') {
          derivedType = 'Usage';
        }
        // Determine display text, defaulting to 'Default' if derivedType is undefined
        const displayText = derivedType === 'Fixed'
          ? t('services.generic.badges.fixed', { defaultValue: 'Fixed' })
          : derivedType === 'Hourly'
            ? t('services.generic.badges.hourly', { defaultValue: 'Hourly' })
            : derivedType === 'Usage'
              ? t('services.generic.badges.usage', { defaultValue: 'Usage' })
              : t('services.generic.badges.defaultConfigType', { defaultValue: 'Default' });

        return (
          // Pass potentially undefined derivedType to getConfigTypeColor
          <Badge variant={getConfigTypeVariant(derivedType)}>
            {displayText}
          </Badge>
        );
      },
    },
    { title: t('services.generic.columns.quantity', { defaultValue: 'Quantity' }), dataIndex: 'quantity', keep: 1, render: (value) => value ?? 1 }, // Default to 1 if null/undefined
    { title: t('services.generic.columns.unitOfMeasure', { defaultValue: 'Unit of measure' }), dataIndex: 'unit_of_measure', keep: 3 },
    {
      title: t('services.generic.columns.customRate', { defaultValue: 'Custom rate' }),
      dataIndex: 'custom_rate',
      keep: 2,
      render: (value, record) => {
        if (isTemplate && record.configurationType === 'Fixed' && record.typeConfig?.pricing_basis === 'unit') {
          const unitRate = record.typeConfig.base_rate;
          return (
            <span className="inline-flex items-center gap-2">
              <Badge variant="info">
                {tCatalog('fixedConfig.pricingBasis.unit.label', { defaultValue: 'Recurring seats/units' })}
              </Badge>
              {unitRate != null
                ? money(Math.round(Number(unitRate)), contractCurrency)
                : tContracts('templateDetail.composition.unitRateFromCatalog', {
                    defaultValue: "Catalog price in the client's currency",
                  })}
            </span>
          );
        }
        // A row with no custom rate stores SQL NULL, not undefined, so the
        // catalog fallback has to be nullish — otherwise Standard rows read N/A.
        const rate = value ?? record.default_rate;
        const hasCustomRate = value !== undefined && value !== null;
        // The member-level rate_provenance governs the same way the line-level
        // one does: `inherited` follows the catalog, `custom`/`unreviewed` take
        // the stored number. Fall back to stored-rate presence only for rows
        // that predate the provenance column.
        const provenance =
          (record.typeConfig as { rate_provenance?: string | null } | undefined)?.rate_provenance ??
          null;
        const isUnreviewed = provenance === 'unreviewed';
        const isCustom = provenance === 'custom' || (provenance === null && hasCustomRate);
        const badgeVariant = isUnreviewed
          ? 'warning'
          : isCustom
            ? 'secondary'
            : 'default-muted';
        const badgeLabel = isUnreviewed
          ? t('services.generic.badges.unreviewed', { defaultValue: 'Unreviewed' })
          : isCustom
            ? t('services.generic.badges.custom', { defaultValue: 'Custom' })
            : t('services.generic.badges.standard', { defaultValue: 'Standard' });
        // custom_rate and the default_rate fallback are both stored in minor units
        return (
          <span className="inline-flex items-center gap-2">
            <Badge variant={badgeVariant}>{badgeLabel}</Badge>
            {rate !== undefined && rate !== null
              ? money(Math.round(Number(rate)), contractCurrency)
              : t('common.notAvailable', { defaultValue: 'N/A' })}
          </span>
        );
      },
    },
    {
      title: t('services.generic.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'service_id',
      keep: 'always',
      render: (value, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`generic-plan-service-actions-${value}`}
              variant="ghost"
              className="h-8 w-8 p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">
                {t('common.actions.openMenu', { defaultValue: 'Open menu' })}
              </span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canEditService(record) && (
              <DropdownMenuItem
                id={`edit-generic-plan-service-${value}`}
                onClick={() => handleEditService(record)}
              >
                <Settings className="h-4 w-4 mr-2" />
                {t('common.actions.configure', { defaultValue: 'Configure' })}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              id={`remove-generic-plan-service-${value}`}
              className="text-red-600 focus:text-red-600"
              onClick={() => handleRemoveService(value)}
            >
              {t('common.actions.remove', { defaultValue: 'Remove' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  // Filter available services based on plan type and already added services
  const servicesAvailableToAdd = availableServices.filter(availService => {
    if (availService.is_active === false) {
      return false;
    }

    // Check if service is already added
    const isAlreadyAdded = planServices.some(ps => ps.service_id === availService.service_id);
    if (isAlreadyAdded) {
      return false;
    }

    // Products are only supported on Fixed contract lines in V1.
    if (availService.item_kind === 'product') {
      return planType === 'Fixed';
    }

    // Apply filtering logic based on plan type and the service's own billing_method
    if (planType === 'Hourly') {
      // For Hourly plans, exclude services with 'fixed' billing method directly from the service record
      return availService.billing_method !== 'fixed';
    }
    else if (planType === 'Usage') {
      // For Usage plans, exclude services with 'fixed' billing method
      return availService.billing_method !== 'fixed';
    }
    else if (planType === 'Fixed') {
      // For Fixed plans, only allow services with 'fixed' billing method
      return availService.billing_method === 'fixed';
    }

    // Default: allow service if not already added and no specific filter applies
    return true;
  });

  // Removed category map for rendering add list

  return (
    // Using div instead of Card
    <div>
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {isLoading ? (
        <div className="text-center py-4">
          {t('services.generic.loadingServices', { defaultValue: 'Loading services...' })}
        </div>
      ) : (
        <>
          <div className="mb-4">
            <DataTable
              id="generic-contract-line-services-table"
              data={planServices}
              columns={planServiceColumns}
              pagination={false}
              // Conditionally disable row click
              onRowClick={!disableEditing ? (row) => { if (canEditService(row)) handleEditService(row); } : undefined}
            />
            {planServices.length === 0 && (
              <p className="text-sm text-muted-foreground mt-2">
                {t('services.generic.emptyState', {
                  defaultValue: 'No services currently associated with this contract line.',
                })}
              </p>
            )}
          </div>

          <div className="mt-6 border-t pt-4">
            <h4 className="text-md font-medium mb-2">
              {t('services.generic.addServicesHeading', {
                defaultValue: 'Add services to contract line',
              })}
            </h4>
            {servicesAvailableToAdd.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t('services.generic.allServicesAssociated', {
                  defaultValue: 'All available services are already associated with this contract line.',
                })}
              </p>
            ) : (
              <>
                <div className="mb-3">
                  <div className="grid grid-cols-1 gap-2 max-h-60 overflow-y-auto border rounded p-2">
                    {servicesAvailableToAdd.map(service => {
                      // Use service_type_name directly from the service object (fetched via updated getServices)
                      const serviceTypeName = service.service_type_name || t('common.notAvailable', { defaultValue: 'N/A' }); // No cast needed now that IService includes service_type_name
                      const resolvedRate = resolveServiceRate(service);
                      const hasResolvedRate = resolvedRate.rate !== null;
                      const isCatalogDefault = resolvedRate.source === 'catalog-default';
                      const isSelected = selectedServicesToAdd.includes(service.service_id!);
                      const currencySymbol = getCurrencySymbol(contractCurrency);
                      const billingMethodOption = BILLING_METHOD_OPTIONS.find(opt => opt.value === service.billing_method);
                      const billingMethod = billingMethodOption
                        ? t(billingMethodOption.labelKey, { defaultValue: billingMethodOption.defaultLabel })
                        : service.billing_method;
                      const formattedRateAmount = ((resolvedRate.rate || 0) / 100).toFixed(2);
                      const rateDetail = hasResolvedRate
                        ? isCatalogDefault
                          ? t('services.generic.serviceToAdd.catalogDefaultRateDetail', {
                              defaultValue: 'Catalog default: {{symbol}}{{amount}}',
                              symbol: currencySymbol,
                              amount: formattedRateAmount,
                            })
                          : t('services.generic.serviceToAdd.rateDetail', {
                              defaultValue: 'Rate: {{symbol}}{{amount}}',
                              symbol: currencySymbol,
                              amount: formattedRateAmount,
                            })
                        : t('services.generic.serviceToAdd.noCurrencyPrice', {
                            defaultValue: 'No {{currency}} price',
                            currency: contractCurrency,
                          });

                      return (
                        <div
                          key={service.service_id}
                          className={`flex items-center space-x-2 p-2 hover:bg-muted/50 rounded ${!hasResolvedRate ? 'bg-warning/10' : ''}`}
                        >
                          <div>
                            <Checkbox
                              id={`add-generic-service-${service.service_id}`}
                              checked={isSelected}
                              onChange={(e) => {
                                if ((e.target as HTMLInputElement).checked) {
                                  setSelectedServicesToAdd([...selectedServicesToAdd, service.service_id!]);
                                } else {
                                  setSelectedServicesToAdd(selectedServicesToAdd.filter(id => id !== service.service_id));
                                  // Clear custom rate when deselecting
                                  if (customRates[service.service_id!] !== undefined) {
                                    const newRates = { ...customRates };
                                    delete newRates[service.service_id!];
                                    setCustomRates(newRates);
                                  }
                                }
                              }}
                              className="cursor-pointer"
                            />
                          </div>
                          <div className="flex-grow flex flex-col text-sm">
                            <span>{service.service_name}</span>
                            <span className="text-xs text-muted-foreground">
                              {t('services.generic.serviceToAdd.metadata', {
                                defaultValue: 'Service type: {{type}} | Method: {{method}}',
                                type: serviceTypeName,
                                method: billingMethod,
                              })}
                              {hasResolvedRate ? (
                                <> | {rateDetail}</>
                              ) : (
                                <> | <span className="text-amber-600">{rateDetail}</span></>
                              )}
                            </span>
                          </div>
                          {isTemplate && planType === 'Fixed' && isSelected && service.item_kind !== 'product' && (
                            <CustomSelect
                              id={`add-generic-service-basis-${service.service_id}`}
                              aria-label={tCatalog('fixedConfig.pricingBasis.label', { defaultValue: 'How does this service price?' })}
                              className="w-56"
                              value={pricingBases[service.service_id!] ?? 'bundle'}
                              onValueChange={(value) =>
                                setPricingBases({ ...pricingBases, [service.service_id!]: value === 'unit' ? 'unit' : 'bundle' })
                              }
                              options={[
                                { value: 'bundle', label: tCatalog('fixedConfig.pricingBasis.bundle.label', { defaultValue: 'Bundle price' }) },
                                { value: 'unit', label: tCatalog('fixedConfig.pricingBasis.unit.label', { defaultValue: 'Recurring seats/units' }) },
                              ]}
                            />
                          )}
                          {/* Manual rate: nothing resolves, or a per-unit template add resolves $0 */}
                          {(!hasResolvedRate || isZeroRateUnitAdd(service)) && isSelected && (
                            <div className="flex items-center gap-1">
                              <span className="text-xs text-muted-foreground">{currencySymbol}</span>
                              <input
                                id={`add-generic-service-rate-${service.service_id}`}
                                type="text"
                                inputMode="decimal"
                                placeholder={t('services.generic.serviceToAdd.enterRatePlaceholder', {
                                  defaultValue: 'Enter rate',
                                })}
                                value={rateInputValue(service)}
                                onChange={(e) => {
                                  const value = e.target.value.replace(/[^0-9.]/g, '');
                                  setCustomRates({ ...customRates, [service.service_id!]: value });
                                }}
                                className="w-20 px-2 py-1 text-xs border rounded"
                                onClick={(e) => e.stopPropagation()}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <Button
                  id="add-generic-plan-services-button"
                  onClick={handleAddService}
                  disabled={selectedServicesToAdd.length === 0}
                  className="w-full sm:w-auto"
                >
                  <Plus className="h-4 w-4 mr-2" />
                  {t('services.generic.addSelectedServices', {
                    defaultValue: 'Add selected ({{count}}) services',
                    count: selectedServicesToAdd.length,
                  })}
                </Button>
              </>
            )}
          </div>
        </>
      )}

      {editingService && isTemplate && (
        <TemplateLineServiceForm
          planService={editingService}
          typeConfig={editingService.typeConfig}
          service={availableServices.find(s => s.service_id === editingService.service_id)}
          currencyCode={contractCurrency}
          onClose={() => setEditingService(null)}
          onServiceUpdated={handleServiceUpdated}
        />
      )}

      {editingService && !isTemplate && (
        <ContractLineServiceForm
          planService={editingService}
          services={availableServices} // Pass all available services for context if needed by form
          // Removed serviceCategories prop
          onClose={() => setEditingService(null)}
          onServiceUpdated={handleServiceUpdated}
        />
      )}
    </div>
  );
};

export default GenericPlanServicesList; // Use default export
