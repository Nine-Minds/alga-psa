'use client';


import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@alga-psa/ui/components/Table';
import { Plus, Check } from 'lucide-react';
import {
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IService,
} from '@alga-psa/types';
import { getServices } from '@alga-psa/billing/actions/serviceActions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useProductCatalogRates } from '../../../hooks/useProductCatalogRates';
import { resolveContractAuthoringRate } from '../../../lib/contractAuthoringRate';

const isReturnedActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

export interface ContractLineServiceSelection {
  service: IService;
  quantity: number;
  customRate: number | null;
  configurationType: 'Fixed' | 'Hourly' | 'Usage';
  typeConfig: Partial<
    IContractLineServiceFixedConfig |
    IContractLineServiceHourlyConfig |
    IContractLineServiceUsageConfig
  >;
}

interface ServiceSelectionDialogProps {
  isOpen: boolean;
  onClose: () => void;
  contractLineType: 'Fixed' | 'Hourly' | 'Usage';
  currencyCode: string;
  onServicesSelected: (services: ContractLineServiceSelection[]) => void | Promise<void>;
  existingServiceIds?: string[];
}

export function ServiceSelectionDialog({ 
  isOpen, 
  onClose, 
  contractLineType,
  currencyCode,
  onServicesSelected,
  existingServiceIds = []
}: ServiceSelectionDialogProps) {
  const { t } = useTranslation(['msp/service-catalog', 'msp/contracts']);
  const { formatCurrency } = useFormatters();
  const [partsPricedKitIds, setPartsPricedKitIds] = useState<Set<string>>(new Set());
  const [services, setServices] = useState<IService[]>([]);
  const [filteredServices, setFilteredServices] = useState<IService[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedServices, setSelectedServices] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);

  const productIds = React.useMemo(
    () => services.filter((service) => service.item_kind === 'product').map((service) => service.service_id),
    [services],
  );
  const { rates: productRates } = useProductCatalogRates(
    isOpen && contractLineType === 'Fixed' ? currencyCode : undefined,
    productIds,
  );

  // Fetch services when dialog opens
  useEffect(() => {
    let cancelled = false;
    const fetchServices = async () => {
      if (!isOpen) return;
      
      try {
        setLoading(true);
        setError(null);
        
        const servicesResponse = await getServices(1, 999, {
          item_kind: contractLineType === 'Fixed' ? 'any' : 'service',
          is_active: true,
          ...(contractLineType === 'Fixed' ? { includePartsPricedKitIds: true } : {}),
        });

        if (cancelled) return;
        if (isReturnedActionError(servicesResponse)) {
          setError(getErrorMessage(servicesResponse));
          return;
        }

        // Extract the services array from the paginated response
        const servicesData = Array.isArray(servicesResponse)
          ? servicesResponse
          : (servicesResponse.services || []);

        // Products are only supported on fixed/product-capable lines. Keep a
        // defensive client-side filter even though the action narrows the fetch.
        const itemKindFiltered = contractLineType === 'Fixed'
          ? servicesData
          : servicesData.filter((service) => service.item_kind !== 'product');

        // Filter out services that are already in the contract line.
        const availableServices = itemKindFiltered.filter(
          service => !existingServiceIds.includes(service.service_id)
        );
        
        setPartsPricedKitIds(new Set(servicesResponse.partsPricedKitIds));
        setServices(availableServices);
        setFilteredServices(availableServices);
      } catch (err) {
        if (cancelled) return;
        console.error('Error fetching services:', err);
        setError(t('serviceSelection.errors.load', { defaultValue: 'Failed to load services' }));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetchServices();
    return () => { cancelled = true; };
  }, [contractLineType, existingServiceIds, isOpen, t]);

  // Filter services based on search query and selected category
  useEffect(() => {
    let filtered = services;
    
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      filtered = filtered.filter(service =>
        service.service_name.toLowerCase().includes(query) ||
        (service.service_type_name || '').toLowerCase().includes(query) ||
        service.unit_of_measure.toLowerCase().includes(query)
      );
    }
    
    if (selectedCategory) {
      filtered = filtered.filter(service => service.service_type_name === selectedCategory);
    }
    
    setFilteredServices(filtered);
  }, [searchQuery, selectedCategory, services]);

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(e.target.value);
  };

  const handleCategorySelect = (categoryId: string | null) => {
    setSelectedCategory(categoryId === selectedCategory ? null : categoryId);
  };

  const toggleServiceSelection = (serviceId: string) => {
    setSelectedServices(prev => {
      if (prev.includes(serviceId)) {
        return prev.filter(id => id !== serviceId);
      } else {
        return [...prev, serviceId];
      }
    });
  };

  const resolveRate = (service: IService): number | null | undefined => {
    if (service.item_kind === 'product') {
      const catalogRate = productRates[service.service_id];
      if (catalogRate) return catalogRate.currency_rate;
      return partsPricedKitIds.has(service.service_id) ? null : undefined;
    }
    return resolveContractAuthoringRate(service, currencyCode).rate ?? 0;
  };

  const handleAddServices = async () => {
    if (selectedServices.length === 0) return;
    
    try {
      setAdding(true);
      setError(null);
      
      const selections = selectedServices.map((serviceId): ContractLineServiceSelection => {
        const selectedService = services.find((service) => service.service_id === serviceId);
        if (!selectedService) {
          throw new Error(`Selected service ${serviceId} is no longer available`);
        }

        // The editor continues to look up a product's price live. A stored
        // rate is only set when the author explicitly enters an override.
        const resolvedRate = selectedService.item_kind === 'product' ? null : resolveRate(selectedService) ?? null;
        const typeConfig = contractLineType === 'Hourly'
          ? { hourly_rate: resolvedRate ?? undefined }
          : contractLineType === 'Usage'
            ? {
                base_rate: resolvedRate ?? undefined,
                unit_of_measure: selectedService.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label,
              }
            // A Fixed member's authoring default is the catalog price per unit.
            : { base_rate: resolvedRate, base_rate_basis: 'per_unit' as const };

        return {
          service: selectedService,
          quantity: 1,
          customRate: resolvedRate,
          configurationType: contractLineType,
          typeConfig,
        };
      });

      // The parent editor owns persistence. Keeping this callback local makes
      // the picker part of the contract-line draft, so its outer Cancel action
      // can discard additions along with every other unsaved edit.
      await onServicesSelected(selections);

      setSelectedServices([]);
      onClose();
    } catch (err) {
      console.error('Error adding services to contract line:', err);
      setError(t('serviceSelection.errors.add', { defaultValue: 'Failed to add services to contract line' }));
    } finally {
      setAdding(false);
    }
  };

  // Group services by type for quick selection
  const serviceTypes = React.useMemo(() => {
    const types = new Set<string>();
    services.forEach(service => {
      if (service.service_type_name) types.add(service.service_type_name);
    });
    return Array.from(types);
  }, [services]);

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      id="service-selection-dialog"
      title={t('serviceSelection.title', { defaultValue: 'Add services & products to contract line' })}
      className="max-w-4xl"
      footer={(
        <div className="flex justify-between w-full">
          <div>
            {selectedServices.length > 0 && (
              <span className="text-sm text-muted-foreground">
                {selectedServices.length === 1
                  ? t('serviceSelection.selection.countOne', {
                      count: selectedServices.length,
                      defaultValue: '{{count}} service selected',
                    })
                  : t('serviceSelection.selection.countOther', {
                      count: selectedServices.length,
                      defaultValue: '{{count}} services selected',
                    })}
              </span>
            )}
          </div>
          <div className="flex gap-toolbar">
            <Button
              id="cancel-service-selection-button"
              variant="outline"
              onClick={onClose}
            >
              {t('serviceSelection.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="add-selected-services-button"
              onClick={handleAddServices}
              disabled={selectedServices.length === 0 || loading || adding || Boolean(error)}
            >
              {adding
                ? t('serviceSelection.actions.adding', { defaultValue: 'Adding...' })
                : t('serviceSelection.actions.addSelected', {
                    defaultValue: 'Add selected services',
                  })}
            </Button>
          </div>
        </div>
      )}
    >
      <DialogContent className="flex flex-col">

        <div className="flex flex-col space-y-block h-full">
          {/* Search and filters */}
          <div className="flex flex-col gap-field shrink-0">
            <SearchInput
              id="service-search-input"
              placeholder={t('serviceSelection.searchPlaceholder', {
                defaultValue: 'Search services/products...',
              })}
              className="w-full"
              value={searchQuery}
              onChange={handleSearchChange}
              onClear={() => setSearchQuery('')}
            />

            <div className="flex flex-wrap gap-toolbar">
              {serviceTypes.map((type, index) => (
                <Button
                  key={type}
                  id={`service-type-filter-button-${index}`}
                  variant={selectedCategory === type ? "default" : "outline"}
                  size="sm"
                  onClick={() => handleCategorySelect(type)}
                >
                  {type}
                </Button>
              ))}
            </div>
          </div>
          
          {/* Service list */}
          <div className="overflow-auto flex-1 border rounded-md">
            {loading ? (
              <div className="flex justify-center items-center h-40">
                <p className="text-muted-foreground">
                  {t('serviceSelection.states.loading', { defaultValue: 'Loading services...' })}
                </p>
              </div>
            ) : error ? (
              <div className="flex justify-center items-center h-40">
                <p className="text-red-500">{error}</p>
              </div>
            ) : filteredServices.length === 0 ? (
              <div className="flex justify-center items-center h-40">
                <p className="text-muted-foreground">
                  {t('serviceSelection.states.empty', { defaultValue: 'No services found' })}
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[40px]"></TableHead>
                    <TableHead>
                      {t('serviceSelection.table.itemName', { defaultValue: 'Item name' })}
                    </TableHead>
                    <TableHead>
                      {t('serviceSelection.table.type', { defaultValue: 'Type' })}
                    </TableHead>
                    <TableHead>
                      {t('serviceSelection.table.unit', { defaultValue: 'Unit' })}
                    </TableHead>
                    <TableHead>
                      {t('serviceSelection.table.rate', { defaultValue: 'Rate' })}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredServices.map(service => (
                    <TableRow 
                      key={service.service_id}
                      className={selectedServices.includes(service.service_id)
                        ? 'bg-[rgb(var(--color-primary-50))] dark:bg-[rgb(var(--color-primary-400)/0.20)]'
                        : ''}
                      onClick={() => toggleServiceSelection(service.service_id)}
                      style={{ cursor: 'pointer' }}
                    >
                      <TableCell>
                        <div className="flex items-center justify-center h-5 w-5 rounded-full border border-[rgb(var(--color-border-300))] bg-card">
                          {selectedServices.includes(service.service_id) && (
                            <Check className="h-3 w-3 text-blue-600" />
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-toolbar">
                          <span>{service.service_name}</span>
                          <Badge variant={service.item_kind === 'product' ? 'default' : 'outline'}>
                            {service.item_kind === 'product'
                              ? t('serviceSelection.table.product', { defaultValue: 'Product' })
                              : t('serviceSelection.table.service', { defaultValue: 'Service' })}
                          </Badge>
                        </div>
                      </TableCell>
                      <TableCell>
                        {service.service_type_name || t('serviceSelection.table.unknown', { defaultValue: 'Unknown' })}
                      </TableCell>
                      <TableCell>{service.unit_of_measure}</TableCell>
                      <TableCell>
                        {(() => {
                          const rate = resolveRate(service);
                          if (rate === undefined) return '—';
                          return rate === null
                            ? t('msp/contracts:wizardProducts.validation.noCurrencyPriceEnterUnitPrice', {
                                defaultValue: 'No {{currency}} price in the catalog. Enter a unit price.',
                                currency: currencyCode,
                              })
                            : formatCurrency(rate / 100, currencyCode);
                        })()}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
          
          {/* Quick add section */}
          <div className="flex flex-wrap gap-toolbar p-tile bg-muted rounded-md">
            <span className="text-sm font-medium text-[rgb(var(--color-text-700))] mr-toolbar">
              {t('serviceSelection.quickAdd.label', { defaultValue: 'Quick add:' })}
            </span>
            {serviceTypes.map((type, index) => (
              <Button
                key={`quick-add-${type}`}
                id={`quick-add-service-type-button-${index}`}
                variant="soft"
                size="sm"
                className="flex items-center gap-1"
                onClick={() => {
                  // Find all services of this type and select them
                  const serviceIdsOfType = services
                    .filter(s => s.service_type_name === type)
                    .map(s => s.service_id);
                  
                  setSelectedServices(prev => {
                    const newSelection = [...prev];
                    
                    serviceIdsOfType.forEach(id => {
                      if (!newSelection.includes(id)) {
                        newSelection.push(id);
                      }
                    });
                    
                    return newSelection;
                  });
                }}
              >
                <Plus className="h-3 w-3" />
                {t('serviceSelection.quickAdd.allType', {
                  type,
                  defaultValue: 'All {{type}}',
                })}
              </Button>
            ))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
