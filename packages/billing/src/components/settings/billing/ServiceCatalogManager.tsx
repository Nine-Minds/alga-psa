'use client';

import { useCatalogRateNotifier } from '@alga-psa/ui/lib/catalogRateNotifications';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { UnitOfMeasureInput, type UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { BulkActionBar } from '@alga-psa/ui/components/BulkActionBar';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import toast from 'react-hot-toast';
import { DeleteEntityDialog } from '@alga-psa/ui';
// Import new action and types
import { getServices, updateService, updateServicePricing, previewServicePriceRemoval, deleteService, getServiceTypesForSelection, PaginatedServicesResponse, createServiceTypeInline, updateServiceTypeInline, deleteServiceTypeInline } from '../../../actions/serviceActions';
import { getServiceContractUsage, getServiceContractUsageBatch, applyServicePriceChange, type ServiceContractUsage } from '../../../actions/servicePriceRolloutActions';
import PriceChangeRolloutDialog from './PriceChangeRolloutDialog';
import RateReviewDialog from './RateReviewDialog';
import { getDefaultBillingSettings } from '../../../actions/billingSettingsActions';
import { CURRENCY_OPTIONS, getCurrencySymbol } from '@alga-psa/core';
import {
  minorUnitsToRateText,
  rateTextToMinorUnits,
  rescaleRateToCurrency,
} from '@alga-psa/billing/lib/currency/rateInput';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { getServiceCategories } from '../../../actions/categoryActions';
// Import action to get tax rates
import { getTaxRates } from '../../../actions/taxRateActions';
import { IService, IServiceCategory, IServiceType, IServicePrice, DeletionValidationResult } from '@alga-psa/types'; // Added IServiceType, IServicePrice
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
// Import ITaxRate interface
import { ITaxRate } from '@alga-psa/types'; // Corrected import path if needed
import { Card, CardContent, CardHeader } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ColumnDefinition } from '@alga-psa/types';
import { QuickAddService } from './QuickAddService';
import { EditableServiceTypeSelect } from '@alga-psa/ui/components/EditableServiceTypeSelect';
import { Ban, CheckCircle, MoreVertical, Trash2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

const BILLING_METHOD_OPTION_VALUES = ['fixed', 'hourly', 'usage'] as const;

const LICENSE_TERM_OPTION_VALUES = ['monthly', 'annual', 'perpetual'] as const;

// Sorting is server-side: the list is paginated, so a client-side sort would only
// reorder the page in hand. Each entry is both a DataTable column id and a
// getServices sort field; the remaining columns are rendered from client-side
// lookups or per-page aggregates the server cannot order by, so they are declared
// non-sortable rather than left to no-op.
const SORTABLE_COLUMN_IDS = ['service_name', 'billing_method'] as const;
type ServiceSortField = (typeof SORTABLE_COLUMN_IDS)[number];

// Bulk activate/deactivate composes the single-item action, so the selection is
// issued in small batches instead of one request per row all at once.
const BULK_CHUNK_SIZE = 10;

const ServiceCatalogManager: React.FC = () => {
  const notifyRates = useCatalogRateNotifier();
  const { t } = useTranslation('msp/billing-settings');
  const { money } = useCurrencyFormat();
  const { formatDate } = useFormatters();
  const [defaultCurrency, setDefaultCurrency] = useState('USD');
  const [services, setServices] = useState<IService[]>([]);
  // Note: Categories are currently hidden in favor of using Service Types for organization
  const [categories, setCategories] = useState<IServiceCategory[]>([]);
  // Update state type to match what getServiceTypesForSelection returns
  const [allServiceTypes, setAllServiceTypes] = useState<{ id: string; name: string; is_standard: boolean }[]>([]);
  const [editingService, setEditingService] = useState<(IService & {
    inventory_count?: number;
    seat_limit?: number;
  }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [serviceToDelete, setServiceToDelete] = useState<string | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  // Using Service Type filter instead of categories
  const [selectedServiceType, setSelectedServiceType] = useState<string>('all');
  const [selectedBillingMethod, setSelectedBillingMethod] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [searchInputValue, setSearchInputValue] = useState('');
  const [sortBy, setSortBy] = useState<ServiceSortField>('service_name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  // State for tax rates - Use full ITaxRate
  const [taxRates, setTaxRates] = useState<ITaxRate[]>([]);
  const [isLoadingTaxRates, setIsLoadingTaxRates] = useState(true);
  const [errorTaxRates, setErrorTaxRates] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10); // Default page size
  const [totalCount, setTotalCount] = useState(0);
  // State for rate input (display value while typing)
  const [rateInput, setRateInput] = useState<string>('');
  // State for editing prices (multi-currency support)
  const [editingPrices, setEditingPrices] = useState<Array<{ currency_code: string; rate: number }>>([]);
  // Baseline primary price (cents) captured from the DB-effective price when
  // the edit dialog opens. `editingService.default_rate` is mutated by the
  // primary input's onBlur, so comparing the new rate against it can never
  // detect a change; the snapshot is what the rollout guard must use.
  const originalPriceCentsRef = useRef<number | null>(null);
  // Price-change rollout: when the effective rate changed and the service is on
  // a contract, saving opens the rollout dialog instead of writing immediately.
  const [pendingPriceChange, setPendingPriceChange] = useState<{
    serviceId: string;
    serviceName: string;
    newRateCents: number;
    currency: string;
    service: IService;
    prices: Array<{ currency_code: string; rate: number }>;
  } | null>(null);
  // Removing a currency changes the effective rows but preserves history and book ownership.
  const [pendingRemoval, setPendingRemoval] = useState<{ retired: number; cleared: number; priceBookNames: string[]; preservedHistoricalCount: number; preservedPublishedBookCount: number } | null>(null);
  const removalConfirmedRef = useRef(false);
  const [isRateReviewOpen, setIsRateReviewOpen] = useState(false);
  // Entry point B (plan §3.2): "used on N contracts" per catalog service, and
  // the read-only dialog it opens with no pending price change.
  const [usageByService, setUsageByService] = useState<Record<string, ServiceContractUsage>>({});
  const [reviewingService, setReviewingService] = useState<IService | null>(null);
  // LEVERAGE: pattern catalog-list-query — keep catalog filters server-paginated and guard overlapping requests.
  const memoizedFilteredServices = useMemo(() => services, [services]);
  const [selectedServiceIds, setSelectedServiceIds] = useState<Set<string>>(new Set());
  const [isBulkProcessing, setIsBulkProcessing] = useState(false);
  const [isBulkDeleteOpen, setIsBulkDeleteOpen] = useState(false);
  const rangeSelect = useRangeSelection<IService>({
    items: memoizedFilteredServices,
    getId: (service) => service.service_id,
    selectedIds: selectedServiceIds,
    onSelectedIdsChange: setSelectedServiceIds,
  });
  const visibleServiceIds = useMemo(
    () =>
      memoizedFilteredServices
        .map((service) => service.service_id)
        .filter((serviceId): serviceId is string => Boolean(serviceId)),
    [memoizedFilteredServices]
  );
  const selectedVisibleCount = useMemo(
    () => visibleServiceIds.filter((serviceId) => selectedServiceIds.has(serviceId)).length,
    [visibleServiceIds, selectedServiceIds]
  );
  const allVisibleSelected =
    visibleServiceIds.length > 0 && selectedVisibleCount === visibleServiceIds.length;
  const clearSelection = useCallback(() => setSelectedServiceIds(new Set()), []);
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
  );
  const licenseTermOptions = useMemo(
    () =>
      LICENSE_TERM_OPTION_VALUES.map((value) => ({
        value,
        label: t(`common.licenseTerm.${value}`, {
          defaultValue: value.charAt(0).toUpperCase() + value.slice(1),
        }),
      })),
    [t]
  );
  const selectedServiceTypeName = useMemo(
    () => allServiceTypes.find((type) => type.id === editingService?.custom_service_type_id)?.name,
    [allServiceTypes, editingService?.custom_service_type_id]
  );

  // Track when page changes are from user interaction vs. programmatic updates
  const [userChangedPage, setUserChangedPage] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const latestRequestRef = useRef(0);
  const isInitialMountRef = useRef(true);
  const isInitialSortRef = useRef(true);
  const serviceToDeleteName = useMemo(() => {
    if (!serviceToDelete) {
      return t('serviceCatalog.table.thisService', { defaultValue: 'this service' });
    }
    return (
      services.find((service) => service.service_id === serviceToDelete)?.service_name ||
      t('serviceCatalog.table.thisService', { defaultValue: 'this service' })
    );
  }, [serviceToDelete, services, t]);
  
  // Add effect to refetch data when page changes from user interaction
  useEffect(() => {
    if (userChangedPage) {
      console.log(`Current page changed to: ${currentPage}, fetching data...`);
      fetchServices(true);
      setUserChangedPage(false);
    }
  }, [currentPage, userChangedPage]);

  // Add effect to refetch when filters change
  useEffect(() => {
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      return;
    }
    setCurrentPage(1);
    clearSelection();
    fetchServices(false);
  }, [selectedServiceType, selectedBillingMethod, searchTerm]);

  // Reordering keeps the operator on the page they are reading: the row count is
  // unchanged, so page 2 of the new order is still a page of results.
  useEffect(() => {
    if (isInitialSortRef.current) {
      isInitialSortRef.current = false;
      return;
    }
    clearSelection();
    fetchServices(true);
  }, [sortBy, sortDirection]);

  useEffect(() => {
    fetchServices(false); // Initial fetch starts at page 1
    fetchCategories();
    fetchAllServiceTypes(); // Fetch service types
    fetchTaxRates(); // Fetch tax rates instead of regions
    getDefaultBillingSettings()
      .then((settings) => setDefaultCurrency(settings.defaultCurrencyCode || 'USD'))
      .catch(() => {});
  }, []);

  // Function to fetch all service types
  const fetchAllServiceTypes = async () => {
    try {
      const types = await getServiceTypesForSelection();
      if (isActionMessageError(types) || isActionPermissionError(types)) {
        setError(getErrorMessage(types));
        setAllServiceTypes([]);
        return;
      }
      setAllServiceTypes(types);
    } catch (fetchError) {
      console.error('Error fetching service types:', fetchError);
      if (fetchError instanceof Error) {
        setError(fetchError.message);
      } else {
        setError(t('serviceCatalog.errors.fetchServiceTypesUnknown', {
          defaultValue: 'An unknown error occurred while fetching service types'
        }));
      }
    }
  };

  // Fetch tax rates instead of regions
  const fetchTaxRates = async () => {
   try {
       setIsLoadingTaxRates(true);
       // Use getTaxRates which returns ITaxRate[]
       const rates = await getTaxRates(); // Fetches active rates by default
       if (isActionMessageError(rates) || isActionPermissionError(rates)) {
         setErrorTaxRates(getErrorMessage(rates));
         setTaxRates([]);
         return;
       }
       setTaxRates(rates);
       setErrorTaxRates(null);
   } catch (error) {
       console.error('Error loading tax rates:', error);
       setErrorTaxRates(t('serviceCatalog.errors.fetchTaxRates', {
         defaultValue: 'Failed to load tax rates.'
       }));
       setTaxRates([]); // Clear rates on error
   } finally {
       setIsLoadingTaxRates(false);
   }
  };

  // Keep track of whether we're in the middle of an update operation
  const [isUpdatingService, setIsUpdatingService] = useState(false);
  
  /**
   * Batched indexed aggregate for the visible services on the current page (plan §3.2).
   * One Server Action replaces N per-row calls (which Next.js serializes one by one);
   * a failed count degrades to no badge, never to a broken table.
   */
  const loadUsageCounts = useCallback(async (pageServices: IService[]) => {
    const ids = pageServices
      .map((service) => service.service_id)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) return;

    try {
      const batch = await getServiceContractUsageBatch(ids);
      if (isActionMessageError(batch) || isActionPermissionError(batch)) {
        return;
      }
      setUsageByService((prev) => ({
        ...prev,
        ...batch,
      }));
    } catch (usageError) {
      console.error('Error loading contract usage batch for services:', usageError);
    }
  }, []);

  const fetchServices = async (preservePage = false) => {
    const requestId = ++latestRequestRef.current;
    setIsLoading(true);
    try {
      const pageToFetch = preservePage ? currentPage : 1;
      const response = await getServices(pageToFetch, pageSize, {
        item_kind: 'service',
        search: searchTerm.trim() || undefined,
        custom_service_type_id: selectedServiceType === 'all' ? undefined : selectedServiceType,
        billing_method: selectedBillingMethod === 'all'
          ? undefined
          : selectedBillingMethod as 'fixed' | 'hourly' | 'usage',
        sort: sortBy,
        order: sortDirection,
      });
      if (requestId !== latestRequestRef.current) return;
      if (isActionMessageError(response) || isActionPermissionError(response)) {
        setError(getErrorMessage(response));
        setServices([]);
        setTotalCount(0);
        return;
      }
      setTotalCount(response.totalCount);
      setServices(response.services);
      
      // If we're preserving the page and response came back with a different page
      // (which could happen if the current page no longer exists after an update)
      if (preservePage && response.page !== currentPage) {
        setCurrentPage(response.page);
      }
      
      setError(null);
    } catch (error) {
      if (requestId !== latestRequestRef.current) return;
      console.error('Error fetching services:', error);
      setError(t('serviceCatalog.errors.fetchServices', { defaultValue: 'Failed to fetch services' }));
    } finally {
      if (requestId === latestRequestRef.current) {
        setIsLoading(false);
        setHasLoadedOnce(true);
      }
    }
  };

  // Load the "used on N contracts" count for the services actually on screen.
  useEffect(() => {
    void loadUsageCounts(services);
  }, [services, loadUsageCounts]);

  const fetchCategories = async () => {
    try {
      const fetchedCategories = await getServiceCategories();
      if (isActionMessageError(fetchedCategories) || isActionPermissionError(fetchedCategories)) {
        setError(getErrorMessage(fetchedCategories));
        return;
      }
      setCategories(fetchedCategories);
      setError(null);
    } catch (error) {
      console.error('Error fetching categories:', error);
      setError(t('serviceCatalog.errors.fetchCategories', { defaultValue: 'Failed to fetch categories' }));
    }
  };

  // Add effect to monitor services changes and maintain pagination
  useEffect(() => {
    if (isUpdatingService) {
      console.log(`Service update detected, preserving page at: ${currentPage}`);
      // Wait for next render cycle to ensure page is preserved
      const timer = setTimeout(() => {
        setIsUpdatingService(false);
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [services, isUpdatingService, currentPage]);

  const handleUpdateService = async () => {
    if (!editingService) return;
    // Check for custom_service_type_id
    if (!editingService.custom_service_type_id) {
      setError(t('serviceCatalog.errors.serviceTypeRequired', { defaultValue: 'Service type is required' }));
      return;
    }

    // Validate at least one price is set
    if (editingPrices.length === 0) {
      setError(t('serviceCatalog.errors.priceRequired', { defaultValue: 'At least one price is required' }));
      return;
    }

    // Ensure editingService is not null and has an ID
    if (!editingService?.service_id) {
      setError(t('serviceCatalog.errors.missingId', {
        defaultValue: 'Cannot update service without an ID.'
      }));
      return;
    }

    const service = editingService;
    const prices = editingPrices;
    // Derive the submitted primary rate from the live text input first. A save
    // can run before the field ever blurs (clicking Save does not guarantee the
    // blur has flushed), so `editingPrices[0]` may still hold the old value;
    // trusting it silently discards what the operator typed.
    const fallbackRateCents = Math.round(Number(prices[0]?.rate ?? 0));
    // Scaled by the primary price's own currency: a rate typed as 50 on a JPY price is
    // ¥50, and a fixed ×100 would store 5000 for the invoice to bill as ¥5,000.
    const primaryCurrency = prices[0]?.currency_code ?? defaultCurrency;
    const parsedRateCents =
      rateInput.trim() === '' ? Number.NaN : rateTextToMinorUnits(rateInput, primaryCurrency);
    const newRateCents = Number.isFinite(parsedRateCents) ? parsedRateCents : fallbackRateCents;
    // The baseline is the price that was effective when the dialog opened, held
    // outside mutable editing state (see `originalPriceCentsRef`).
    const oldRateCents = originalPriceCentsRef.current;
    // Keep the persisted prices in step with the typed rate so the rollout's
    // Apply/Skip paths (and a direct save) write what the operator actually saw.
    const effectivePrices = prices.map((price, index) =>
      index === 0 ? { ...price, rate: newRateCents } : price,
    );

    // A save that drops a currency retires its current row and clears ordinary
    // future rows, while preserving earlier history and scheduled price books.
    // Confirm with the same counts the save operation will apply.
    if (removalConfirmedRef.current) {
      removalConfirmedRef.current = false;
    } else {
      const removal = await previewServicePriceRemoval(service.service_id, effectivePrices.map((price) => price.currency_code));
      if ('removedCount' in removal && removal.removedCount > 0) {
        setPendingRemoval({ retired: removal.currentRetiredCount, cleared: removal.ordinaryFutureClearedCount, priceBookNames: removal.priceBookNames, preservedHistoricalCount: removal.preservedHistoricalCount, preservedPublishedBookCount: removal.preservedPublishedBookCount });
        return;
      }
    }

    // A changed rate on a service that is on at least one contract opens the
    // rollout dialog so the operator can choose when it takes effect.
    if (prices.length > 0 && newRateCents !== oldRateCents) {
      try {
        const usage = await getServiceContractUsage(service.service_id);
        if (!('contractCount' in usage)) {
          setError(t('serviceCatalog.errors.update', { defaultValue: 'Failed to update service' }));
          return;
        }
        if (usage.contractCount > 0) {
          setPendingPriceChange({
            serviceId: service.service_id,
            serviceName: service.service_name,
            newRateCents,
            currency: prices[0].currency_code,
            service,
            prices: effectivePrices,
          });
          return;
        }
      } catch (usageError) {
        console.error('Error checking service usage for rollout:', usageError);
      }
    }

    await saveService(service, effectivePrices);
  };

  const saveService = async (
    service: IService & { inventory_count?: number; seat_limit?: number },
    prices: Array<{ currency_code: string; rate: number }>,
    effectiveDate?: string,
  ) => {
    // Store the current page before updating service and fetching new data
    const pageBeforeUpdate = currentPage;

    try {
      // First close the dialog to avoid UI jumps
      setIsEditDialogOpen(false);
      setEditingService(null);
      setEditingPrices([]);
      setPendingPriceChange(null);

      if (effectiveDate) {
        // Effective-dated catalog write: history is preserved, inherited lines
        // follow the new price on its date.
        const { service_id: _serviceId, tenant: _tenant, ...patch } = service as IService & {
          tenant?: string;
        };
        const result = await applyServicePriceChange({
          serviceId: service.service_id,
          servicePatch: patch,
          prices,
          effectiveDate,
        });
        if (isActionPermissionError(result) || isActionMessageError(result)) throw new Error(getErrorMessage(result));
      } else {
        // Update the service fields and its price rows atomically, deriving
        // default_rate from the primary row at save time.
        const result = await updateServicePricing(service.service_id, service, prices);
        if (isActionPermissionError(result) || isActionMessageError(result)) throw new Error(getErrorMessage(result));
      }
      notifyRates(service.service_id);

      // Fetch updated services with flag to preserve page
      await fetchServices(true);

      // Force the page to stay at the previous value
      setTimeout(() => {
        setCurrentPage(pageBeforeUpdate);
      }, 50);

      setError(null);
    } catch (error) {
      console.error('Error updating service:', error);
      setError(t('serviceCatalog.errors.update', { defaultValue: 'Failed to update service' }));
      throw error;
    }
  };

  const resetDeleteState = () => {
    setIsDeleteDialogOpen(false);
    setServiceToDelete(null);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
  };

  const runDeleteValidation = useCallback(async (serviceId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('service', serviceId);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Failed to validate service deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('serviceCatalog.errors.validateDelete', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, []);

  const handleDeleteService = async (serviceId: string) => {
    // Store the current page before opening the dialog
    const currentPageBeforeDialog = currentPage;
    
    setServiceToDelete(serviceId);
    setIsDeleteDialogOpen(true);
    void runDeleteValidation(serviceId);
    
    // Ensure the current page is preserved
    setCurrentPage(currentPageBeforeDialog);
  };

  const confirmDeleteService = async () => {
    if (!serviceToDelete) return;
    
    // Store current page
    const pageBeforeDelete = currentPage;
    console.log(`Deleting service from page: ${pageBeforeDelete}`);

    try {
      setIsDeleteProcessing(true);

      const result = await deleteService(serviceToDelete);

      if (isActionPermissionError(result)) {
        // Permission error — surface it to the user if desired
        return;
      }

      if (!result.success) {
        setDeleteValidation(result);
        return;
      }
      
      notifyRates(serviceToDelete);
      // Fetch services with page preservation
      await fetchServices(true);
      
      // Force the page to stay at the previous value
      console.log(`Forcing page back to: ${pageBeforeDelete}`);
      setTimeout(() => {
        setCurrentPage(pageBeforeDelete);
      }, 50);
      
      setError(null);
      resetDeleteState();
    } catch (error) {
      console.error('Error deleting service:', error);
      setError(t('serviceCatalog.errors.delete', { defaultValue: 'Failed to delete service' }));
      resetDeleteState();
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleDeleteAlternativeAction = async (action: string) => {
    if (action !== 'deactivate' || !serviceToDelete) {
      return;
    }

    setIsDeleteProcessing(true);
    try {
      await updateService(serviceToDelete, { is_active: false });
      await fetchServices(true);
      setError(null);
      resetDeleteState();
    } catch (error) {
      console.error('Error deactivating service:', error);
      setError(t('serviceCatalog.errors.deactivate', { defaultValue: 'Failed to deactivate service' }));
    } finally {
      setIsDeleteProcessing(false);
    }
  };
 
  // Handler for DataTable page changes
  // The useCallback ensures stable reference but we need to prevent circular updates
  const handlePageChange = useCallback((newPage: number) => {
    console.log(`Page changed to: ${newPage}`);

    // Only update if the page is actually changing to prevent circular updates
    if (newPage !== currentPage) {
      // Mark that this page change was from user interaction
      setUserChangedPage(true);
      setCurrentPage(newPage);
      clearSelection();
    }
  }, [currentPage, clearSelection]); // Include currentPage in dependencies

  // Handle page size change - reset to page 1
  const handlePageSizeChange = useCallback((newPageSize: number) => {
    // Mark that this change was from user interaction so we refetch
    setUserChangedPage(true);
    setPageSize(newPageSize);
    setCurrentPage(1);
    clearSelection();
  }, [clearSelection]);

  const handleSortChange = useCallback((field: string, direction: 'asc' | 'desc') => {
    if (!SORTABLE_COLUMN_IDS.includes(field as ServiceSortField)) return;
    setSortBy(field as ServiceSortField);
    setSortDirection(direction);
  }, []);

  const handleSelectAllVisible = (checked: boolean) => {
    setSelectedServiceIds(checked ? new Set(visibleServiceIds) : new Set());
    rangeSelect.resetAnchor();
  };

  const runBulkActiveUpdate = async (isActive: boolean) => {
    const ids = Array.from(selectedServiceIds);
    if (ids.length === 0) return;

    setIsBulkProcessing(true);
    let updated = 0;
    let failed = 0;
    try {
      for (let index = 0; index < ids.length; index += BULK_CHUNK_SIZE) {
        const chunk = ids.slice(index, index + BULK_CHUNK_SIZE);
        // Each id is its own request, so one refusal must not hide the rest of
        // the chunk's outcomes.
        const results = await Promise.all(
          chunk.map(async (serviceId) => {
            try {
              const result = await updateService(serviceId, { is_active: isActive });
              return !(isActionMessageError(result) || isActionPermissionError(result));
            } catch (updateError) {
              console.error(`Error updating service ${serviceId}:`, updateError);
              return false;
            }
          })
        );
        for (const ok of results) {
          if (ok) updated += 1;
          else failed += 1;
        }
      }

      const feedback = isActive
        ? {
            success: t('serviceCatalog.bulk.feedback.activateSuccess', {
              defaultValue: '{{count}} service(s) activated',
              count: updated,
            }),
            partial: t('serviceCatalog.bulk.feedback.activatePartial', {
              defaultValue: 'Activated {{count}} service(s); {{failed}} could not be activated',
              count: updated,
              failed,
            }),
            error: t('serviceCatalog.bulk.feedback.activateError', {
              defaultValue: 'Failed to activate {{count}} service(s)',
              count: failed,
            }),
          }
        : {
            success: t('serviceCatalog.bulk.feedback.deactivateSuccess', {
              defaultValue: '{{count}} service(s) deactivated',
              count: updated,
            }),
            partial: t('serviceCatalog.bulk.feedback.deactivatePartial', {
              defaultValue: 'Deactivated {{count}} service(s); {{failed}} could not be deactivated',
              count: updated,
              failed,
            }),
            error: t('serviceCatalog.bulk.feedback.deactivateError', {
              defaultValue: 'Failed to deactivate {{count}} service(s)',
              count: failed,
            }),
          };

      if (failed === 0) {
        toast.success(feedback.success);
      } else if (updated > 0) {
        toast.error(feedback.partial);
      } else {
        toast.error(feedback.error);
      }
    } finally {
      clearSelection();
      setIsBulkProcessing(false);
      await fetchServices(true);
    }
  };

  const runBulkDelete = async () => {
    const ids = Array.from(selectedServiceIds);
    if (ids.length === 0) return;

    setIsBulkProcessing(true);
    let deleted = 0;
    let failed = 0;
    // Dependency validation refuses individual services; naming them is the
    // only way the operator learns which of the batch survived and why.
    const blockedNames: string[] = [];
    try {
      for (const serviceId of ids) {
        const serviceName =
          services.find((service) => service.service_id === serviceId)?.service_name ?? serviceId;
        try {
          const result = await deleteService(serviceId);
          if (isActionPermissionError(result)) {
            failed += 1;
          } else if (result.success) {
            deleted += 1;
          } else {
            blockedNames.push(serviceName);
          }
        } catch (deleteError) {
          console.error(`Error deleting service ${serviceId}:`, deleteError);
          failed += 1;
        }
      }

      if (deleted > 0) notifyRates();
      const names = blockedNames.join(', ');
      const unresolved = blockedNames.length + failed;
      if (unresolved === 0) {
        toast.success(t('serviceCatalog.bulk.feedback.deleteSuccess', {
          defaultValue: '{{count}} service(s) deleted',
          count: deleted,
        }));
      } else if (deleted > 0) {
        toast.error(names
          ? t('serviceCatalog.bulk.feedback.deletePartialBlocked', {
              defaultValue: 'Deleted {{count}} service(s); {{failed}} could not be deleted: {{names}}',
              count: deleted,
              failed: unresolved,
              names,
            })
          : t('serviceCatalog.bulk.feedback.deletePartial', {
              defaultValue: 'Deleted {{count}} service(s); {{failed}} could not be deleted',
              count: deleted,
              failed: unresolved,
            }));
      } else {
        toast.error(names
          ? t('serviceCatalog.bulk.feedback.deleteBlocked', {
              defaultValue: 'Could not delete {{count}} service(s) — still in use: {{names}}',
              count: unresolved,
              names,
            })
          : t('serviceCatalog.bulk.feedback.deleteError', {
              defaultValue: 'Failed to delete {{count}} service(s)',
              count: unresolved,
            }));
      }
    } finally {
      clearSelection();
      setIsBulkProcessing(false);
      setIsBulkDeleteOpen(false);
      await fetchServices(true);
    }
  };

  const getColumns = (): ColumnDefinition<IService>[] => {
    // The selection cell must swallow its own clicks: the row click opens the
    // edit dialog, which is not what ticking a checkbox asks for.
    const selectionColumn: ColumnDefinition<IService> = {
      title: (
        <div className="flex items-center" onClick={(event) => event.stopPropagation()}>
          <Checkbox
            id="service-catalog-select-all"
            checked={allVisibleSelected}
            indeterminate={selectedVisibleCount > 0 && !allVisibleSelected}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              event.stopPropagation();
              handleSelectAllVisible(event.target.checked);
            }}
            aria-label={t('serviceCatalog.bulk.selectAll', { defaultValue: 'Select all services' })}
            className="m-0"
            skipRegistration
          />
        </div>
      ),
      dataIndex: 'selection',
      width: '4%',
      sortable: false,
      render: (_value, record) => {
        const serviceId = record.service_id;
        if (!serviceId) return null;
        const isChecked = rangeSelect.isSelected(serviceId);
        return (
          <div className="flex items-center" onClick={(event) => event.stopPropagation()}>
            <Checkbox
              id={`service-catalog-select-${serviceId}`}
              checked={isChecked}
              onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                event.stopPropagation();
                rangeSelect.handleSelect(serviceId, {
                  shiftKey: event.shiftKey,
                  selected: !isChecked,
                });
              }}
              onChange={() => { /* controlled via onClick for shift-range support */ }}
              className="m-0"
              skipRegistration
            />
          </div>
        );
      },
    };

    const baseColumns: ColumnDefinition<IService>[] = [
      {
        title: t('serviceCatalog.table.serviceName', { defaultValue: 'Service name' }),
        dataIndex: 'service_name',
      },
      {
        title: t('serviceCatalog.table.serviceType', { defaultValue: 'Service type' }),
        dataIndex: 'service_type_name', // Use the service_type_name field that comes from the join
        // Rendered from the client-side service-type lookup; see SORTABLE_COLUMN_IDS.
        sortable: false,
        render: (value, record) => {
          const type = allServiceTypes.find(t => t.id === record.custom_service_type_id);
          return type?.name || value || t('common.notAvailable', { defaultValue: 'N/A' });
        },
      },
      {
        title: t('common.columns.billingMethod', { defaultValue: 'Billing method' }),
        dataIndex: 'billing_method',
        render: (value) => {
          if (value === 'fixed') {
            return t('common.billingMethod.fixedFee', { defaultValue: 'Fixed fee' });
          }
          if (value === 'hourly') {
            return t('common.billingMethod.hourly', { defaultValue: 'Hourly' });
          }
          if (value === 'usage') {
            return t('common.billingMethod.usage', { defaultValue: 'Usage' });
          }
          return value;
        },
      },
      {
        title: t('serviceCatalog.table.pricing', { defaultValue: 'Pricing' }),
        dataIndex: 'prices',
        // Multi-currency: the displayed primary rate is not one orderable column.
        sortable: false,
        render: (prices: IServicePrice[] | undefined, record) => {
          const scheduled = record.scheduled_prices ?? [];
          let primaryDisplay: React.ReactNode;
          if (!prices || prices.length === 0) {
            // Fall back to default_rate if no prices exist
            primaryDisplay = money(Number(record.default_rate));
          } else {
            // Show primary price (first one, typically USD)
            const primaryPrice = prices[0];
            const primaryRate = `${getCurrencySymbol(primaryPrice.currency_code)}${minorUnitsToRateText(primaryPrice.rate, primaryPrice.currency_code)}`;
            // Show indicator if there are additional currencies
            primaryDisplay = prices.length > 1
              ? (
                <span title={prices.map(p => `${p.currency_code}: ${getCurrencySymbol(p.currency_code)}${minorUnitsToRateText(p.rate, p.currency_code)}`).join('\n')}>
                  {primaryRate} <span className="text-xs text-muted-foreground">+{prices.length - 1}</span>
                </span>
              )
              : primaryRate;
          }

          if (scheduled.length === 0) {
            return primaryDisplay;
          }

          // Item 1/3: surface a scheduled future price so an ordinary save is
          // not mistaken for cancelling (or applying) it. The list shows the
          // current price; the badge names the next change's date.
          return (
            <span className="inline-flex items-center gap-2">
              {primaryDisplay}
              <Badge variant="info">
                {t('serviceCatalog.scheduledPriceBadge', {
                  date: scheduled[0].effective_date
                    ? formatDate(scheduled[0].effective_date)
                    : '',
                  defaultValue: 'Next change {{date}}',
                })}
              </Badge>
            </span>
          );
        },
      },
      {
        title: t('serviceCatalog.table.unit', { defaultValue: 'Unit' }),
        dataIndex: 'unit_of_measure',
        sortable: false,
        render: (value, record) =>
          record.billing_method === 'usage'
            ? value || t('common.notAvailable', { defaultValue: 'N/A' })
            : t('common.notAvailable', { defaultValue: 'N/A' }),
      },
      // Updated Tax Column
      {
        title: t('serviceCatalog.table.taxRate', { defaultValue: 'Tax rate' }),
        dataIndex: 'tax_rate_id', // Use the new field from the DB
        sortable: false,
        render: (tax_rate_id) => {
          if (!tax_rate_id) return t('serviceCatalog.table.nonTaxable', { defaultValue: 'Non-taxable' });
          const rate = taxRates.find(r => r.tax_rate_id === tax_rate_id);
          // Construct label using description/region_code from ITaxRate
          const descriptionPart =
            rate?.description || rate?.region_code || t('common.notAvailable', { defaultValue: 'N/A' });
          const percentageValue = typeof rate?.tax_percentage === 'string'
              ? parseFloat(rate.tax_percentage)
              : Number(rate?.tax_percentage);
          const percentagePart = !isNaN(percentageValue) ? percentageValue.toFixed(2) : '0.00';
          return rate ? `${descriptionPart} - ${percentagePart}%` : tax_rate_id; // Fallback to ID
        },
      },
      // Entry point B (plan §3.2): reopen the rollout/usage flow later. The id
      // is entity-free (rule 4); the service id rides in data-service-id. The
      // dataIndex must be unique — DataTable derives column identity from it,
      // so reusing 'service_id' would collide with the Actions column and knock
      // the row menu (Edit/Delete) out of the table.
      {
        title: t('serviceCatalog.table.contractUsage', { defaultValue: 'Contracts' }),
        dataIndex: 'contract_usage',
        sortable: false,
        render: (_value, record, index) => {
          const serviceId = record.service_id;
          const count = serviceId ? usageByService[serviceId]?.contractCount : undefined;
          if (!serviceId || count === undefined) {
            return (
              <span className="text-muted-foreground">
                {t('common.notAvailable', { defaultValue: 'N/A' })}
              </span>
            );
          }
          if (count === 0) {
            return (
              <span className="text-muted-foreground">
                {t('serviceCatalog.table.contractUsageNone', { defaultValue: 'Not used' })}
              </span>
            );
          }
          return (
            <Button
              id={`service-contract-usage-${index}`}
              data-service-id={serviceId}
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={(event) => {
                event.stopPropagation();
                setReviewingService(record);
              }}
            >
              {count === 1
                ? t('serviceCatalog.table.contractUsageOne', {
                    contracts: count,
                    defaultValue: 'Used on {{contracts}} contract',
                  })
                : t('serviceCatalog.table.contractUsageMany', {
                    contracts: count,
                    defaultValue: 'Used on {{contracts}} contracts',
                  })}
            </Button>
          );
        },
      },
    ];

    // Always add actions column at the end
    baseColumns.push({
      title: t('common.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'service_id',
      width: '5%',
      sortable: false,
      render: (_, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              className="h-8 w-8 p-0"
              id={`service-actions-menu-${record.service_id}`}
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{t('common.a11y.openMenu', { defaultValue: 'Open menu' })}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`edit-service-${record.service_id}`}
              onClick={() => {
                setEditingService(record);
                originalPriceCentsRef.current = Math.round(
                  Number(record.prices?.[0]?.rate ?? record.default_rate ?? 0),
                );
                // Initialize editingPrices from service prices or create default entry with tenant currency
                const prices = record.prices && record.prices.length > 0
                  ? record.prices.map(p => ({ currency_code: p.currency_code, rate: p.rate }))
                  : [{ currency_code: defaultCurrency, rate: record.default_rate ?? 0 }];
                setEditingPrices(prices);
                // Set rate input for the first/primary price
                const primaryRate = prices.length > 0 ? prices[0].rate : record.default_rate;
                setRateInput(minorUnitsToRateText(Number(primaryRate ?? 0), prices[0]?.currency_code ?? defaultCurrency));
                setIsEditDialogOpen(true);
              }}
            >
              {t('common.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`delete-service-${record.service_id}`}
              className="text-destructive focus:text-destructive"
              onClick={(e) => {
                e.stopPropagation();
                handleDeleteService(record.service_id!);
              }}
            >
              {t('common.actions.delete', { defaultValue: 'Delete' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    });

    return [selectionColumn, ...baseColumns];
  };

  const columns = getColumns();

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-lg font-semibold">
              {t('serviceCatalog.title', { defaultValue: 'Service catalog management' })}
            </h3>
            {/* First-class entry point into rate review (plan §3.3). Legacy
                `unreviewed` lines need a route to reclassification that does
                not depend on making a price change first. */}
            <Button
              id="open-rate-review"
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsRateReviewOpen(true)}
            >
              {t('priceChangeRollout.reviewRates', { defaultValue: 'Review rates' })}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {error && <div className="text-red-500 mb-4">{error}</div>}
          {errorTaxRates && <div className="text-red-500 mb-4">{errorTaxRates}</div>} {/* Show tax rate error */}
          <div className="space-y-4">
            <div className="flex justify-between items-center">
              <div className="flex flex-wrap gap-2">
                <SearchInput
                  id="service-catalog-search"
                  value={searchInputValue}
                  onInput={(event) => setSearchInputValue(event.currentTarget.value)}
                  onChange={(event) => setSearchTerm(event.target.value)}
                  debounceMs={300}
                  onClear={() => {
                    setSearchInputValue('');
                    setSearchTerm('');
                  }}
                  placeholder={t('serviceCatalog.filters.searchPlaceholder', {
                    defaultValue: 'Search services by name, SKU, or description...',
                  })}
                  className="w-[280px]"
                  loading={isLoading && hasLoadedOnce}
                />
                {/* Service Type filter */}
                <CustomSelect
                  id="service-catalog-service-type-filter"
                  options={[
                    { value: 'all', label: t('serviceCatalog.filters.allServiceTypes', { defaultValue: 'All service types' }) },
                    ...allServiceTypes.map(type => ({
                      value: type.id,
                      label: type.name
                    }))
                  ]}
                  value={selectedServiceType}
                  onValueChange={setSelectedServiceType}
                  placeholder={t('serviceCatalog.filters.serviceTypePlaceholder', {
                    defaultValue: 'Filter by service type...'
                  })}
                  className="w-[200px]"
                />
                <CustomSelect
                  id="service-catalog-billing-method-filter"
                  options={[{
                    value: 'all',
                    label: t('serviceCatalog.filters.allBillingMethods', { defaultValue: 'All billing methods' })
                  }, ...billingMethodOptions]}
                  value={selectedBillingMethod}
                  onValueChange={setSelectedBillingMethod}
                  placeholder={t('serviceCatalog.filters.billingMethodPlaceholder', {
                    defaultValue: 'Filter by billing method...'
                  })}
                  className="w-[200px]"
                />
              </div>
              <QuickAddService
                onServiceAdded={fetchServices}
                allServiceTypes={allServiceTypes}
                onServiceTypesChange={fetchAllServiceTypes}
              /> {/* Pass prop */}
            </div>
            {isLoading && services.length === 0 && !hasLoadedOnce ? (
              <LoadingIndicator
                layout="stacked"
                className="py-10 text-muted-foreground"
                spinnerProps={{ size: 'md' }}
                text={t('serviceCatalog.loading', { defaultValue: 'Loading services' })}
              />
            ) : totalCount === 0 && (searchTerm.trim() || selectedServiceType !== 'all' || selectedBillingMethod !== 'all') ? (
              <div className="flex flex-col items-center gap-3 py-10 text-center">
                <p>{t('serviceCatalog.emptySearch', { defaultValue: 'No services match your search.' })}</p>
                <Button
                  id="service-catalog-clear-filters-button"
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setSearchInputValue('');
                    setSearchTerm('');
                    setSelectedServiceType('all');
                    setSelectedBillingMethod('all');
                  }}
                >
                  {t('serviceCatalog.clearFilters', { defaultValue: 'Clear filters' })}
                </Button>
              </div>
            ) : (
              <DataTable
                id="service-catalog-manager-table"
                data={memoizedFilteredServices}
                columns={columns}
                pagination={true} // Keep this to enable pagination UI
                currentPage={currentPage}
                pageSize={pageSize}
                totalItems={totalCount} // Pass total count for server-side pagination
                onPageChange={handlePageChange}
                onItemsPerPageChange={handlePageSizeChange}
                manualSorting={true}
                sortBy={sortBy}
                sortDirection={sortDirection}
                onSortChange={handleSortChange}
                rowClassName={(record: IService) =>
                  record.service_id && selectedServiceIds.has(record.service_id)
                    ? 'bg-table-selected'
                    : ''
                }
                onRowClick={(record: IService) => { // Use updated IService
                  // Store the current page before opening the dialog
                  const currentPageBeforeDialog = currentPage;

                  // Add optional UI fields if needed when setting state
                  setEditingService({
                    ...record,
                    // sku: record.sku || '', // Example if sku was fetched
                  });
                  originalPriceCentsRef.current = Math.round(
                    Number(record.prices?.[0]?.rate ?? record.default_rate ?? 0),
                  );
                  // Initialize editingPrices from service prices or create default entry with tenant currency
                  const prices = record.prices && record.prices.length > 0
                    ? record.prices.map(p => ({ currency_code: p.currency_code, rate: p.rate }))
                    : [{ currency_code: defaultCurrency, rate: record.default_rate ?? 0 }];
                  setEditingPrices(prices);
                  // Set rate input for the first/primary price
                  const primaryRate = prices.length > 0 ? prices[0].rate : record.default_rate;
                  setRateInput(minorUnitsToRateText(Number(primaryRate ?? 0), prices[0]?.currency_code ?? defaultCurrency));
                  setIsEditDialogOpen(true);

                  // Ensure the current page is preserved
                  setCurrentPage(currentPageBeforeDialog);
                }}
                key={`service-catalog-table-${currentPage}`} // Include currentPage in the key to force proper re-rendering
              />
            )}
          </div>
        </CardContent>
      </Card>
      <BulkActionBar
        idPrefix="service-catalog-bulk-action-bar"
        count={selectedServiceIds.size}
        selectedLabel={t('serviceCatalog.bulk.selectedCount', {
          defaultValue: '{{count}} selected',
          count: selectedServiceIds.size,
        })}
        actions={[
          {
            id: 'deactivate',
            label: t('serviceCatalog.bulk.actions.deactivate', { defaultValue: 'Deactivate' }),
            icon: <Ban className="h-4 w-4" />,
            disabled: isBulkProcessing,
            onClick: () => { void runBulkActiveUpdate(false); },
          },
          {
            id: 'activate',
            label: t('serviceCatalog.bulk.actions.activate', { defaultValue: 'Activate' }),
            icon: <CheckCircle className="h-4 w-4" />,
            disabled: isBulkProcessing,
            onClick: () => { void runBulkActiveUpdate(true); },
          },
          {
            id: 'delete',
            label: t('serviceCatalog.bulk.actions.delete', { defaultValue: 'Delete' }),
            icon: <Trash2 className="h-4 w-4" />,
            destructive: true,
            disabled: isBulkProcessing,
            onClick: () => setIsBulkDeleteOpen(true),
          },
        ]}
        onClear={clearSelection}
        clearLabel={t('serviceCatalog.bulk.clear', { defaultValue: 'Clear' })}
      />
      <ConfirmationDialog
        id="service-catalog-remove-prices-dialog"
        isOpen={pendingRemoval !== null}
        onClose={() => setPendingRemoval(null)}
        onConfirm={async () => {
          removalConfirmedRef.current = true;
          setPendingRemoval(null);
          await handleUpdateService();
        }}
        title={t('serviceCatalog.removePrices.title', { defaultValue: 'Retire current prices' })}
        message={t('serviceCatalog.removePrices.message', {
          defaultValue: 'This retires {{retired}} current price row(s), retains {{history}} earlier historical row(s), clears {{cleared}} ordinary future price row(s), and preserves {{bookRows}} future published price book row(s){{books}}.',
          retired: pendingRemoval?.retired ?? 0,
          cleared: pendingRemoval?.cleared ?? 0,
          history: pendingRemoval?.preservedHistoricalCount ?? 0,
          bookRows: pendingRemoval?.preservedPublishedBookCount ?? 0,
          books: pendingRemoval?.priceBookNames.length ? ` (${pendingRemoval.priceBookNames.join(', ')})` : '',
        })}
        confirmLabel={t('serviceCatalog.removePrices.confirm', { defaultValue: 'Remove prices' })}
        cancelLabel={t('serviceCatalog.actions.cancel', { defaultValue: 'Cancel' })}
      />
      <ConfirmationDialog
        id="service-catalog-bulk-delete-dialog"
        isOpen={isBulkDeleteOpen}
        onClose={() => setIsBulkDeleteOpen(false)}
        onConfirm={runBulkDelete}
        title={t('serviceCatalog.bulk.deleteDialog.title', { defaultValue: 'Delete services' })}
        message={t('serviceCatalog.bulk.deleteDialog.message', {
          defaultValue:
            'Permanently delete {{count}} selected service(s)? Services still referenced by contracts or invoices are skipped. This cannot be undone.',
          count: selectedServiceIds.size,
        })}
        confirmLabel={t('serviceCatalog.bulk.actions.delete', { defaultValue: 'Delete' })}
        cancelLabel={t('serviceCatalog.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={isBulkProcessing}
      />
        <Dialog
        isOpen={isEditDialogOpen}
        onClose={() => setIsEditDialogOpen(false)}
        title={t('serviceCatalog.dialog.editTitle', { defaultValue: 'Edit service' })}
        footer={(
          <FormActions
            id="edit-service"
            cancelId="cancel-button"
            saveId="save-button"
            mode="edit"
            onCancel={() => {
              setIsEditDialogOpen(false);
              setEditingService(null);
              setRateInput('');
              setEditingPrices([]);
            }}
            onSave={() => {
              // Just call handleUpdateService - it will close the dialog
              handleUpdateService();
              // Don't call setIsEditDialogOpen(false) here as it's already done in handleUpdateService
              // and might cause race conditions with the pagination state
            }}
          />
        )}
      >
        <DialogContent>
          <div className="space-y-4">
            <div>
              <label htmlFor="service-name" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('serviceCatalog.fields.serviceName.label', { defaultValue: 'Service name' })}
              </label>
              <Input
                id="service-name"
                placeholder={t('serviceCatalog.fields.serviceName.placeholder', { defaultValue: 'Service name' })}
                value={editingService?.service_name || ''}
                onChange={(e) => setEditingService({ ...editingService!, service_name: e.target.value })}
              />
            </div>
            {/* Updated to use EditableServiceTypeSelect */}
            <div>
              <EditableServiceTypeSelect
                label={t('serviceCatalog.fields.serviceType.label', { defaultValue: 'Service type' })}
                value={editingService?.custom_service_type_id || ''}
                onChange={(value) => {
                  setEditingService({
                    ...editingService!,
                    custom_service_type_id: value
                  });
                }}
                serviceTypes={allServiceTypes}
                onCreateType={async (name) => {
                  const result = await createServiceTypeInline(name);
                  if (isActionMessageError(result) || isActionPermissionError(result)) {
                    throw new Error(getErrorMessage(result));
                  }
                  fetchAllServiceTypes(); // Refresh the service types list
                }}
                onUpdateType={async (id, name) => {
                  const result = await updateServiceTypeInline(id, name);
                  if (isActionMessageError(result) || isActionPermissionError(result)) {
                    throw new Error(getErrorMessage(result));
                  }
                  fetchAllServiceTypes(); // Refresh the service types list
                }}
                onDeleteType={async (id) => {
                  const result = await deleteServiceTypeInline(id);
                  if (isActionMessageError(result) || isActionPermissionError(result)) {
                    throw new Error(getErrorMessage(result));
                  }
                  fetchAllServiceTypes(); // Refresh the service types list
                }}
                placeholder={t('serviceCatalog.fields.serviceType.placeholder', {
                  defaultValue: 'Select service type...'
                })}
              />
            </div>
            {/* Added Billing Method dropdown */}
            <div>
              <label htmlFor="billing-method" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('serviceCatalog.fields.billingMethod.label', { defaultValue: 'Billing method' })}
              </label>
              <CustomSelect
                id="billing-method"
                options={billingMethodOptions}
                value={editingService?.billing_method || 'fixed'}
                onValueChange={(value) => setEditingService({ ...editingService!, billing_method: value as 'fixed' | 'hourly' | 'usage' })}
                placeholder={t('serviceCatalog.fields.billingMethod.placeholder', {
                  defaultValue: 'Select billing method...'
                })}
              />
            </div>
            
            <div>
              <label htmlFor="description" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('serviceCatalog.fields.description.label', { defaultValue: 'Description' })}
              </label>
              <Input
                id="description"
                placeholder={t('serviceCatalog.fields.description.placeholder', { defaultValue: 'Description' })}
                value={editingService?.description || ''}
                onChange={(e) => setEditingService({ ...editingService!, description: e.target.value })}
              />
            </div>
            {/* Multi-Currency Pricing Section */}
            <div className="col-span-2 border rounded-lg p-4 bg-muted">
              <div className="flex justify-between items-center mb-3">
                <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                  {t('serviceCatalog.fields.pricing.label', { defaultValue: 'Pricing *' })}
                  <span className="text-xs font-normal text-muted-foreground ml-2">
                    (
                    {editingService?.billing_method === 'fixed'
                      ? t('serviceCatalog.fields.pricing.rateType.monthly', { defaultValue: 'Monthly' })
                      : editingService?.billing_method === 'hourly'
                        ? t('serviceCatalog.fields.pricing.rateType.perHour', { defaultValue: 'Per hour' })
                        : t('serviceCatalog.fields.pricing.rateType.usage', { defaultValue: 'Usage' })}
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
                    const usedCurrencies = editingPrices.map(p => p.currency_code);
                    const availableCurrency = CURRENCY_OPTIONS.find(c => !usedCurrencies.includes(c.value));
                    if (availableCurrency) {
                      setEditingPrices([...editingPrices, { currency_code: availableCurrency.value, rate: 0 }]);
                    }
                  }}
                  disabled={editingPrices.length >= CURRENCY_OPTIONS.length}
                >
                  {t('serviceCatalog.actions.addCurrency', { defaultValue: '+ Add currency' })}
                </Button>
              </div>

              {editingService?.scheduled_prices && editingService.scheduled_prices.length > 0 && (
                <Alert variant="info" id="scheduled-price-notice" className="mb-3">
                  <AlertDescription>
                    {t('serviceCatalog.scheduledPriceNotice', {
                      date: editingService.scheduled_prices[0].effective_date
                        ? formatDate(editingService.scheduled_prices[0].effective_date)
                        : '',
                      defaultValue:
                        'A price change is scheduled for {{date}}. Saving here updates the current price and does not cancel the scheduled change.',
                    })}
                  </AlertDescription>
                </Alert>
              )}

              <div className="space-y-3">
                {editingPrices.map((price, index) => (
                  <div key={index} className="flex items-center gap-3">
                    <div className="w-32">
                      <CurrencyPicker
                        id={`edit-price-currency-${index}`}
                        options={CURRENCY_OPTIONS.filter(c =>
                          c.value === price.currency_code ||
                          !editingPrices.some(p => p.currency_code === c.value)
                        ).map(c => ({ value: c.value, label: c.label }))}
                        value={price.currency_code}
                        onValueChange={(value) => {
                          const newPrices = [...editingPrices];
                          // Keep the amount the operator typed: minor units are per currency,
                          // so 50 stays 50 across a USD -> JPY switch instead of becoming 5000.
                          // The primary row re-reads its live text, which may not have blurred.
                          newPrices[index] = {
                            ...newPrices[index],
                            currency_code: value,
                            rate: index === 0 && rateInput.trim() !== ''
                              ? rateTextToMinorUnits(rateInput, value)
                              : rescaleRateToCurrency(newPrices[index].rate, newPrices[index].currency_code, value),
                          };
                          setEditingPrices(newPrices);
                          if (index === 0 && editingService) {
                            setEditingService({ ...editingService, default_rate: newPrices[0].rate });
                          }
                        }}
                        placeholder={t('serviceCatalog.fields.pricing.placeholders.currency', {
                          defaultValue: 'Currency'
                        })}
                      />
                    </div>
                    <div className="relative flex-1">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                        {getCurrencySymbol(price.currency_code)}
                      </span>
                      <Input
                        id={`edit-price-rate-${index}`}
                        type="text"
                        inputMode="decimal"
                        value={index === 0 ? rateInput : minorUnitsToRateText(price.rate, price.currency_code)}
                        onChange={(e) => {
                          const value = e.target.value.replace(/[^0-9.]/g, '');
                          const decimalCount = (value.match(/\./g) || []).length;
                          if (decimalCount <= 1) {
                            if (index === 0) {
                              setRateInput(value);
                            } else {
                              // For non-primary prices, update directly
                              const newPrices = [...editingPrices];
                              newPrices[index] = {
                                ...newPrices[index],
                                rate: rateTextToMinorUnits(value, price.currency_code),
                              };
                              setEditingPrices(newPrices);
                            }
                          }
                        }}
                        onBlur={() => {
                          if (index === 0) {
                            // Primary price - update both editingPrices and default_rate
                            const minorUnits = rateTextToMinorUnits(rateInput, price.currency_code);
                            const newPrices = [...editingPrices];
                            newPrices[0] = { ...newPrices[0], rate: minorUnits };
                            setEditingPrices(newPrices);
                            if (editingService) {
                              setEditingService({ ...editingService, default_rate: minorUnits });
                            }
                            setRateInput(minorUnitsToRateText(minorUnits, price.currency_code));
                          }
                        }}
                        placeholder={t('serviceCatalog.fields.pricing.placeholders.rate', { defaultValue: '0.00' })}
                        className="pl-10"
                      />
                    </div>
                    {editingPrices.length > 1 && (
                      <Button
                        id={`remove-price-${index}`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive hover:bg-destructive/10 px-2"
                        onClick={() => {
                          const newPrices = editingPrices.filter((_, i) => i !== index);
                          setEditingPrices(newPrices);
                          // If removing the first price, update rateInput
                          if (index === 0 && newPrices.length > 0) {
                            setRateInput(minorUnitsToRateText(newPrices[0].rate, newPrices[0].currency_code));
                            if (editingService) {
                              setEditingService({ ...editingService, default_rate: newPrices[0].rate });
                            }
                          }
                        }}
                      >
                        {t('serviceCatalog.actions.remove', { defaultValue: 'Remove' })}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground mt-2">
                {t('serviceCatalog.fields.pricing.multiCurrencyHelp', {
                  defaultValue: 'Add prices in multiple currencies. The first currency is the primary rate.'
                })}
              </p>
            </div>

            {/* Catalog unit */}
            {editingService && (
              <>
                <div>
                  <label htmlFor="unit-of-measure" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('serviceCatalog.fields.unitOfMeasure.label', { defaultValue: `Unit of measure${editingService.billing_method === 'usage' ? ' *' : ''}` })}
                  </label>
                  <UnitOfMeasureInput
                    id="unit-of-measure"
                    value={{ code: editingService.unit_code || '', label: editingService.unit_of_measure || '' }}
                    onChange={(value: UnitSelection | string) => { if (typeof value !== 'string') setEditingService({ ...editingService, unit_of_measure: value.label, unit_code: value.code }); }}
                    loadCustomUnits={listTenantUnitsOfMeasure}
                    registerCustomUnit={registerTenantUnitOfMeasure}
                    required={editingService.billing_method === 'usage'}
                    serviceType={editingService.billing_method}
                    placeholder={t('serviceCatalog.fields.unitOfMeasure.placeholder', {
                      defaultValue: 'e.g., GB, API call, user'
                    })}
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    {t('serviceCatalog.fields.unitOfMeasure.help', {
                      defaultValue: 'The measurable unit for billing (e.g., GB, API call, user)'
                    })}
                  </p>
                </div>
              </>
            )}
            {/* Category dropdown removed - using Service Types for organization */}
            {/* Replaced Tax Region/Is Taxable with Tax Rate Selector */}
            <CustomSelect
                id="edit-service-tax-rate-select"
                label={t('serviceCatalog.fields.taxRate.label', { defaultValue: 'Tax rate (optional)' })}
                value={editingService?.tax_rate_id || ''} // Bind to tax_rate_id from IService
                placeholder={
                  isLoadingTaxRates
                    ? t('serviceCatalog.fields.taxRate.loading', { defaultValue: 'Loading rates...' })
                    : t('serviceCatalog.fields.taxRate.placeholder', {
                        defaultValue: 'Select tax rate (or leave blank for non-taxable)'
                      })
                }
                onValueChange={(value) => {
                  if (editingService) { // Ensure editingService is not null
                    setEditingService({ ...editingService, tax_rate_id: value || null }); // Set null if cleared
                  }
                }}
                // Populate with fetched tax rates, construct label using available fields
                options={taxRates.map(r => { // r is ITaxRate
                   const descriptionPart =
                     r.description || r.region_code || t('common.notAvailable', { defaultValue: 'N/A' });
                   const percentageValue = typeof r.tax_percentage === 'string' ? parseFloat(r.tax_percentage) : Number(r.tax_percentage);
                   const percentagePart = !isNaN(percentageValue) ? percentageValue.toFixed(2) : '0.00';
                   return {
                     value: r.tax_rate_id,
                     label: `${descriptionPart} - ${percentagePart}%`
                   };
                })}
                disabled={isLoadingTaxRates}
                allowClear={true} // Allow clearing the selection
            />

            {/* Removed conditional rendering based on old service_type */}
            {/* Conditional Fields based on Service Type Name */}
            {/* Get the service type for conditional rendering */}
            {selectedServiceTypeName === 'Hardware' && (
              <>
                <div>
                  <label htmlFor="sku" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('serviceCatalog.fields.sku.label', { defaultValue: 'SKU' })}
                  </label>
                  <Input
                    id="sku"
                    placeholder={t('serviceCatalog.fields.sku.placeholder', { defaultValue: 'SKU' })}
                    value={editingService?.sku || ''}
                    onChange={(e) => {
                      if (editingService) {
                        setEditingService({
                          ...editingService,
                          sku: e.target.value
                        });
                      }
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="inventory-count" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('serviceCatalog.fields.inventoryCount.label', { defaultValue: 'Inventory count' })}
                  </label>
                  <Input
                    id="inventory-count"
                    type="number"
                    placeholder={t('serviceCatalog.fields.inventoryCount.placeholder', {
                      defaultValue: 'Inventory count'
                    })}
                    value={editingService?.inventory_count ?? ''} // Use ?? for 0
                    onChange={(e) => {
                      if (editingService) {
                        setEditingService({
                          ...editingService,
                          inventory_count: parseInt(e.target.value) || 0
                        });
                      }
                    }}
                  />
                </div>
              </>
            )}
            {/* Get the service type for conditional rendering */}
            {selectedServiceTypeName === 'Software License' && (
              <>
                <div>
                  <label htmlFor="seat-limit" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('serviceCatalog.fields.seatLimit.label', { defaultValue: 'Seat limit' })}
                  </label>
                  <Input
                    id="seat-limit"
                    type="number"
                    placeholder={t('serviceCatalog.fields.seatLimit.placeholder', {
                      defaultValue: 'Seat limit'
                    })}
                    value={editingService?.seat_limit ?? ''} // Use ?? for 0
                    onChange={(e) => {
                      if (editingService) {
                        setEditingService({
                          ...editingService,
                          seat_limit: parseInt(e.target.value) || 0
                        });
                      }
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="license-term" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                    {t('serviceCatalog.fields.licenseTerm.label', { defaultValue: 'License term' })}
                  </label>
                  <CustomSelect
                    id="license-term"
                    options={licenseTermOptions}
                    value={editingService?.license_term || 'monthly'}
                    onValueChange={(value) => {
                      if (editingService) {
                        setEditingService({
                          ...editingService,
                          license_term: value
                        });
                      }
                    }}
                    placeholder={t('serviceCatalog.fields.licenseTerm.placeholder', {
                      defaultValue: 'Select license term...'
                    })}
                  />
                </div>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
      <DeleteEntityDialog
        id="delete-service-dialog"
        isOpen={isDeleteDialogOpen}
        onClose={resetDeleteState}
        onConfirmDelete={confirmDeleteService}
        onAlternativeAction={handleDeleteAlternativeAction}
        entityName={serviceToDeleteName}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />
      {pendingPriceChange && (
        <PriceChangeRolloutDialog
          isOpen={Boolean(pendingPriceChange)}
          onClose={() => setPendingPriceChange(null)}
          serviceId={pendingPriceChange.serviceId}
          serviceName={pendingPriceChange.serviceName}
          newRateCents={pendingPriceChange.newRateCents}
          currency={pendingPriceChange.currency}
          onSkip={() => saveService(pendingPriceChange.service, pendingPriceChange.prices)}
          onApply={(effectiveDate) =>
            saveService(pendingPriceChange.service, pendingPriceChange.prices, effectiveDate)
          }
          onReviewRates={() => {
            setPendingPriceChange(null);
            setIsRateReviewOpen(true);
          }}
        />
      )}
      {reviewingService && (
        <PriceChangeRolloutDialog
          isOpen
          mode="review"
          onClose={() => setReviewingService(null)}
          serviceId={reviewingService.service_id ?? ''}
          serviceName={reviewingService.service_name}
          newRateCents={Math.round(
            Number(reviewingService.prices?.[0]?.rate ?? reviewingService.default_rate ?? 0),
          )}
          currency={reviewingService.prices?.[0]?.currency_code ?? defaultCurrency}
          onReviewRates={() => {
            setReviewingService(null);
            setIsRateReviewOpen(true);
          }}
        />
      )}
      <RateReviewDialog
        isOpen={isRateReviewOpen}
        onClose={() => setIsRateReviewOpen(false)}
      />
    </>
  );
};

export default ServiceCatalogManager;
