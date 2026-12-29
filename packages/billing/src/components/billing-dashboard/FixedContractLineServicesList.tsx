// server/src/components/billing-dashboard/FixedPlanServicesList.tsx
'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Input } from '@alga-psa/ui/components/Input';
import { Plus, MoreVertical, HelpCircle } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { Tooltip } from '@alga-psa/ui/components/Tooltip'; // Corrected Tooltip import
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { IContractLine, IContractLineService, IService, IServiceCategory } from '@alga-psa/types';
import { IContractLineServiceConfiguration } from '@alga-psa/types';
import {
  getContractLineServices,
  addServiceToContractLine,
  removeServiceFromContractLine,
  updateContractLineService,
  getContractLineServicesWithConfigurations
} from '@alga-psa/billing/actions/contractLineServiceActions';
import { getServices } from '@alga-psa/billing/actions/serviceActions';
import { getServiceCategories } from '@alga-psa/billing/actions/categoryActions'; // Added import
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertCircle } from 'lucide-react';
import EditPlanServiceQuantityDialog from './contract-lines/EditContractLineServiceQuantityDialog';
import { getContractLineById } from '@alga-psa/billing/actions/contractLineAction';
import { getContractById } from '@alga-psa/billing/actions/contractActions';
import { getCurrencySymbol } from '@alga-psa/core';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { resolveContractAuthoringRate } from '../../lib/contractAuthoringRate';
// Removed ContractLineServiceForm import as 'Configure' is removed

interface FixedPlanServicesListProps {
  planId: string; // Changed from plan object to just planId
  onServiceAdded?: () => void; // Callback for when a service is added
  /**
   * Reports the quantity-weighted sum (minor units) of the associated
   * non-product services' resolved catalog rates. Used to seed an empty fixed
   * base-rate editor; it never replaces a populated value.
   */
  onServicesTotalResolved?: (totalCents: number) => void;
}

// Simplified interface for display
interface SimplePlanService extends IContractLineService {
  service_name?: string;
  service_category?: string; // This will now hold the name
  billing_method?: 'fixed' | 'hourly' | 'usage' | null;
  unit_of_measure?: string;
  default_rate?: number | null;
  quantity?: number; // Added quantity field
  item_kind?: 'service' | 'product';
  sku?: string | null;
}

