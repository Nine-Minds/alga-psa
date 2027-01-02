'use client';

import type { MaterialStockUnitChoice } from '@alga-psa/inventory/lib';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSWRConfig } from 'swr';
import { matchEntityAssetsCacheKeys } from '@alga-psa/core/assetCacheKeys';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Trash2, Package, Loader2, Pencil } from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { ContentCard } from '@alga-psa/ui/components';
import AsyncSearchableSelect, { type SelectOption } from '@alga-psa/ui/components/AsyncSearchableSelect';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import type { ITicketMaterial, IServicePrice } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import {
  hasStockConflictCounts,
  isStockConflictResult,
  type StockConflictResult,
} from '@alga-psa/inventory/lib/stockConflict';
import { useTicketDataSource, useTicketScreenReadOnly } from './TicketDataSourceContext';
import type { ProductAvailability } from '@alga-psa/inventory/actions/availabilityActions';
import TicketChargeEditDialog from './TicketChargeEditDialog';
import TicketChargeTable from './TicketChargeTable';
import TicketCatalogCategoryFilter from './TicketCatalogCategoryFilter';

interface TicketMaterialsCardProps {
  id?: string;
  ticketId: string;
  clientId?: string | null;
  /** Server-started materials promise; when provided the mount fetch is skipped. */
  initialMaterials?: Promise<ITicketMaterial[] | ActionMessageError | ActionPermissionError>;
}

function isReturnedActionError(value: unknown): value is ActionMessageError | ActionPermissionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

// Free-stock badge for tracked products in the picker (F012): red at zero, amber at/below
// reorder point, plain otherwise. Shows free stock (on hand - reserved - held at the
// location a material add consumes from) so it agrees with the add-time refusal (B1).
// Untracked products and rows whose stock fields haven't loaded yet get no badge.
// LEVERAGE: pattern material-picker-stock-ui — onHandBadge, the add handler with reservedConflict/override retry, and the stockConflict dialog are duplicated in ProjectMaterialsDrawer; a shared material-add component in a layer below tickets/projects is missing.
function onHandBadge(fields: {
  track_stock?: boolean;
  free_total?: number | null;
  reorder_point?: number | null;
}, label: (count: number) => string): SelectOption['badge'] | undefined {
  if (!fields.track_stock || fields.free_total == null) return undefined;
  const free = fields.free_total;
  const variant =
    free <= 0 ? 'danger' : fields.reorder_point != null && free <= fields.reorder_point ? 'warning' : 'secondary';
  return { text: label(free), variant };
}

