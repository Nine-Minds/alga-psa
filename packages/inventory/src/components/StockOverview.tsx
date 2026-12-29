'use client';

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { BulkActionBar } from '@alga-psa/ui/components/BulkActionBar';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Badge } from '@alga-psa/ui/components/Badge';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { usePageCreateShortcut, useDialogSubmitShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import type { ColumnDefinition, IProductInventorySettings, IStockLocation, ProductAssetRole } from '@alga-psa/types';
import {
  listInventoryProducts,
  listStockLocations,
  getStockLevelsForProduct,
  receiveStockManual,
  rebuildStockCaches,
} from '../actions';
import { ImportOpeningBalances } from './ImportOpeningBalances';
import { Tag } from 'lucide-react';

type InventoryProduct = IProductInventorySettings & {
  service_name: string | null;
  sku: string | null;
  on_hand: number;
  available: number;
  needs_reorder: boolean;
  any_out: boolean;
  out_locations: number;
  low_locations: number;
};

type StockStatus = 'out' | 'low' | 'ok';

const stockStatus = (p: InventoryProduct): StockStatus =>
  p.any_out ? 'out' : p.needs_reorder ? 'low' : 'ok';

interface StockLevelRow {
  location_id: string;
  location_name: string | null;
  quantity_on_hand: number;
  reserved_quantity: number;
  held_quantity: number;
  available: number;
}

interface ReceiveForm {
  service_id: string;
  location_id: string;
  quantity: string;
  unit_cost: string;
  /** Newline-separated serials; only read for serialized products (quantity derives from it). */
  serials: string;
}

const EMPTY_RECEIVE: ReceiveForm = { service_id: '', location_id: '', quantity: '', unit_cost: '', serials: '' };

const NUM_HEADER = 'text-right';
const NUM_CELL = 'text-right tabular-nums';

export function StockOverview({
  initialProducts,
  defaultCurrencyCode = 'USD',
}: {
  initialProducts: InventoryProduct[];
  defaultCurrencyCode?: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { t } = useTranslation('features/inventory');
  const attentionFilter = searchParams?.get('attention') === '1';
  // The canonical product link (and a scanned product label) lands here: ?productId= opens the drill-in.
  const linkedProductId = searchParams?.get('productId') ?? null;

  /** "Out · 1 site" / "Low · 2 sites" — per-location scope so a summed total never
   *  silently contradicts the pill (e.g. 8 available, but out at one location). */
  const statusLabel = (p: InventoryProduct, s: Exclude<StockStatus, 'ok'>): string => {
    const n = s === 'out' ? p.out_locations : p.low_locations;
    const word = s === 'out' ? t('stock.status.out', 'Out') : t('stock.status.low', 'Low');
    if (n <= 0) return word;
    return n === 1
      ? t('stock.status.wordSite', '{{word}} · {{n}} site', { word, n })
      : t('stock.status.wordSites', '{{word}} · {{n}} sites', { word, n });
  };

  const productLabel = (p: { service_name: string | null; sku: string | null }): string =>
    `${p.service_name || t('stock.unnamedProduct', 'Unnamed product')}${p.sku ? ` — ${p.sku}` : ''}`;

  const assetRoleLabel = (role: ProductAssetRole | undefined): string | null => {
    switch (role) {
      case 'accessory':
        return t('stock.badge.accessory', 'Accessory');
      case 'consumable':
        return t('stock.badge.consumable', 'Consumable');
      case 'component':
        return t('stock.badge.component', 'Component');
      default:
        return null;
    }
  };

  const [products, setProducts] = useState<InventoryProduct[]>(initialProducts || []);
  const [locations, setLocations] = useState<IStockLocation[]>([]);

  const [search, setSearch] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [lowOnly, setLowOnly] = useState(attentionFilter);

  const [receiveOpen, setReceiveOpen] = useState(false);
  const [receiveForm, setReceiveForm] = useState<ReceiveForm>(EMPTY_RECEIVE);
  const [saving, setSaving] = useState(false);

  const [levelsOpen, setLevelsOpen] = useState(false);
  const [levelsProduct, setLevelsProduct] = useState<InventoryProduct | null>(null);
  const [levels, setLevels] = useState<StockLevelRow[]>([]);
  const [levelsLoading, setLevelsLoading] = useState(false);
  const [levelsError, setLevelsError] = useState<string | null>(null);

  const [selectedProductIds, setSelectedProductIds] = useState<Set<string>>(new Set());
  const [labelProductIds, setLabelProductIds] = useState<string[]>([]);

  const reload = useCallback(async () => {
    try {
      const result = await listInventoryProducts();
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setProducts([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setProducts(result);
    } catch (e: any) {
      console.error(e);
      toast.error(e?.message || t('stock.loadProductsFailed', "Couldn't load products."));
    }
  }, [t]);

  const loadLocations = useCallback(async () => {
    try {
      const result = await listStockLocations({ includeInactive: false });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setLocations([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setLocations(result);
    } catch (e: any) {
      console.error(e);
      toast.error(e?.message || t('stock.loadLocationsFailed', "Couldn't load locations."));
    }
  }, [t]);

  const [rebuilding, setRebuilding] = useState(false);
  const rebuildCaches = useCallback(async () => {
    setRebuilding(true);
    try {
      const result = await rebuildStockCaches();
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      const n = result.corrections.length;
      toast.success(
        n === 0
          ? t('stock.rebuild.consistent', 'Checked {{products}} products — caches already consistent.', { products: result.products_checked })
          : n === 1
            ? t('stock.rebuild.correctedOne', 'Checked {{products}} products and corrected {{n}} value.', { products: result.products_checked, n })
            : t('stock.rebuild.correctedMany', 'Checked {{products}} products and corrected {{n}} values.', { products: result.products_checked, n }),
      );
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('stock.rebuild.failed', "Couldn't rebuild stock caches."));
    } finally {
      setRebuilding(false);
    }
  }, [reload, t]);

  useEffect(() => {
    loadLocations();
  }, [loadLocations]);

  useEffect(() => {
    if (attentionFilter) setLowOnly(true);
  }, [attentionFilter]);

  const setNeedsAttentionFilter = (enabled: boolean) => {
    setLowOnly(enabled);
    if (!enabled && attentionFilter) router.push('/msp/inventory/stock');
  };

  const openReceive = (product?: InventoryProduct) => {
    setReceiveForm({
      ...EMPTY_RECEIVE,
      service_id: product?.service_id ?? '',
      location_id: product?.default_location_id ?? '',
    });
    setReceiveOpen(true);
  };
  usePageCreateShortcut(() => openReceive());

  const selectedProduct = products.find((p) => p.service_id === receiveForm.service_id) || null;

  // For serialized products the serial list IS the quantity — deriving it removes
  // the "N serials but quantity M" error mode entirely instead of validating it.
  const serialNumbers = receiveForm.serials
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  const saveReceive = async () => {
    if (!receiveForm.service_id) {
      toast.error(t('stock.receive.pickProduct', 'Pick a product.'));
      return;
    }
    if (!receiveForm.location_id) {
      toast.error(t('stock.receive.pickLocation', 'Pick a location.'));
      return;
    }
    let quantity: number;
    if (selectedProduct?.is_serialized) {
      if (serialNumbers.length === 0) {
        toast.error(t('stock.receive.serialsRequired', 'Enter at least one serial number.'));
        return;
      }
      quantity = serialNumbers.length;
    } else {
      quantity = Number(receiveForm.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        toast.error(t('stock.receive.qtyPositive', 'Quantity must be a positive whole number.'));
        return;
      }
    }
    const unitDollars = Number(receiveForm.unit_cost);
    if (!Number.isFinite(unitDollars) || unitDollars < 0) {
      toast.error(t('stock.receive.costNonNegative', "Unit cost can't be negative."));
      return;
    }
    setSaving(true);
    try {
      const result = await receiveStockManual({
        service_id: receiveForm.service_id,
        location_id: receiveForm.location_id,
        quantity,
        unit_cost: toMinorUnits(unitDollars, undefined, selectedProduct?.cost_currency ?? defaultCurrencyCode),
        serials: selectedProduct?.is_serialized
          ? serialNumbers.map((serial_number) => ({ serial_number }))
          : undefined,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('stock.receive.success', 'Stock received.'));
      if (result?.warnings?.length) {
        result.warnings.forEach((w) => toast.error(w.message));
      }
      setReceiveOpen(false);
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('stock.receive.failed', "Couldn't receive stock."));
    } finally {
      setSaving(false);
    }
  };
  useDialogSubmitShortcut(
    () => { void saveReceive(); },
    { active: receiveOpen, enabled: receiveOpen && !saving },
  );

  const loadLevels = async (product: InventoryProduct) => {
    setLevelsLoading(true);
    setLevelsError(null);
    try {
      const result = await getStockLevelsForProduct(product.service_id);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setLevels([]);
        setLevelsError(getErrorMessage(result));
        return;
      }
      setLevels(result as StockLevelRow[]);
    } catch (e: any) {
      setLevelsError(e?.message || t('stock.levels.loadFailed', "Couldn't load stock levels."));
    } finally {
      setLevelsLoading(false);
    }
  };

  const openLevels = async (product: InventoryProduct) => {
    setLevelsProduct(product);
    setLevels([]);
    setLevelsOpen(true);
    await loadLevels(product);
  };

  // A scanned product label (or the canonical link) opens the drill-in once, for the named product only.
  // A product that does not track stock is not on this screen at all, so say so instead of landing on a
  // grid that silently does nothing: its label still scans, there is simply no stock behind it yet.
  const openedLinkedProduct = useRef<string | null>(null);
  useEffect(() => {
    if (!linkedProductId || openedLinkedProduct.current === linkedProductId) return;
    openedLinkedProduct.current = linkedProductId;
    const product = products.find((p) => p.service_id === linkedProductId);
    if (!product) {
      toast(
        t(
          'stock.linkedProductNotTracked',
          'That product does not track stock, so there is nothing to show here. Turn on inventory tracking for it in Billing → Products.',
        ),
        { icon: 'ℹ️' },
      );
      return;
    }
    void openLevels(product);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedProductId, products]);

  const q = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      products.filter((p) => {
        if (lowOnly && stockStatus(p) === 'ok') return false;
        if (!q) return true;
        return (
          (p.service_name || '').toLowerCase().includes(q) ||
          (p.sku || '').toLowerCase().includes(q)
        );
      }),
    [products, lowOnly, q]
  );

  const visibleIds = useMemo(() => filtered.map((p) => p.service_id), [filtered]);
  const selectedVisibleCount = visibleIds.filter((id) => selectedProductIds.has(id)).length;
  const allVisibleSelected = visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
  // What a bulk action acts on: the rows on screen, in the order they are read. A hidden row is never
  // printed, whatever a stale selection still holds.
  const selectedVisibleIds = visibleIds.filter((id) => selectedProductIds.has(id));

  // Shift-range runs over the FILTERED rows, so a range never reaches a product the filter hides.
  const rangeSelect = useRangeSelection<InventoryProduct>({
    items: filtered,
    getId: (product) => product.service_id,
    selectedIds: selectedProductIds,
    onSelectedIdsChange: setSelectedProductIds,
  });

  // The rows behind the selection just changed, so the selection is no longer something the operator
  // can see or verify (the ProductsManager rule).
  useEffect(() => {
    setSelectedProductIds(new Set());
  }, [products, lowOnly, q]);

  const productLabelNames = useMemo(
    () =>
      products.reduce<Record<string, string>>((acc, p) => {
        acc[p.service_id] = productLabel(p);
        return acc;
      }, {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [products]
  );
  // Prefill the print quantity from what is actually on the shelf: one label per piece on hand.
  const onHandQuantities = useMemo(
    () =>
      products.reduce<Record<string, number>>((acc, p) => {
        acc[p.service_id] = Math.max(1, Math.trunc(Number(p.on_hand ?? 0)) || 1);
        return acc;
      }, {}),
    [products]
  );

  const columns: ColumnDefinition<InventoryProduct>[] = [
    // The selection cell swallows its own clicks: the row click opens the stock-levels drill-in.
    {
      title: (
        <div className="flex items-center" onClick={(event) => event.stopPropagation()}>
          <Checkbox
            id="stock-select-all"
            checked={allVisibleSelected}
            indeterminate={selectedVisibleCount > 0 && !allVisibleSelected}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              event.stopPropagation();
              setSelectedProductIds(event.target.checked ? new Set(visibleIds) : new Set());
              rangeSelect.resetAnchor();
            }}
            aria-label={t('stock.bulk.selectAll', 'Select all products')}
            className="m-0"
            skipRegistration
          />
        </div>
      ),
      dataIndex: 'selection',
      width: '4%',
      sortable: false,
      render: (_: any, rec: InventoryProduct) => {
        const isChecked = rangeSelect.isSelected(rec.service_id);
        return (
          <div className="flex items-center" onClick={(event) => event.stopPropagation()}>
            <Checkbox
              id={`stock-select-${rec.service_id}`}
              checked={isChecked}
              onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                event.stopPropagation();
                rangeSelect.handleSelect(rec.service_id, { shiftKey: event.shiftKey, selected: !isChecked });
              }}
              onChange={() => { /* controlled via onClick for shift-range support */ }}
              className="m-0"
              skipRegistration
            />
          </div>
        );
      },
    },
    {
      title: t('stock.columns.product', 'Product'),
      dataIndex: 'service_name',
      // Product is the wide identifier column; pin it so the responsive table spends
      // slack here (name + Serial badge) rather than hiding a column.
      width: '240px',
      render: (v: any, rec: InventoryProduct) => {
        const roleLabel = assetRoleLabel(rec.asset_role);
        return (
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate">{v || t('stock.unnamedProduct', 'Unnamed product')}</span>
            {roleLabel && (
              <Badge variant="outline" size="sm" className="shrink-0">
                {roleLabel}
              </Badge>
            )}
            {rec.is_serialized && (
              <Badge variant="secondary" size="sm" className="shrink-0">
                {t('stock.badge.serial', 'Serial')}
              </Badge>
            )}
          </div>
        );
      },
    },
    { title: t('stock.columns.sku', 'SKU'), dataIndex: 'sku', keep: 3, render: (v: any) => v || t('common.emptyValue', '—') },
    {
      // Lead with Available — the sellable number every judgment (status pill,
      // filter, reorder) is computed from. Physical on-hand lives in the levels dialog.
      title: t('stock.columns.available', 'Available'),
      dataIndex: 'available',
      keep: 1,
      headerClassName: NUM_HEADER,
      cellClassName: `${NUM_CELL} font-semibold text-gray-900`,
      render: (v: any) => Number(v ?? 0).toLocaleString(),
    },
    {
      title: t('common.status', 'Status'),
      dataIndex: 'any_out',
      keep: 2,
      sortable: false,
      render: (_: any, rec: InventoryProduct) => {
        const s = stockStatus(rec);
        if (s === 'ok') return null;
        return (
          <Badge variant={s === 'out' ? 'error' : 'warning'} size="sm">
            {statusLabel(rec, s)}
          </Badge>
        );
      },
    },
    {
      title: t('common.actions', 'Actions'),
      dataIndex: 'service_id',
      keep: 'always',
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '310px',
      headerClassName: 'text-right',
      render: (_: any, rec: InventoryProduct) => (
        <div className="flex justify-end gap-2">
          <Button
            id={`print-product-label-${rec.service_id}`}
            variant="ghost"
            size="sm"
            onClick={(e?: React.MouseEvent) => {
              e?.stopPropagation();
              setLabelProductIds([rec.service_id]);
            }}
          >
            {t('stock.actions.printLabel', 'Print label')}
          </Button>
          <Button
            id={`receive-stock-${rec.service_id}`}
            variant="outline"
            size="sm"
            onClick={(e?: React.MouseEvent) => {
              e?.stopPropagation();
              openReceive(rec);
            }}
          >
            {t('stock.actions.receive', 'Receive')}
          </Button>
        </div>
      ),
    },
  ];

  // Lead with the two numbers a stock decision needs: physical On hand and the
  // sellable Available (= on hand − reserved − held). The reserved/held split is
  // granular allocation detail, not a peer column here.
  const levelColumns: ColumnDefinition<StockLevelRow>[] = [
    { title: t('stock.columns.location', 'Location'), dataIndex: 'location_name', render: (v: any) => v || t('common.emptyValue', '—') },
    { title: t('stock.columns.onHand', 'On hand'), dataIndex: 'quantity_on_hand', keep: 2, headerClassName: NUM_HEADER, cellClassName: NUM_CELL },
    {
      title: t('stock.columns.available', 'Available'),
      dataIndex: 'available',
      keep: 1,
      headerClassName: NUM_HEADER,
      cellClassName: `${NUM_CELL} font-semibold text-gray-900`,
    },
  ];

  const outCount = products.filter((p) => stockStatus(p) === 'out').length;
  const lowCount = products.filter((p) => stockStatus(p) === 'low').length;

  return (
    <ListPage edge="shell" id="stock-overview-page">
      <ListPageHeading
        title={t('stock.title', 'Stock')}
        summary={
          <>
            {products.length === 1
              ? t('stock.summary.productOne', '{{n}} product', { n: products.length })
              : t('stock.summary.productMany', '{{n}} products', { n: products.length })}
            {outCount > 0 && <span className="text-red-600 font-medium">{t('stock.summary.outSuffix', ' · {{n}} out', { n: outCount })}</span>}
            {lowCount > 0 && <span className="text-amber-600 font-medium">{t('stock.summary.lowSuffix', ' · {{n}} low', { n: lowCount })}</span>}
          </>
        }
        actions={
          <ListPageActions
            id="stock-overview"
            secondary={[
              // Day-one migration path (Sam review P1): opening balances from CSV as real receipts.
              { id: 'import-opening-button', label: t('import_.openButton', 'Import opening balances'), onSelect: () => setImportOpen(true) },
              // Repair path for cache drift (F028): recompute on-hand + reserved/held from
              // the ledger, unit statuses, and open SO reservations.
              {
                id: 'stock-overview-rebuild-button',
                label: rebuilding ? t('stock.rebuild.inProgress', 'Rebuilding…') : t('stock.rebuild.button', 'Rebuild stock caches'),
                onSelect: rebuildCaches,
                disabled: rebuilding,
              },
            ]}
            primary={
              <Button id="stock-overview-add-button" onClick={() => openReceive()}>
                {t('stock.receiveStock', 'Receive stock')}
              </Button>
            }
          />
        }
      />

      <ListCard>
        {products.length > 0 && (
          <ListToolbarSurface>
            <ListToolbarRow>
              <div className="w-72">
                <SearchInput
                  id="stock-overview-search"
                  placeholder={t('stock.searchPlaceholder', 'Search products or SKU')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onClear={() => setSearch('')}
                  className="w-full text-sm"
                />
              </div>
              {/* "Needs attention" (not "low only"): the predicate keeps both low AND out. */}
              <Button
                id="stock-overview-low-filter"
                variant={lowOnly ? 'soft' : 'outline'}
                onClick={() => setNeedsAttentionFilter(!lowOnly)}
              >
                {t('stock.needsAttention', 'Needs attention')}
              </Button>
              {(q || lowOnly) && (
                <span className="text-sm text-gray-500">
                  {t('stock.filteredCount', '{{shown}} of {{total}} products', { shown: filtered.length, total: products.length })}
                </span>
              )}
            </ListToolbarRow>
          </ListToolbarSurface>
        )}
        <ListCardBody className={products.length === 0 ? 'pt-list-y' : undefined}>
          {products.length === 0 ? (
            <EmptyState
              title={t('stock.empty.noProductsTitle', 'No products track stock yet')}
              description={t('stock.empty.noProductsDescription', 'Turn on inventory tracking for a product in Billing → Products, then receive stock.')}
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              title={t('stock.empty.noMatchTitle', 'No products match')}
              action={
                <Button
                  id="stock-clear-filters"
                  variant="link"
                  onClick={() => {
                    setSearch('');
                    setNeedsAttentionFilter(false);
                  }}
                >
                  {t('stock.clearFilters', 'Clear filters')}
                </Button>
              }
            />
          ) : (
            <DataTable
              id="stock-overview-table"
              data={filtered}
              columns={columns}
              onRowClick={openLevels}
              rowClassName={(rec) => (selectedProductIds.has(rec.service_id) ? 'bg-table-selected' : '')}
            />
          )}
        </ListCardBody>
      </ListCard>

      <ImportOpeningBalances
        isOpen={importOpen}
        onClose={() => setImportOpen(false)}
        onApplied={reload}
        defaultCurrencyCode={defaultCurrencyCode}
      />

      <BulkActionBar
        idPrefix="stock-bulk-action-bar"
        count={selectedVisibleIds.length}
        selectedLabel={t('stock.bulk.selectedCount', '{{count}} selected', { count: selectedVisibleIds.length })}
        actions={[
          {
            id: 'print-labels',
            label: t('stock.bulk.printLabels', 'Print labels'),
            icon: <Tag className="h-4 w-4" />,
            onClick: () => setLabelProductIds(selectedVisibleIds),
          },
        ]}
        onClear={() => setSelectedProductIds(new Set())}
        clearLabel={t('common.clear', 'Clear')}
      />

      {/* Quantities prefill from what is on the shelf; the location filter is not a concept here yet, so
          the label falls back to each product's default location. */}
      {labelProductIds.length > 0 && (
        <LabelPrintDialog
          isOpen
          onClose={() => setLabelProductIds([])}
          labelClass="product-identity"
          ids={labelProductIds}
          recordLabels={productLabelNames}
          defaultQuantities={onHandQuantities}
          idPrefix="stock-label-print"
        />
      )}

      <Dialog
        isOpen={receiveOpen}
        onClose={() => setReceiveOpen(false)}
        title={t('stock.receiveStock', 'Receive stock')}
        id="receive-stock-dialog"
        footer={
          <div className="flex justify-end gap-2">
            <Button id="receive-stock-cancel" variant="outline" onClick={() => setReceiveOpen(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button id="receive-stock-save" onClick={saveReceive} disabled={saving}>
              {saving ? t('stock.receive.inProgress', 'Receiving…') : t('stock.actions.receive', 'Receive')}
            </Button>
          </div>
        }
      >
        <div className="space-y-4 p-1">
          <SearchableSelect
            id="receive-stock-product"
            label={t('stock.fields.product', 'Product')}
            required
            value={receiveForm.service_id}
            placeholder={t('stock.receive.selectProduct', 'Select a product…')}
            searchPlaceholder={t('stock.receive.searchProducts', 'Search products or SKU...')}
            emptyMessage={t('stock.receive.noProductsFound', 'No products found')}
            dropdownMode="overlay"
            options={products.map((p) => ({ value: p.service_id, label: productLabel(p) }))}
            onChange={(v: string) => setReceiveForm({ ...receiveForm, service_id: v })}
          />
          <SearchableSelect
            id="receive-stock-location"
            label={t('stock.fields.location', 'Location')}
            required
            value={receiveForm.location_id}
            placeholder={t('stock.receive.selectLocation', 'Select a location…')}
            searchPlaceholder={t('stock.receive.searchLocations', 'Search locations...')}
            emptyMessage={t('stock.receive.noLocationsFound', 'No locations found')}
            dropdownMode="overlay"
            options={locations.map((loc) => ({ value: loc.location_id, label: loc.name }))}
            onChange={(v: string) => setReceiveForm({ ...receiveForm, location_id: v })}
          />
          {selectedProduct?.is_serialized ? (
            <div>
              <TextArea
                id="receive-stock-serials"
                label={t('stock.receive.serialNumbers', 'Serial numbers (one per line)')}
                required
                rows={4}
                value={receiveForm.serials}
                onChange={(e) => setReceiveForm({ ...receiveForm, serials: e.target.value })}
              />
              <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
                {serialNumbers.length === 1
                  ? t('stock.receive.serialCountOne', 'Receiving 1 unit.')
                  : t('stock.receive.serialCount', 'Receiving {{n}} units.', { n: serialNumbers.length })}
              </p>
            </div>
          ) : (
            <Input
              id="receive-stock-quantity"
              label={t('common.quantity', 'Quantity')}
              required
              type="number"
              min="1"
              step="1"
              value={receiveForm.quantity}
              onChange={(e) => setReceiveForm({ ...receiveForm, quantity: e.target.value })}
            />
          )}
          <CurrencyInput
            id="receive-stock-unit-cost"
            label={t('stock.fields.unitCost', 'Unit cost')}
            currencyCode={selectedProduct?.cost_currency ?? defaultCurrencyCode}
            value={receiveForm.unit_cost ? Number(receiveForm.unit_cost) : undefined}
            onChange={(value) => setReceiveForm({ ...receiveForm, unit_cost: value == null ? '' : String(value) })}
          />
        </div>
      </Dialog>

      <Dialog
        isOpen={levelsOpen}
        onClose={() => setLevelsOpen(false)}
        title={t('stock.levels.title', 'Stock levels — {{name}}', { name: levelsProduct?.service_name || '' })}
        id="stock-levels-dialog"
      >
        <div className="space-y-4 p-1">
          {levelsLoading ? (
            <p className="text-sm text-[rgb(var(--color-text-500))]">{t('stock.levels.loading', 'Loading stock…')}</p>
          ) : levelsError ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2">
              <p className="text-sm text-red-700">{levelsError}</p>
              {levelsProduct && (
                <Button id="stock-levels-retry" variant="outline" size="sm" onClick={() => loadLevels(levelsProduct)}>
                  {t('common.retry', 'Retry')}
                </Button>
              )}
            </div>
          ) : levels.length === 0 ? (
            <p className="text-sm text-[rgb(var(--color-text-500))]">{t('stock.levels.empty', 'No stock recorded for this product.')}</p>
          ) : (
            <DataTable
              id="stock-levels-table"
              data={levels}
              columns={levelColumns}
              rowClassName={(r) =>
                levelsProduct?.reorder_point != null && r.available <= levelsProduct.reorder_point
                  ? 'bg-amber-50'
                  : ''
              }
            />
          )}
          <div className="flex justify-end gap-2 pt-2">
            {levelsProduct && (
              <Button
                id="stock-levels-print-label"
                variant="outline"
                onClick={() => {
                  setLevelsOpen(false);
                  setLabelProductIds([levelsProduct.service_id]);
                }}
              >
                {t('stock.actions.printLabel', 'Print label')}
              </Button>
            )}
            {levelsProduct && (
              <Button
                id="stock-levels-receive"
                onClick={() => {
                  setLevelsOpen(false);
                  openReceive(levelsProduct);
                }}
              >
                {t('stock.receiveStock', 'Receive stock')}
              </Button>
            )}
            <Button id="stock-levels-close" variant="outline" onClick={() => setLevelsOpen(false)}>
              {t('common.close', 'Close')}
            </Button>
          </div>
        </div>
      </Dialog>
    </ListPage>
  );
}