// Define the structure returned by getPlanServicesWithConfigurations
type PlanServiceWithConfig = {
  service: IService & { service_type_name?: string };
  configuration: IContractLineServiceConfiguration;
  typeConfig?: any;
};
const FixedPlanServicesList: React.FC<FixedPlanServicesListProps> = ({ planId, onServiceAdded, onServicesTotalResolved }) => {
  const { t } = useTranslation('msp/billing');
  const { money } = useCurrencyFormat();
  const [planServices, setPlanServices] = useState<SimplePlanService[]>([]);
  const [availableServices, setAvailableServices] = useState<IService[]>([]);
  const [serviceCategories, setServiceCategories] = useState<IServiceCategory[]>([]); // Added state for categories
  const [selectedServicesToAdd, setSelectedServicesToAdd] = useState<string[]>([]);
  const [customRates, setCustomRates] = useState<Record<string, string>>({}); // Per-unit overrides for products missing currency prices
  const [contractCurrency, setContractCurrency] = useState<string>('USD');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedService, setSelectedService] = useState<SimplePlanService | null>(null);
  const [quantityDialogOpen, setQuantityDialogOpen] = useState(false);
  // Removed editingService state
  const onServicesTotalResolvedRef = useRef(onServicesTotalResolved);

  useEffect(() => {
    onServicesTotalResolvedRef.current = onServicesTotalResolved;
  }, [onServicesTotalResolved]);

  const fetchData = useCallback(async () => {
    if (!planId) return;

    setIsLoading(true);
    setError(null);

    try {
      // Fetch services with configurations to get service_type_name directly
      const [servicesWithConfigs, servicesResponse, planDetails] = await Promise.all([
        getContractLineServicesWithConfigurations(planId),
        getServices(1, 999, { item_kind: 'any' }),
        getContractLineById(planId)
      ]);
      // Extract the services array from the paginated response
      const allAvailableServices = Array.isArray(servicesResponse)
        ? servicesResponse
        : (servicesResponse.services || []);

      if (isReturnedActionError(servicesWithConfigs)) {
        setError(getErrorMessage(servicesWithConfigs));
        return;
      }
      if (isReturnedActionError(planDetails)) {
        setError(getErrorMessage(planDetails));
        return;
      }

      let resolvedCurrency = contractCurrency;

      if (planDetails?.contract_id) {
        const contract = await getContractById(planDetails.contract_id);
        if (isReturnedActionError(contract)) {
          setError(getErrorMessage(contract));
          return;
        }
        if (contract?.currency_code) {
          resolvedCurrency = contract.currency_code;
          setContractCurrency(contract.currency_code);
        }
      }
      
      // No need to fetch categories separately as we get service_type_name directly
      
      // Enhance associated services with details for display
      const enhancedServices: SimplePlanService[] = servicesWithConfigs.map((configInfo: PlanServiceWithConfig) => {
        return {
          contract_line_id: planId,
          service_id: configInfo.configuration.service_id,
          tenant: configInfo.configuration.tenant,
          created_at: configInfo.configuration.created_at,
          updated_at: configInfo.configuration.updated_at,
          service_name: configInfo.service.service_name || t('contractLineServices.unknownService', { defaultValue: 'Unknown service' }),
          service_category: configInfo.service.service_type_name || t('common.notAvailable', { defaultValue: 'N/A' }), // Now using service_type_name from IService
          billing_method: configInfo.service.billing_method,
          default_rate: configInfo.service.default_rate,
          quantity: configInfo.configuration.quantity, // Added quantity from configuration
          custom_rate: configInfo.configuration.custom_rate,
          item_kind: configInfo.service.item_kind,
          sku: configInfo.service.sku
        };
      });

      setPlanServices(enhancedServices);
      setAvailableServices(allAvailableServices);
      setSelectedServicesToAdd([]);

      // Report the resolved associated-service total so a legacy fixed line
      // with no base rate can seed the editor. Products bill on their own and
      // are excluded from the fixed base rate.
      if (onServicesTotalResolved) {
        const totalCents = enhancedServices.reduce((sum, row) => {
          if (row.item_kind === 'product') return sum;
          const catalogService = allAvailableServices.find(
            (service) => service.service_id === row.service_id
          );
          const resolved = resolveContractAuthoringRate(
            catalogService ?? { default_rate: row.default_rate },
            resolvedCurrency
          );
          const quantity = Number.isFinite(row.quantity as number) ? (row.quantity as number) : 1;
          return sum + Math.round((resolved.rate ?? 0) * quantity);
        }, 0);
        onServicesTotalResolvedRef.current?.(totalCents);
      }
    } catch (error) {
      console.error('Error fetching data:', error);
      setError(t('contractLineServices.errors.loadData', { defaultValue: 'Failed to load services data' }));
    } finally {
      setIsLoading(false);
    }
  }, [planId, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);


  const handleAddService = async () => {
    if (!planId || selectedServicesToAdd.length === 0) return;

    try {
      for (const serviceId of selectedServicesToAdd) {
        const serviceToAdd = availableServices.find(s => s.service_id === serviceId);
        if (serviceToAdd) {
          if (serviceToAdd.item_kind === 'product') {
            const catalogRate = serviceToAdd.prices?.find(p => p.currency_code === contractCurrency)?.rate ?? null;
            if (catalogRate == null) {
              const override = customRates[serviceId];
              const parsed = override != null ? parseFloat(override) : NaN;
              if (!override || !Number.isFinite(parsed)) {
                throw new Error(
                  t('contractLineServices.addSection.productMissingPrice', {
                    defaultValue: 'Product "{{name}}" has no {{currency}} price. Enter a custom rate before adding.',
                    name: serviceToAdd.service_name ?? '',
                    currency: contractCurrency,
                  })
                );
              }
              const cents = Math.round(parsed * 100);
              const result = await addServiceToContractLine(planId, serviceId, 1, cents);
              if (isReturnedActionError(result)) {
                setError(getErrorMessage(result));
                return;
              }
            } else {
              // Let the billing engine pick up the catalog price for the contract currency.
              const result = await addServiceToContractLine(planId, serviceId, 1);
              if (isReturnedActionError(result)) {
                setError(getErrorMessage(result));
                return;
              }
            }
          } else {
            // Fixed-fee services are billed via the contract line's base rate.
            const result = await addServiceToContractLine(planId, serviceId, 1);
            if (isReturnedActionError(result)) {
              setError(getErrorMessage(result));
              return;
            }
          }
        }
      }
      fetchData();
      setSelectedServicesToAdd([]);
      setCustomRates({});
      
      // Call the onServiceAdded callback if provided
      if (onServiceAdded) {
        onServiceAdded();
      }
    } catch (error) {
      console.error('Error adding services:', error);
      setError(t('contractLineServices.errors.addServices', { defaultValue: 'Failed to add services' }));
    }
  };

  const handleRemoveService = async (serviceId: string) => {
    if (!planId) return;

    try {
      const result = await removeServiceFromContractLine(planId, serviceId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      fetchData();
      
      // Call the onServiceAdded callback if provided (also useful when removing services)
      if (onServiceAdded) {
        onServiceAdded();
      }
    } catch (error) {
      console.error('Error removing service:', error);
      setError(t('contractLineServices.errors.removeService', { defaultValue: 'Failed to remove service' }));
    }
  };

  // Removed handleEditService and handleServiceUpdated

  // Add row click handler
  const handleRowClick = (record: SimplePlanService) => {
    setSelectedService(record);
    setQuantityDialogOpen(true);
  };

  const handleSaveService = async (
    serviceId: string,
    updates: { quantity: number; unitRateCents?: number | null }
  ) => {
    try {
      const result = await updateContractLineService(planId, serviceId, {
        quantity: updates.quantity,
        customRate: updates.unitRateCents,
      });
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      fetchData(); // Refresh the data
    } catch (error) {
      console.error('Error updating quantity:', error);
      throw error; // Let the dialog component handle the error
    }
  };

  const currencySymbol = getCurrencySymbol(contractCurrency);
  const getBillingMethodLabel = (value?: 'fixed' | 'hourly' | 'usage' | null) => {
    if (value === 'fixed') {
      return t('contractLineServices.billingMethods.fixed', { defaultValue: 'Fixed price' });
    }
    if (value === 'hourly') {
      return t('contractLineServices.billingMethods.hourly', { defaultValue: 'Hourly' });
    }
    if (value === 'usage') {
      return t('contractLineServices.billingMethods.usageBased', { defaultValue: 'Usage based' });
    }
    return t('common.notAvailable', { defaultValue: 'N/A' });
  };

  const getCatalogUnitPriceCents = (serviceId: string): number | null => {
    const service = availableServices.find((s) => s.service_id === serviceId);
    if (!service?.prices?.length) return null;
    const price = service.prices.find((p) => p.currency_code === contractCurrency);
    return price ? Number(price.rate) : null;
  };

const planServiceColumns: ColumnDefinition<SimplePlanService>[] = [
    {
      title: t('contractLineServices.table.serviceName', { defaultValue: 'Service name' }),
      dataIndex: 'service_name',
      render: (_value, record) => (
        <div className="flex items-center gap-2">
          <span>{record.service_name}</span>
          {record.item_kind === 'product' ? (
            <Badge variant="secondary">
              {t('contractLineServices.badges.product', { defaultValue: 'Product' })}
            </Badge>
          ) : (
            <Badge variant="secondary">
              {t('contractLineServices.badges.service', { defaultValue: 'Service' })}
            </Badge>
          )}
          {record.item_kind === 'product' && record.sku ? (
            <span className="text-xs text-muted-foreground">{record.sku}</span>
          ) : null}
        </div>
      ),
    },
    {
      title: t('contractLineServices.table.category', { defaultValue: 'Category' }),
      dataIndex: 'service_category',
      keep: 4, // Now displays the name
    },
    {
      title: t('contractLineServices.table.billingMethod', { defaultValue: 'Billing method' }),
      dataIndex: 'billing_method',
      keep: 3,
      render: (value) => getBillingMethodLabel(value),
    },
    {
      title: t('contractLineServices.table.quantity', { defaultValue: 'Quantity' }),
      dataIndex: 'quantity',
      keep: 1,
      render: (value) => value ?? 1, // Display quantity, default to 1 if null/undefined
    },
    // Removed UoM, Custom Rate, Config Type columns
    {
      title: ( // Use title prop for the header content
        <Tooltip content={ // Pass tooltip content to the 'content' prop
          <p>
            {t('contractLineServices.tooltip.defaultRate', {
              defaultValue: "Service's standard rate, used for internal value allocation and reporting within the fixed plan total. Not directly editable here.",
            })}
          </p>
        }>
          {/* Children are the trigger */}
          <span className="flex items-center cursor-help">
            {t('contractLineServices.table.defaultRate', { defaultValue: 'Default rate' })}
            <HelpCircle className="h-4 w-4 ml-1 text-muted-foreground" />
          </span>
        </Tooltip>
      ),
      dataIndex: 'default_rate',
      keep: 2,
      render: (_value, record) => {
        if (record.item_kind === 'product') {
          const overrideCents =
            record.custom_rate !== undefined && record.custom_rate !== null
              ? Number(record.custom_rate)
              : null;
          const catalogCents = getCatalogUnitPriceCents(record.service_id);
          const unitCents = overrideCents ?? catalogCents;
          if (unitCents === null) {
            return (
              <span className="text-amber-700">
                {t('contractLineServices.states.missingPrice', {
                  defaultValue: 'Missing {{currency}} price',
                  currency: contractCurrency,
                })}
              </span>
            );
          }
          return `${currencySymbol}${(unitCents / 100).toFixed(2)}`;
        }

        return record.default_rate != null
          ? money(Math.round(Number(record.default_rate)))
          : t('common.notAvailable', { defaultValue: 'N/A' });
      },
    },
    {
      title: t('contractLineServices.table.actions', { defaultValue: 'Actions' }),
      dataIndex: 'service_id',
      keep: 'always',
      render: (value, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`fixed-plan-service-actions-${value}`}
              variant="ghost"
              className="h-8 w-8 p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{t('common.openMenu', { defaultValue: 'Open menu' })}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {/* Removed Configure item */}
            <DropdownMenuItem
              id={`edit-quantity-fixed-plan-service-${value}`}
              onClick={(e) => {
                e.stopPropagation();
                setSelectedService(record);
                setQuantityDialogOpen(true);
              }}
            >
              {t('contractLineServices.actions.editQuantity', { defaultValue: 'Edit quantity' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`remove-fixed-plan-service-${value}`}
              className="text-red-600 focus:text-red-600"
              onClick={(e) => {
                e.stopPropagation(); // Prevent row click
                handleRemoveService(value);
              }}
            >
              {t('contractLineServices.actions.remove', { defaultValue: 'Remove' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  // Filter out items already in the plan. For fixed contract lines, allow fixed services and products.
  const servicesAvailableToAdd = availableServices.filter(
    availService =>
      // Check if service is not already added to the plan
      !planServices.some(ps => ps.service_id === availService.service_id) &&
      // Do not offer inactive catalog items for attachment
      availService.is_active !== false &&
      (availService.item_kind === 'product' || availService.billing_method === 'fixed')
  );

  return (
    // Using div instead of Card directly to avoid nested Card issues if used within another Card
    // Removed TooltipProvider wrapper
    <div>
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {isLoading ? (
        <div className="text-center py-4">
          {t('contractLineServices.states.loading', { defaultValue: 'Loading services...' })}
        </div>
      ) : (
        <>
          <div className="mb-4">
            <DataTable
              id="fixed-contract-line-services-table"
              data={planServices}
              columns={planServiceColumns}
              pagination={false} // Assuming pagination isn't needed for typical plan service lists
              onRowClick={handleRowClick} // Add row click handler
            />
             {planServices.length === 0 && (
               <p className="text-sm text-muted-foreground mt-2">
                 {t('contractLineServices.states.emptyAssociated', {
                   defaultValue: 'No services currently associated with this contract line.',
                 })}
               </p>
             )}
          </div>

          <div className="mt-6 border-t pt-4">
            <h4 className="text-md font-medium mb-2">
              {t('contractLineServices.addSection.title', { defaultValue: 'Add services to contract line' })}
            </h4>
             {servicesAvailableToAdd.length === 0 ? (
                 <p className="text-sm text-muted-foreground">
                   {t('contractLineServices.states.emptyAvailable', {
                     defaultValue: 'All available services are already associated with this contract line.',
                   })}
                 </p>
             ) : (
                 <>
                    <div className="mb-3">
                        <div className="grid grid-cols-1 gap-2 max-h-60 overflow-y-auto border rounded p-2">
                        {servicesAvailableToAdd.map(service => {
                            // Use service_type_name directly from the service object
                            const serviceTypeName = service.service_type_name || t('common.notAvailable', { defaultValue: 'N/A' });
                            const isProduct = service.item_kind === 'product';
                            const catalogRateCents =
                              isProduct
                                ? (service.prices?.find(p => p.currency_code === contractCurrency)?.rate ?? null)
                                : null;
                            return (
                                <div
                                key={service.service_id}
                                className="flex items-center space-x-2 p-1 hover:bg-muted/50 rounded"
                                >
                                <div>
                                    <Checkbox
                                        id={`add-service-${service.service_id}`}
                                        checked={selectedServicesToAdd.includes(service.service_id!)}
                                        onChange={(e) => {
                                            if ((e.target as HTMLInputElement).checked) {
                                                setSelectedServicesToAdd([...selectedServicesToAdd, service.service_id!]);
                                            } else {
                                                setSelectedServicesToAdd(selectedServicesToAdd.filter(id => id !== service.service_id));
                                            }
                                        }}
                                        className="cursor-pointer"
                                    />
                                </div>
                                <div className="flex-grow flex flex-col text-sm">
                                    <span className="flex items-center gap-2">
                                      {service.service_name}
                                      {isProduct ? (
                                        <Badge variant="secondary">
                                          {t('contractLineServices.badges.product', { defaultValue: 'Product' })}
                                        </Badge>
                                      ) : null}
                                    </span>
                                    <span className="text-xs text-muted-foreground">
                                    {t('contractLineServices.addSection.serviceType', {
                                      defaultValue: 'Service type: {{value}}',
                                      value: serviceTypeName,
                                    })}
                                    {' | '}
                                    {t('contractLineServices.addSection.method', {
                                      defaultValue: 'Method: {{value}}',
                                      value: getBillingMethodLabel(service.billing_method),
                                    })}
                                    {isProduct ? (
                                      <>
                                        {' | '}
                                        {catalogRateCents == null
                                          ? t('contractLineServices.addSection.catalogPriceMissing', {
                                              defaultValue: '{{currency}} price: missing',
                                              currency: contractCurrency,
                                            })
                                          : t('contractLineServices.addSection.catalogPrice', {
                                              defaultValue: '{{currency}} price: {{value}}',
                                              currency: contractCurrency,
                                              value: `${currencySymbol}${(Number(catalogRateCents) / 100).toFixed(2)}`,
                                            })}
                                      </>
                                    ) : (
                                      <>
                                        {' | '}
                                        {t('contractLineServices.addSection.rate', {
                                          defaultValue: 'Rate: {{value}}',
                                          value: money(Math.round(Number(service.default_rate))),
                                        })}
                                      </>
                                    )}
                                    </span>
                                    {isProduct && catalogRateCents == null && selectedServicesToAdd.includes(service.service_id!) && (
                                      <div className="mt-2 flex items-center gap-2">
                                        <span className="text-xs text-muted-foreground">
                                          {t('contractLineServices.addSection.customRate', {
                                            defaultValue: 'Custom {{currency}} rate',
                                            currency: contractCurrency,
                                          })}
                                        </span>
                                        <div className="relative w-28">
                                          <span className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground text-xs">
                                            {currencySymbol}
                                          </span>
                                          <Input
                                            id={`fixed-add-product-rate-${service.service_id}`}
                                            type="text"
                                            inputMode="decimal"
                                            value={customRates[service.service_id] ?? ''}
                                            onChange={(e) => {
                                              const sanitized = e.target.value.replace(/[^0-9.]/g, '');
                                              const decimalCount = (sanitized.match(/\\./g) || []).length;
                                              if (decimalCount <= 1) {
                                                setCustomRates((prev) => ({ ...prev, [service.service_id!]: sanitized }));
                                              }
                                            }}
                                            className="pl-6 text-sm"
                                          />
                                        </div>
                                      </div>
                                    )}
                                </div>
                                </div>
                            );
                        })}
                        </div>
                    </div>
                    <Button
                        id="add-fixed-plan-services-button"
                        onClick={handleAddService}
                        disabled={selectedServicesToAdd.length === 0}
                        className="w-full sm:w-auto" // Adjust width
                    >
                        <Plus className="h-4 w-4 mr-2" />
                        {selectedServicesToAdd.length > 0
                          ? t('contractLineServices.actions.addSelectedServicesWithCount', {
                              defaultValue: 'Add selected services ({{count}})',
                              count: selectedServicesToAdd.length,
                            })
                          : t('contractLineServices.actions.addSelectedServices', {
                              defaultValue: 'Add selected services',
                            })}
                    </Button>
                 </>
             )}
          </div>
        </>
      )}
      {/* Removed ContractLineServiceForm modal */}

      {/* Add the dialog component */}
      {selectedService && (
        <EditPlanServiceQuantityDialog
          isOpen={quantityDialogOpen}
          onOpenChange={setQuantityDialogOpen}
          planId={planId}
          serviceId={selectedService.service_id}
          serviceName={selectedService.service_name || t('contractLineServices.unknownService', { defaultValue: 'Unknown service' })}
          currentQuantity={selectedService.quantity || 1}
          currencySymbol={selectedService.item_kind === 'product' ? currencySymbol : undefined}
          currentUnitRateCents={
            selectedService.item_kind === 'product' ? (selectedService.custom_rate ?? null) : undefined
          }
          onSave={(updates) => handleSaveService(selectedService.service_id, updates)}
        />
      )}
    </div>
    // Removed TooltipProvider wrapper
  );
};

export default FixedPlanServicesList; // Use default export if preferred