export default function TicketMaterialsCard({
  id = 'ticket-materials-card',
  ticketId,
  clientId,
  initialMaterials,
}: TicketMaterialsCardProps) {
  const { t } = useTranslation('features/tickets');
  const { mutate } = useSWRConfig();
  const refreshAssets = () => mutate(matchEntityAssetsCacheKeys('ticket', ticketId))
    .catch((cause) => handleError(cause));
  // A read-only ticket screen lists materials but offers no add or delete.
  const readOnly = useTicketScreenReadOnly();
  const {
    listTicketMaterials,
    addTicketMaterial,
    deleteTicketMaterial,
    updateTicketMaterial,
    searchServiceCatalogForPicker,
    getTicketCatalogCategories,
    getServicePrices,
    listAvailableStockUnitsForMaterial,
    getProductAvailability,
  } = useTicketDataSource().materials;
  const { money, currencyCode } = useCurrencyFormat();
  const [materials, setMaterials] = useState<ITicketMaterial[]>([]);
  const [isLoading, setIsLoading] = useState(!initialMaterials);
  const [isAdding, setIsAdding] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [editingMaterial, setEditingMaterial] = useState<ITicketMaterial | null>(null);

  useEffect(() => { setEditingMaterial(null); }, [ticketId]);

  // Add form state
  const [selectedProductId, setSelectedProductId] = useState<string>('');
  const [selectedProductLabel, setSelectedProductLabel] = useState<string>('');
  const [categoryId, setCategoryId] = useState('');
  useEffect(() => { setCategoryId(''); }, [ticketId]);
  const [productPrices, setProductPrices] = useState<IServicePrice[]>([]);
  const [selectedCurrency, setSelectedCurrency] = useState<string>('');
  const [selectedCatalogCost, setSelectedCatalogCost] = useState<{ cost: number; currency: string } | null>(null);
  const catalogCostByProductId = useRef(new Map<string, { cost: number; currency: string } | null>());
  const [quantity, setQuantity] = useState<number>(1);
  const [description, setDescription] = useState<string>('');
  const [isLoadingPrices, setIsLoadingPrices] = useState(false);
  // Serialized stock unit picker (only shown when the product has in-stock units)
  const [availableUnits, setAvailableUnits] = useState<MaterialStockUnitChoice[]>([]);
  const [selectedUnitId, setSelectedUnitId] = useState<string>('');
  // Per-location on-hand for the selected tracked product (F013), advisory only.
  const [availability, setAvailability] = useState<ProductAvailability | null>(null);
  const serializedProduct = Boolean(availability?.is_serialized || availableUnits.length || selectedUnitId);
  // Inline add error (F018) — e.g. insufficient stock — shown in the form so the user's inputs survive.
  const [addError, setAddError] = useState<string | null>(null);
  // Soft-reservation refusal awaiting the user's override confirmation (B1).
  const [reservedConflict, setReservedConflict] = useState<StockConflictResult['stockConflict'] | null>(null);

  // Load materials
  const loadMaterials = useCallback(async () => {
    if (!ticketId) return;

    setIsLoading(true);
    try {
      const data = await listTicketMaterials(ticketId);
      if (isReturnedActionError(data)) {
        handleError(data, t('errors.loadMaterials', 'Failed to load materials'));
        setMaterials([]);
        return;
      }
      setMaterials(data);
    } catch (error) {
      handleError(error, t('errors.loadMaterials', 'Failed to load materials'));
    } finally {
      setIsLoading(false);
    }
  }, [ticketId, t]);

  // Server-started materials ride the RSC payload; the mount fetch is skipped.
  const skipMaterialsFetch = useRef(Boolean(initialMaterials));
  useEffect(() => {
    if (!initialMaterials) return;
    let cancelled = false;
    initialMaterials.then((data) => {
      if (cancelled) return;
      if (isReturnedActionError(data)) {
        handleError(data, t('errors.loadMaterials', 'Failed to load materials'));
        setMaterials([]);
        return;
      }
      setMaterials(data);
    });
    return () => {
      cancelled = true;
    };
  }, [initialMaterials]);

  useEffect(() => {
    if (skipMaterialsFetch.current) {
      skipMaterialsFetch.current = false;
      return;
    }
    loadMaterials();
  }, [loadMaterials]);

  // Server-side search for products via AsyncSearchableSelect
  const loadProductOptions = useCallback(
    async ({ search, page, limit }: { search: string; page: number; limit: number }) => {
      const result = await searchServiceCatalogForPicker({
        search,
        page,
        limit,
        item_kinds: ['product'],
        is_active: true,
        ...(categoryId ? { category_id: categoryId } : {}),
      });

      const options: SelectOption[] = result.items.map((item) => {
        catalogCostByProductId.current.set(item.service_id, item.cost == null || !item.cost_currency
          ? null
          : { cost: item.cost, currency: item.cost_currency });
        return {
          value: item.service_id,
          label: item.sku ? `${item.service_name} (${item.sku})` : item.service_name,
          secondaryLabel: item.product_category || undefined,
          badge: onHandBadge(item, (available) => t('materials.availableBadge', 'Available: {{available}}', { available })),
        };
      });

      return { options, total: result.totalCount };
    },
    [t, categoryId, searchServiceCatalogForPicker]
  );

  const loadProductCategories = useMemo(() => getTicketCatalogCategories
    && (() => getTicketCatalogCategories({ item_kinds: ['product'] })),
  [getTicketCatalogCategories]);

  // Load product prices when product is selected
  useEffect(() => {
    if (!selectedProductId) {
      setProductPrices([]);
      setSelectedCurrency('');
      return;
    }

    const loadPrices = async () => {
      setIsLoadingPrices(true);
      try {
        const prices = await getServicePrices(selectedProductId);
        setProductPrices(prices);
        // Auto-select first currency if available
        if (prices.length > 0) {
          setSelectedCurrency(prices[0].currency_code);
        } else {
          setSelectedCurrency('');
        }
      } catch (error) {
        console.error('Error loading product prices:', error);
        setProductPrices([]);
        setSelectedCurrency('');
      } finally {
        setIsLoadingPrices(false);
      }
    };

    loadPrices();
  }, [selectedProductId]);

  // Load available serialized stock units when a product is selected
  useEffect(() => {
    setAvailableUnits([]);
    setSelectedUnitId('');
    if (!selectedProductId) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const units = await listAvailableStockUnitsForMaterial(selectedProductId);
        if (!cancelled) {
          setAvailableUnits(units);
          setSelectedUnitId('');
          if (units.length) setQuantity(1);
        }
      } catch {
        if (!cancelled) setAvailableUnits([]);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedProductId]);

  // Per-location on-hand for the selected product (F013). Advisory only — a failure
  // (e.g. the availability action unavailable) leaves the form fully usable.
  useEffect(() => {
    setAvailability(null);
    if (!selectedProductId) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const [result] = await getProductAvailability([selectedProductId]);
        if (!cancelled) {
          setAvailability(result ?? null);
          if (result?.is_serialized) setQuantity(1);
        }
      } catch {
        if (!cancelled) setAvailability(null);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedProductId]);

  // Get selected price details
  const selectedPrice = productPrices.find(p => p.currency_code === selectedCurrency);

  // Handle add material
  const handleAddMaterial = async (allowReservedOverride = false) => {
    if (!selectedProductId || !clientId) {
      toast.error(t('validation.materials.productRequired', 'Please select a product'));
      return;
    }

    if (!selectedPrice) {
      toast.error(t('validation.materials.currencyRequired', 'Please select a currency'));
      return;
    }

    if (quantity < 1) {
      toast.error(t('validation.materials.quantityMin', 'Quantity must be at least 1'));
      return;
    }

    if (serializedProduct && !selectedUnitId) {
      toast.error(t('validation.materials.unitRequired', 'Please select a serial/unit to deliver'));
      return;
    }

    setIsAdding(true);
    setAddError(null);
    try {
      const result = await addTicketMaterial({
        ticket_id: ticketId,
        service_id: selectedProductId,
        quantity: serializedProduct ? 1 : quantity,
        rate: selectedPrice.rate,
        currency_code: selectedPrice.currency_code,
        description: description.trim() || null,
        unit_id: selectedUnitId || null,
        ...(allowReservedOverride ? { allow_reserved_override: true } : {}),
      });
      if (isStockConflictResult(result)) {
        const conflict = result.stockConflict;
        if (conflict.overrideable) {
          setReservedConflict(conflict); // confirm → retry with the override
        } else if (conflict.reason === 'held') {
          setAddError(hasStockConflictCounts(conflict)
            ? t(
                'materials.stockHeld',
                'Only {{free}} available. {{held}} on hand is on hard hold for sales orders or projects and can\'t be used here.',
                { free: Math.max(0, conflict.free), held: conflict.held },
              )
            : t(
                'materials.stockHeldRedacted',
                'Not enough free stock is available. Stock is on hard hold for sales orders or projects and can\'t be used here.',
              ));
        } else {
          setAddError(hasStockConflictCounts(conflict)
            ? t(
                'materials.stockInsufficient',
                'Only {{onHand}} on hand, {{requested}} requested.',
                { onHand: conflict.onHand, requested: conflict.requested },
              )
            : t(
                'materials.stockInsufficientRedacted',
                'Not enough stock is available.',
              ));
        }
        return;
      }
      if (isReturnedActionError(result)) {
        setAddError(getErrorMessage(result));
        return;
      }

      toast.success(t('materials.addSuccess', 'Material added'));
      // Server text verbatim (asset link refused after a successful delivery), as drop-ship does.
      (result as { warnings?: string[] } | null | undefined)?.warnings?.forEach((warning) => toast(warning, { icon: '⚠️', duration: 10000 }));
      setShowAddForm(false);
      setSelectedProductId('');
      setSelectedCatalogCost(null);
      setSelectedProductLabel('');
      setProductPrices([]);
      setSelectedCurrency('');
      setQuantity(1);
      setDescription('');
      setAvailableUnits([]);
      setSelectedUnitId('');
      await loadMaterials();
      await refreshAssets();
    } catch (error) {
      // Inline so the user keeps their inputs and sees the exact reason (e.g. the
      // available quantity the backend reports for insufficient stock) (F018).
      setAddError(error instanceof Error ? error.message : t('errors.addMaterial', 'Failed to add material'));
    } finally {
      setIsAdding(false);
    }
  };

  // Handle delete material
  const handleDeleteMaterial = async (materialId: string) => {
    setDeletingId(materialId);
    // Optimistically remove from UI
    const previousMaterials = materials;
    setMaterials(prev => prev.filter(m => m.ticket_material_id !== materialId));
    try {
      const result = await deleteTicketMaterial(materialId);
      if (isReturnedActionError(result)) {
        setMaterials(previousMaterials);
        handleError(result, t('errors.removeMaterial', 'Failed to remove material'));
        return;
      }
      toast.success(t('materials.removeSuccess', 'Material removed'));
      await refreshAssets();
    } catch (error) {
      // Revert on failure
      setMaterials(previousMaterials);
      handleError(error, t('errors.removeMaterial', 'Failed to remove material'));
    } finally {
      setDeletingId(null);
    }
  };

  // Calculate total for a material
  const currencyOptions = productPrices.map(p => ({
    value: p.currency_code,
    label: `${p.currency_code} - ${money(p.rate, p.currency_code)}`,
  }));

  return (
    <ReflectionContainer id={id} label={t('materials.title', 'Materials')}>
      <ContentCard
        id={id}
        collapsible
        defaultExpanded={materials.length > 0}
        title={t('materials.title', 'Materials')}
        headerIcon={<Package className="w-5 h-5" />}
        count={materials.length}
        addButton={clientId && !showAddForm && !readOnly ? {
          id: `${id}-add-btn`,
          label: t('materials.addMaterial', 'Add material'),
          onClick: () => setShowAddForm(true),
        } : undefined}
      >
        {/* Add Form */}
        {showAddForm && clientId && !readOnly && (
          <div className="mb-field space-y-field rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
            <div className="space-y-label">
              <Label htmlFor={`${id}-product-select`}>{t('materials.product', 'Product')}</Label>
              <AsyncSearchableSelect
                id={`${id}-product-select`}
                headerContent={loadProductCategories && <TicketCatalogCategoryFilter
                  id={`${id}-category-filter`} value={categoryId} onChange={setCategoryId}
                  loadCategories={loadProductCategories} />}
                value={selectedProductId}
                selectedLabel={selectedProductLabel}
                onChange={(value, option) => {
                  setSelectedProductId(value);
                  setSelectedProductLabel(option?.label ?? '');
                  setSelectedCatalogCost(catalogCostByProductId.current.get(value) ?? null);
                  setSelectedCurrency('');
                  setAddError(null);
                }}
                loadOptions={loadProductOptions}
                limit={10}
                debounceMs={300}
                placeholder={t('materials.selectProduct', 'Select a product...')}
                searchPlaceholder={t('materials.searchProducts', 'Search products...')}
                emptyMessage={t('materials.noProductsFound', 'No products found')}
                dropdownMode="overlay"
                maxListHeight="200px"
                showMoreIndicator
              />
            </div>

            {/* Price/Currency selection */}
            {selectedProductId && (
              <div className="space-y-2">
                <Label htmlFor={`${id}-currency-select`}>{t('materials.price', 'Price')}</Label>
                {isLoadingPrices ? (
                  <div className="flex items-center text-sm text-[rgb(var(--color-text-500))]">
                    <Loader2 className="w-4 h-4 mr-toolbar animate-spin" />
                    {t('materials.loadingPrices', 'Loading prices...')}
                  </div>
                ) : productPrices.length === 0 ? (
                  <div className="text-sm text-[rgb(var(--badge-warning-text))]">
                    {t('materials.noPricesConfigured', 'No prices configured for this product')}
                  </div>
                ) : productPrices.length === 1 ? (
                  <div className="flex h-control items-center rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 text-sm text-[rgb(var(--color-text-700))]">
                    {money(productPrices[0].rate, productPrices[0].currency_code)}
                  </div>
                ) : (
                  <CustomSelect
                    id={`${id}-currency-select`}
                    options={currencyOptions}
                    value={selectedCurrency}
                    onValueChange={setSelectedCurrency}
                    placeholder={t('materials.selectCurrency', 'Select currency...')}
                  />
                )}
              </div>
            )}

            {selectedProductId && (
              <div className="space-y-label">
                <Label>{t('materials.catalogUnitCost', 'Catalog unit cost')}</Label>
                <div className="flex h-control items-center rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 text-sm text-[rgb(var(--color-text-700))]">
                  {selectedCatalogCost
                    ? money(selectedCatalogCost.cost, selectedCatalogCost.currency)
                    : t('materials.costNotConfigured', 'Not configured')}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-field">
              <div className="space-y-label">
                <Label htmlFor={`${id}-quantity`}>{t('materials.quantity', 'Quantity')}</Label>
                <NumericInput
                  {...withDataAutomationId({ id: `${id}-quantity` })}
                  id={`${id}-quantity`}
                  maxDecimals={0}
                  min={1}
                  max={serializedProduct ? 1 : undefined}
                  disabled={serializedProduct}
                  value={serializedProduct ? 1 : quantity}
                  onChange={(value) => setQuantity(value ?? 1)}
                />
              </div>
              <div className="space-y-label">
                <Label>{t('materials.total', 'Total')}</Label>
                <div className="flex h-control items-center rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 text-sm text-[rgb(var(--color-text-700))]">
                  {selectedPrice
                    ? money(selectedPrice.rate * quantity, selectedPrice.currency_code)
                    : '-'}
                </div>
              </div>
            </div>

            {serializedProduct && (
              <div className="space-y-label">
                <Label>{t('materials.serialUnit', 'Serial / MAC (serialized product)')}</Label>
                <CustomSelect
                  id={`${id}-unit-select`}
                  options={availableUnits.map((u) => ({
                    value: u.unit_id,
                    label: u.mac_address ? `${u.serial_number} — ${u.mac_address}` : u.serial_number,
                  }))}
                  value={selectedUnitId}
                  onValueChange={setSelectedUnitId}
                  placeholder={t('materials.selectUnit', 'Select a unit to deliver...')}
                />
              </div>
            )}

            <div className="space-y-label">
              <Label htmlFor={`${id}-description`}>
                {t('materials.descriptionOptional', 'Description (optional)')}
              </Label>
              <Input
                {...withDataAutomationId({ id: `${id}-description` })}
                id={`${id}-description`}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('materials.additionalNotes', 'Additional notes...')}
              />
            </div>

            {availability?.track_stock && availability.locations.length > 0 && (
              <div id={`${id}-availability`} className="text-xs text-[rgb(var(--color-text-500))] space-y-0.5">
                <div className="font-medium text-[rgb(var(--color-text-600))]">{t('materials.availableByLocation', 'Free stock by location')}</div>
                {availability.locations.map((loc) => (
                  <div key={loc.location_id} className="flex justify-between">
                    <span>{loc.location_name}</span>
                    <span className="tabular-nums">
                      {t('materials.freeOfOnHand', '{{free}} free of {{onHand}}', { free: loc.free, onHand: loc.on_hand })}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {addError && (
              <div id={`${id}-add-error`} className="text-sm text-[rgb(var(--badge-error-text))]">
                {addError}
              </div>
            )}

            <div className="flex justify-end space-x-toolbar">
              <Button
                {...withDataAutomationId({ id: `${id}-cancel-add-btn` })}
                variant="outline"
                size="sm"
                onClick={() => {
                  setShowAddForm(false);
                  setSelectedProductId('');
                  setSelectedCatalogCost(null);
                  setSelectedProductLabel('');
                  setProductPrices([]);
                  setSelectedCurrency('');
                  setQuantity(1);
                  setDescription('');
                  setAddError(null);
                }}
              >
                {t('actions.cancel', 'Cancel')}
              </Button>
              <Button
                {...withDataAutomationId({ id: `${id}-save-add-btn` })}
                size="sm"
                onClick={() => handleAddMaterial()}
                disabled={isAdding || !selectedProductId || !selectedPrice}
              >
                {isAdding ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                    {t('materials.adding', 'Adding...')}
                  </>
                ) : (
                  t('materials.addMaterial', 'Add material')
                )}
              </Button>
            </div>
          </div>
        )}

        {/* Materials List */}
        {isLoading ? (
          <div className="flex items-center justify-center py-empty text-[rgb(var(--color-text-500))]">
            <Loader2 className="w-5 h-5 mr-toolbar animate-spin" />
            {t('materials.loading', 'Loading materials...')}
          </div>
        ) : materials.length === 0 ? (
          <div className="text-center py-empty text-[rgb(var(--color-text-500))]">
            {t('materials.empty', 'No materials added to this ticket.')}
          </div>
        ) : (
          <TicketChargeTable itemLabel={t('materials.product', 'Product')} money={money}
            rows={materials.map((material) => ({
              id: material.ticket_material_id,
              name: `${material.service_name || t('materials.unknownProduct', 'Unknown product')}${material.sku ? ` (${material.sku})` : ''}`,
              description: material.description, quantity: material.quantity, rate: material.rate,
              currency: material.currency_code || currencyCode, billed: material.is_billed,
              actions: !material.is_billed && !readOnly ? <>
                        {updateTicketMaterial && (
                          <Button {...withDataAutomationId({ id: `ticket-material-${material.ticket_material_id}-edit-button` })}
                            variant="ghost" size="sm"
                            className="h-control w-control shrink-0 p-0" disabled={deletingId === material.ticket_material_id}
                            data-material-id={material.ticket_material_id} aria-label={t('chargeEdit.edit')}
                            onClick={() => setEditingMaterial(material)}><Pencil className="h-4 w-4" /></Button>
                        )}
                          <Button
                            {...withDataAutomationId({ id: `ticket-material-${material.ticket_material_id}-delete-button` })}
                            data-material-id={material.ticket_material_id}
                            aria-label={t('common:actions.remove', 'Remove')}
                            variant="ghost"
                            size="sm"
                            onClick={() => handleDeleteMaterial(material.ticket_material_id)}
                            disabled={deletingId === material.ticket_material_id}
                            className="h-control w-control shrink-0 p-0 text-[rgb(var(--badge-error-text))] hover:bg-[rgb(var(--badge-error-bg))] hover:text-[rgb(var(--badge-error-text))]"
                          >
                            {deletingId === material.ticket_material_id ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Trash2 className="w-4 h-4" />
                            )}
                          </Button>
                </> : undefined,
            }))} />
        )}

        {!clientId && (
          <div className="text-center py-empty text-[rgb(var(--badge-warning-text))] text-sm">
            {t(
              'materials.clientRequired',
              'A client must be assigned to this ticket before materials can be added.'
            )}
          </div>
        )}
      </ContentCard>
      {editingMaterial && !readOnly && updateTicketMaterial && (
        <TicketChargeEditDialog key={editingMaterial.ticket_material_id} id={`${id}-edit-dialog`}
          quantity={editingMaterial.quantity} description={editingMaterial.description}
          quantityLocked={editingMaterial.quantity_locked || editingMaterial.is_serialized === true}
          onClose={() => setEditingMaterial(null)}
          onSave={async (input) => {
            const result = await updateTicketMaterial(editingMaterial.ticket_material_id, input);
            if (!isReturnedActionError(result)) await loadMaterials();
            return result;
          }} />
      )}
      <ConfirmationDialog
        id={`${id}-reserved-stock-confirm`}
        isOpen={reservedConflict !== null}
        onClose={() => setReservedConflict(null)}
        title={t('materials.reservedStockTitle', 'Stock is reserved for a sales order or project')}
        message={reservedConflict
          ? hasStockConflictCounts(reservedConflict)
            ? t(
                'materials.reservedStockMessage',
                'Only {{free}} of this product is free. {{reserved}} on hand is reserved for sales orders or projects, and you asked for {{requested}}. Adding it anyway takes stock a sales order or project is counting on and may leave it short.',
                { free: Math.max(0, reservedConflict.free), reserved: reservedConflict.reserved, requested: reservedConflict.requested },
              )
            : t(
                'materials.reservedStockMessageRedacted',
                'Not enough free stock is available because stock is reserved for sales orders or projects. Adding it anyway takes stock a sales order or project is counting on and may leave it short.',
              )
          : ''}
        confirmLabel={t('materials.reservedStockConfirm', 'Add anyway')}
        cancelLabel={t('actions.cancel', 'Cancel')}
        isConfirming={isAdding}
        onConfirm={async () => {
          setReservedConflict(null);
          await handleAddMaterial(true);
        }}
      />
    </ReflectionContainer>
  );
}
