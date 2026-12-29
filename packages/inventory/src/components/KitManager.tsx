'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, Boxes, CheckCircle2, DollarSign, ExternalLink, PackagePlus, RefreshCw, ShoppingCart } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { UnitOfMeasureInput } from '@alga-psa/ui/components/UnitOfMeasureInput';
import type { UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import type {
  KitComponentCandidate,
  KitComponentDetail,
  KitDetail,
  KitServiceTypeOption,
  KitStatus,
  KitSummary,
} from '../actions';
import {
  addKitComponent,
  createKitProduct,
  getKitDetail,
  listKitComponentCandidates,
  listKitSummaries,
  listKitTenantUnits,
  registerKitTenantUnit,
  removeKitComponent,
  updateKitProduct,
} from '../actions';
import { formatCurrencyWithSymbol } from '@alga-psa/core/formatters';

interface KitManagerProps {
  initialKits: KitSummary[];
  serviceTypes: KitServiceTypeOption[];
  componentCandidates: KitComponentCandidate[];
}

type StatusFilter = 'all' | KitStatus;

interface CreateKitDraft {
  service_name: string;
  sku: string;
  custom_service_type_id: string;
  unit_of_measure: string;
  unit_code: string;
  fixed_price: string;
  currency_code: string;
  kit_pricing_mode: 'sum' | 'fixed';
}

const DEFAULT_CREATE_DRAFT: CreateKitDraft = {
  service_name: '',
  sku: '',
  custom_service_type_id: '',
  unit_of_measure: 'Kit',
  unit_code: 'C62',
  fixed_price: '',
  currency_code: 'USD',
  kit_pricing_mode: 'sum',
};

function toCents(value: string, opts?: { requiredPositive?: boolean; field?: string }): number {
  const cleaned = value.trim();
  const n = cleaned === '' ? 0 : Number(cleaned);
  if (!Number.isFinite(n) || n < 0 || (opts?.requiredPositive && n <= 0)) {
    throw new Error(opts?.field || 'Enter a valid amount.');
  }
  return Math.round(n * 100);
}

function centsToInput(value: number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return (Number(value) / 100).toFixed(2);
}

function isPositiveIntegerText(value: string): boolean {
  return /^[1-9]\d*$/.test(value.trim());
}

/**
 * Kit server actions report expected failures by *returning* an error shape — Next.js strips
 * thrown messages during serialization, so a `catch` here would only ever see a generic error.
 * The user-facing wording lives in `lib/kitActionErrors`, not in this component.
 */
type ReturnedActionError = ActionMessageError | ActionPermissionError;

function isReturnedActionError(value: unknown): value is ReturnedActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export function KitManager({ initialKits, serviceTypes, componentCandidates: initialCandidates }: KitManagerProps) {
  const { t } = useTranslation('features/inventory');
  const [kits, setKits] = useState<KitSummary[]>(initialKits || []);
  const [candidates, setCandidates] = useState<KitComponentCandidate[]>(initialCandidates || []);
  const [selectedKitId, setSelectedKitId] = useState<string | null>(initialKits?.[0]?.service_id ?? null);
  const [detail, setDetail] = useState<KitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [componentServiceId, setComponentServiceId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [savingComponent, setSavingComponent] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<KitComponentDetail | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<CreateKitDraft>({
    ...DEFAULT_CREATE_DRAFT,
    custom_service_type_id: serviceTypes[0]?.id ?? '',
  });
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [pricingMode, setPricingMode] = useState<'sum' | 'fixed'>('sum');
  const [fixedPriceInput, setFixedPriceInput] = useState('');
  const [savingPricing, setSavingPricing] = useState(false);
  const [previewQuantity, setPreviewQuantity] = useState('1');

  const selectedSummary = useMemo(
    () => kits.find((kit) => kit.service_id === selectedKitId) ?? null,
    [kits, selectedKitId],
  );

  const currency = detail?.cost_currency || selectedSummary?.cost_currency || createDraft.currency_code || 'USD';

  const money = useCallback(
    (cents: number | null | undefined) =>
      formatCurrencyWithSymbol(Number(cents ?? 0) / 100, undefined, currency),
    [currency],
  );

  const statusCopy = useCallback(
    (status: KitStatus): { label: string; variant: BadgeVariant } => {
      switch (status) {
        case 'ready':
          return { label: t('kits.status.ready', { defaultValue: 'Ready' }), variant: 'success' };
        case 'low_stock':
          return { label: t('kits.status.lowStock', { defaultValue: 'Low stock' }), variant: 'warning' };
        case 'incomplete':
          return { label: t('kits.status.incomplete', { defaultValue: 'Incomplete' }), variant: 'error' };
        case 'no_bom':
        default:
          return { label: t('kits.status.noBom', { defaultValue: 'No BOM' }), variant: 'info' };
      }
    },
    [t],
  );

  const refreshKits = useCallback(async () => {
    const [nextKits, nextCandidates] = await Promise.all([
      listKitSummaries(),
      listKitComponentCandidates(),
    ]);
    if (isReturnedActionError(nextKits) || isReturnedActionError(nextCandidates)) {
      toast.error(getErrorMessage(isReturnedActionError(nextKits) ? nextKits : nextCandidates));
      return;
    }
    setKits(nextKits);
    setCandidates(nextCandidates);
    if (!selectedKitId && nextKits[0]) setSelectedKitId(nextKits[0].service_id);
  }, [selectedKitId]);

  const loadDetail = useCallback(async (kitId: string) => {
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    setComponentServiceId('');
    setQuantity('1');
    setPreviewQuantity('1');
    try {
      const loaded = await getKitDetail(kitId);
      if (isReturnedActionError(loaded)) {
        setDetailError(getErrorMessage(loaded));
        return;
      }
      if (!loaded) {
        setDetailError(t('kits.detail.notFound', { defaultValue: 'This kit could not be found.' }));
        return;
      }
      setDetail(loaded);
      setPricingMode(loaded.kit_pricing_mode);
      setFixedPriceInput(centsToInput(loaded.kit_fixed_price));
    } catch (error) {
      setDetailError(getErrorMessage(error));
    } finally {
      setDetailLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (selectedKitId) {
      void loadDetail(selectedKitId);
    } else {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
    }
  }, [selectedKitId, loadDetail]);

  const visibleKits = useMemo(() => {
    const q = search.trim().toLowerCase();
    return kits.filter((kit) => {
      const matchesStatus = statusFilter === 'all' || kit.status === statusFilter;
      const matchesSearch =
        !q ||
        kit.service_name.toLowerCase().includes(q) ||
        (kit.sku || '').toLowerCase().includes(q);
      return matchesStatus && matchesSearch;
    });
  }, [kits, search, statusFilter]);

  const readyCount = kits.filter((kit) => kit.status === 'ready').length;
  const attentionCount = kits.filter((kit) => kit.status !== 'ready').length;
  const selectedComponentAlreadyExists = detail?.components.some((component) => component.component_service_id === componentServiceId) ?? false;
  const fixedPriceDraft = fixedPriceInput.trim() === '' ? null : Number(fixedPriceInput);
  const fixedPriceDraftCents = fixedPriceDraft !== null && Number.isFinite(fixedPriceDraft)
    ? Math.round(fixedPriceDraft * 100)
    : null;
  const pricingDirty = Boolean(detail) && (
    pricingMode !== detail?.kit_pricing_mode ||
    (pricingMode === 'fixed' && fixedPriceDraftCents !== detail?.kit_fixed_price)
  );
  const draftKitPrice = pricingMode === 'fixed'
    ? fixedPriceDraftCents
    : detail?.computed_price ?? 0;
  const draftGrossProfit = detail?.component_cost == null || draftKitPrice === null
    ? null
    : draftKitPrice - detail.component_cost;
  const draftGrossMargin = draftKitPrice !== null && draftKitPrice > 0 && draftGrossProfit !== null
    ? draftGrossProfit / draftKitPrice
    : null;
  const previewQuantityValue = isPositiveIntegerText(previewQuantity) ? Number(previewQuantity) : null;

  const resetCreateDraft = () => {
    setCreateDraft({ ...DEFAULT_CREATE_DRAFT, custom_service_type_id: serviceTypes[0]?.id ?? '' });
  };

  const openCreateDialog = () => {
    resetCreateDraft();
    setCreateError(null);
    setCreateOpen(true);
  };

  const closeCreateDialog = () => {
    setCreateOpen(false);
    setCreateError(null);
    resetCreateDraft();
  };

  const handleCreate = async () => {
    setCreateError(null);
    if (!createDraft.service_name.trim()) {
      setCreateError(t('kits.create.validation.nameRequired', { defaultValue: 'Kit name is required.' }));
      return;
    }
    if (!createDraft.custom_service_type_id) {
      setCreateError(t('kits.create.validation.typeRequired', { defaultValue: 'Product type is required.' }));
      return;
    }
    setCreating(true);
    try {
      const fixedPrice = createDraft.kit_pricing_mode === 'fixed'
        ? toCents(createDraft.fixed_price, {
            requiredPositive: true,
            field: t('kits.pricing.validation.fixedRequired', { defaultValue: 'Fixed kit price must be greater than 0.' }),
          })
        : null;
      const created = await createKitProduct({
        service_name: createDraft.service_name,
        sku: createDraft.sku || null,
        custom_service_type_id: createDraft.custom_service_type_id,
        unit_of_measure: createDraft.unit_of_measure || 'Kit',
        unit_code: createDraft.unit_code || 'C62',
        currency_code: createDraft.currency_code || 'USD',
        kit_pricing_mode: createDraft.kit_pricing_mode,
        kit_fixed_price: fixedPrice,
      });
      if (isReturnedActionError(created)) {
        setCreateError(getErrorMessage(created));
        return;
      }
      closeCreateDialog();
      await refreshKits();
      setSelectedKitId(created.service_id);
      setDetail(created);
      toast.success(t('kits.create.created', { defaultValue: 'Kit created.' }));
    } catch (error) {
      setCreateError(getErrorMessage(error));
    } finally {
      setCreating(false);
    }
  };
  usePageCreateShortcut(openCreateDialog);

  const handleSavePricing = async () => {
    if (!detail) return;
    setSavingPricing(true);
    try {
      const fixedPrice = pricingMode === 'fixed'
        ? toCents(fixedPriceInput, {
            requiredPositive: true,
            field: t('kits.pricing.validation.fixedRequired', { defaultValue: 'Fixed kit price must be greater than 0.' }),
          })
        : null;
      const updated = await updateKitProduct(detail.service_id, {
        currency_code: detail.cost_currency || 'USD',
        kit_pricing_mode: pricingMode,
        kit_fixed_price: fixedPrice,
      });
      if (isReturnedActionError(updated)) {
        toast.error(getErrorMessage(updated));
        return;
      }
      setDetail(updated);
      setPricingMode(updated.kit_pricing_mode);
      setFixedPriceInput(centsToInput(updated.kit_fixed_price));
      await refreshKits();
      toast.success(t('kits.pricing.saved', { defaultValue: 'Pricing saved.' }));
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setSavingPricing(false);
    }
  };

  const handleAddComponent = async () => {
    if (!detail) return;
    if (!componentServiceId) {
      toast.error(t('kits.componentRequired', { defaultValue: 'Component is required.' }));
      return;
    }
    if (!isPositiveIntegerText(quantity)) {
      toast.error(t('kits.quantityInvalid', { defaultValue: 'Qty per kit must be a positive whole number.' }));
      return;
    }
    setSavingComponent(true);
    try {
      const added = await addKitComponent(detail.service_id, componentServiceId, Number(quantity));
      if (isReturnedActionError(added)) {
        toast.error(getErrorMessage(added));
        return;
      }
      await Promise.all([loadDetail(detail.service_id), refreshKits()]);
      setComponentServiceId('');
      setQuantity('1');
      toast.success(
        selectedComponentAlreadyExists
          ? t('kits.componentUpdated', { defaultValue: 'Component quantity updated.' })
          : t('kits.componentAdded', { defaultValue: 'Component added.' }),
      );
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setSavingComponent(false);
    }
  };

  const handleRemoveComponent = async (component: KitComponentDetail) => {
    if (!detail) return;
    try {
      const removed = await removeKitComponent(detail.service_id, component.component_service_id);
      if (isReturnedActionError(removed)) {
        toast.error(getErrorMessage(removed));
        return;
      }
      await Promise.all([loadDetail(detail.service_id), refreshKits()]);
      toast.success(t('kits.componentRemoved', { defaultValue: 'Component removed.' }));
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setPendingRemove(null);
    }
  };

  const renderBuildable = (kit: Pick<KitSummary, 'buildable_quantity' | 'stocked_component_count'>) => {
    if (kit.stocked_component_count === 0 || kit.buildable_quantity === null) {
      return t('kits.stock.noStockLimit', { defaultValue: 'No stock limit' });
    }
    return String(kit.buildable_quantity);
  };

  const StatusBadge = ({ status }: { status: KitStatus }) => {
    const config = statusCopy(status);
    return <Badge variant={config.variant} size="sm">{config.label}</Badge>;
  };

  return (
    <ListPage edge="shell" id="kits-page">
      <ListPageHeading
        title={t('kits.title', { defaultValue: 'Inventory kits' })}
        summary={
          <span className="flex flex-wrap gap-toolbar">
            <span>{t('kits.summary.total', { defaultValue: '{{count}} kits', count: kits.length })}</span>
            <span>{t('kits.summary.ready', { defaultValue: '{{count}} ready', count: readyCount })}</span>
            <span>{t('kits.summary.attention', { defaultValue: '{{count}} need attention', count: attentionCount })}</span>
          </span>
        }
        actions={
          <Button id="kits-create-kit-button" onClick={openCreateDialog}>
            <PackagePlus className="mr-2 h-4 w-4" />
            {t('kits.actions.createKit', { defaultValue: 'Create kit' })}
          </Button>
        }
      />

      <div className="grid gap-4 xl:grid-cols-[minmax(360px,0.9fr)_minmax(0,1.5fr)]">
        <section className="min-w-0 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]" aria-label={t('kits.list.label', { defaultValue: 'Kit list' })}>
          <div className="border-b border-[rgb(var(--color-border-100))] px-list-x py-list-y">
            <div className="flex items-center gap-toolbar">
              <div className="relative min-w-0 flex-1">
                <SearchInput
                  id="kits-search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onClear={() => setSearch('')}
                  placeholder={t('kits.searchPlaceholder', { defaultValue: 'Search kits or SKUs' })}
                  className="w-full text-sm"
                />
              </div>
              <CustomSelect
                id="kits-status-filter"
                value={statusFilter}
                onValueChange={(value) => setStatusFilter(value as StatusFilter)}
                options={[
                  { value: 'all', label: t('kits.filters.all', { defaultValue: 'All' }) },
                  { value: 'ready', label: t('kits.status.ready', { defaultValue: 'Ready' }) },
                  { value: 'no_bom', label: t('kits.status.noBom', { defaultValue: 'No BOM' }) },
                  { value: 'low_stock', label: t('kits.status.lowStock', { defaultValue: 'Low stock' }) },
                  { value: 'incomplete', label: t('kits.status.incomplete', { defaultValue: 'Incomplete' }) },
                ]}
                className="w-36"
              />
            </div>
          </div>

          <div className="divide-y divide-[rgb(var(--color-border-100))]" id="kits-list">
            {kits.length === 0 ? (
              <div className="p-card text-center">
                <Boxes className="mx-auto h-8 w-8 text-[rgb(var(--color-text-300))]" />
                <p className="mt-head text-sm font-medium text-[rgb(var(--color-text-800))]">
                  {t('kits.empty.title', { defaultValue: 'No inventory kits yet' })}
                </p>
                <p className="mt-label text-sm text-[rgb(var(--color-text-500))]">
                  {t('kits.empty.body', { defaultValue: 'Create a sellable kit, then add its bill of materials.' })}
                </p>
                <Button id="kits-empty-create-button" className="mt-block" onClick={openCreateDialog}>
                  {t('kits.actions.createKit', { defaultValue: 'Create kit' })}
                </Button>
              </div>
            ) : visibleKits.length === 0 ? (
              <div className="p-card text-center text-sm text-[rgb(var(--color-text-500))]">
                {t('kits.empty.noResults', { defaultValue: 'No kits match those filters.' })}
              </div>
            ) : (
              visibleKits.map((kit) => (
                <button
                  key={kit.service_id}
                  id={`kit-row-${kit.service_id}`}
                  type="button"
                  onClick={() => setSelectedKitId(kit.service_id)}
                  className={`w-full p-card text-left transition-colors hover:bg-[rgb(var(--color-primary-50))] ${
                    selectedKitId === kit.service_id ? 'bg-[rgb(var(--color-primary-50))]' : ''
                  }`}
                >
                  <div className="flex min-w-0 items-start gap-block">
                    <div className="chip-primary mt-0.5 rounded-md p-2">
                      <Boxes className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-toolbar">
                        <span className="truncate text-sm font-semibold text-[rgb(var(--color-text-900))]">{kit.service_name}</span>
                        <StatusBadge status={kit.status} />
                      </div>
                      <div className="mt-label flex flex-wrap gap-x-block gap-y-label text-xs text-[rgb(var(--color-text-500))]">
                        <span className="font-mono">{kit.sku || t('common.emptyValue', { defaultValue: '—' })}</span>
                        <span>{kit.kit_pricing_mode === 'fixed' ? t('kits.pricing.fixed', { defaultValue: 'Fixed price' }) : t('kits.pricing.sum', { defaultValue: 'Sum of component prices' })}</span>
                      </div>
                      <div className="mt-head grid grid-cols-2 gap-toolbar text-xs">
                        <span className="rounded-md bg-[rgb(var(--color-border-50))] px-2 py-1 text-[rgb(var(--color-text-600))]">
                          {t('kits.stock.canBuildLabel', { defaultValue: 'Can build' })}: <strong className="text-[rgb(var(--color-text-900))]">{renderBuildable(kit)}</strong>
                        </span>
                        <span className="rounded-md bg-[rgb(var(--color-border-50))] px-2 py-1 text-[rgb(var(--color-text-600))]">
                          {t('kits.bom.componentCount', { defaultValue: '{{count}} components', count: kit.component_count })}
                        </span>
                      </div>
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        </section>

        <section className="min-w-0 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]" id="kit-detail">
          {!selectedKitId ? (
            <div className="p-card text-center text-sm text-[rgb(var(--color-text-500))]">
              {t('kits.detail.pickKit', { defaultValue: 'Select a kit to manage its bill of materials.' })}
            </div>
          ) : detailLoading ? (
            <div className="space-y-head p-card">
              <div className="h-16 animate-pulse rounded-md bg-[rgb(var(--color-border-100))]" />
              <div className="h-24 animate-pulse rounded-md bg-[rgb(var(--color-border-100))]" />
              <div className="h-32 animate-pulse rounded-md bg-[rgb(var(--color-border-100))]" />
            </div>
          ) : detailError ? (
            <div className="p-card">
              <Alert variant="destructive">
                <AlertTitle>{t('kits.detail.loadFailedTitle', { defaultValue: 'Could not load this kit' })}</AlertTitle>
                <AlertDescription className="space-y-head">
                  <p>{detailError}</p>
                  <Button id="kits-detail-retry-button" variant="outline" size="sm" onClick={() => selectedKitId && loadDetail(selectedKitId)}>
                    <RefreshCw className="mr-2 h-4 w-4" />
                    {t('common.retry', { defaultValue: 'Retry' })}
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          ) : detail ? (
            <div className="space-y-block p-card">
              <div className="flex flex-col gap-block border-b border-[rgb(var(--color-border-100))] pb-block lg:flex-row lg:items-start lg:justify-between">
                <div className="min-w-0">
                  <div className="flex min-w-0 flex-wrap items-center gap-toolbar">
                    <h2 className="truncate text-base font-semibold text-[rgb(var(--color-text-900))]">{detail.service_name}</h2>
                    <StatusBadge status={detail.status} />
                  </div>
                  <div className="mt-label flex flex-wrap gap-x-block gap-y-label text-xs text-[rgb(var(--color-text-500))]">
                    <span>{t('kits.fields.sku', { defaultValue: 'SKU' })}: <span className="font-mono">{detail.sku || t('common.emptyValue', { defaultValue: '—' })}</span></span>
                    <span>{t('kits.fields.unit', { defaultValue: 'Unit' })}: {detail.unit_of_measure || t('kits.fields.defaultUnit', { defaultValue: 'Kit' })}</span>
                    <span>{t('kits.usage.usedOnSalesOrders', { defaultValue: 'Used on sales orders' })}: {detail.sales_order_count}</span>
                  </div>
                </div>
                <div className="flex flex-wrap gap-toolbar">
                  {pricingDirty ? (
                    <Button id="kit-create-sales-order-link" variant="default" size="sm" disabled>
                      <ShoppingCart className="mr-2 h-4 w-4" />
                      {t('kits.actions.createSalesOrder', { defaultValue: 'Create sales order' })}
                    </Button>
                  ) : (
                    <Button id="kit-create-sales-order-link" variant="default" size="sm" asChild>
                      <Link href={`/msp/inventory/sales-orders?create=1&service_id=${encodeURIComponent(detail.service_id)}`}>
                        <ShoppingCart className="mr-2 h-4 w-4" />
                        {t('kits.actions.createSalesOrder', { defaultValue: 'Create sales order' })}
                      </Link>
                    </Button>
                  )}
                  {detail.sales_order_count > 0 && (
                    <Button id="kit-view-sales-orders-link" variant="outline" size="sm" asChild>
                      <Link href={`/msp/inventory/sales-orders?service_id=${encodeURIComponent(detail.service_id)}`}>
                        {t('kits.actions.viewSalesOrders', { defaultValue: 'View sales orders' })}
                      </Link>
                    </Button>
                  )}
                  <Button id="kit-product-settings-link" variant="outline" size="sm" asChild>
                    <Link href="/msp/billing?tab=products">
                      <ExternalLink className="mr-2 h-4 w-4" />
                      {t('kits.actions.productSettings', { defaultValue: 'Open product settings' })}
                    </Link>
                  </Button>
                </div>
              </div>

              <div className="grid gap-block md:grid-cols-4">
                <Metric label={t('kits.stock.canBuildLabel', { defaultValue: 'Can build' })} value={renderBuildable(detail)} />
                <Metric label={t('kits.bom.componentCountShort', { defaultValue: 'Components' })} value={String(detail.component_count)} />
                <Metric
                  label={detail.kit_pricing_mode === 'sum'
                    ? t('kits.pricing.calculatedPrice', { defaultValue: 'Calculated kit price' })
                    : t('kits.pricing.kitPrice', { defaultValue: 'Kit price' })}
                  value={detail.kit_pricing_mode === 'sum' && detail.component_count === 0 ? '—' : money(detail.computed_price)}
                />
                <Metric
                  label={t('kits.pricing.grossMargin', { defaultValue: 'Gross margin' })}
                  value={detail.margin_percent === null ? '—' : `${(detail.margin_percent * 100).toFixed(1)}%`}
                />
              </div>

              <Panel title={t('kits.bom.title', { defaultValue: 'Bill of materials' })} icon={<Boxes className="h-4 w-4" />}>
                <div className="space-y-block">
                  {detail.components.length === 0 && (
                    <Alert variant="warning" id="kit-empty-bom-warning">
                      <AlertTitle>{t('kits.bom.emptyTitle', { defaultValue: 'Add at least one BOM component' })}</AlertTitle>
                      <AlertDescription>
                        {t('kits.bom.emptyBody', { defaultValue: 'Componentless kits cannot be used on sales orders because there is nothing to allocate or fulfill.' })}
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="grid gap-toolbar lg:grid-cols-[minmax(0,1fr)_120px_auto] lg:items-end" id="kit-add-component-row">
                    <CustomSelect
                      id="kit-component-service"
                      label={t('kits.fields.component', { defaultValue: 'Component' })}
                      required
                      value={componentServiceId}
                      placeholder={t('kits.fields.componentPlaceholder', { defaultValue: 'Select a product…' })}
                      options={candidates.map((candidate) => ({
                        value: candidate.service_id,
                        label: candidate.service_name,
                        dropdownHint: [
                          candidate.sku ? candidate.sku : t('common.emptyValue', { defaultValue: '—' }),
                          candidate.track_stock ? `${t('kits.stock.available', { defaultValue: 'Available' })} ${candidate.available}` : t('kits.stock.nonStocked', { defaultValue: 'Non-stocked' }),
                        ].join(' · '),
                      }))}
                      onValueChange={setComponentServiceId}
                    />
                    <NumericInput
                      id="kit-component-quantity"
                      label={t('kits.bom.qtyPerKit', { defaultValue: 'Qty per kit' })}
                      required
                      maxDecimals={0}
                      min={1}
                      value={textToNumber(quantity)}
                      onChange={(value) => setQuantity(numberToText(value))}
                    />
                    <Button id="kit-add-component-button" onClick={handleAddComponent} disabled={savingComponent || !detail}>
                      {savingComponent
                        ? t('common:actions.saving')
                        : selectedComponentAlreadyExists
                          ? t('kits.actions.updateQuantity', { defaultValue: 'Update quantity' })
                          : t('kits.actions.addComponent', { defaultValue: 'Add component' })}
                    </Button>
                  </div>

                  {detail.components.length > 0 && (
                    <div className="overflow-hidden rounded-md border border-[rgb(var(--color-border-100))]" id="kit-components-table">
                      <div className="hidden grid-cols-[minmax(0,1.4fr)_80px_80px_100px_100px_130px_80px] gap-toolbar border-b border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-border-50))] px-block py-head text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-500))] md:grid">
                        <span>{t('kits.columns.component', { defaultValue: 'Component' })}</span>
                        <span>{t('kits.bom.qtyPerKit', { defaultValue: 'Qty per kit' })}</span>
                        <span>{t('kits.stock.available', { defaultValue: 'Available' })}</span>
                        <span>{t('kits.pricing.unitCost', { defaultValue: 'Unit cost' })}</span>
                        <span>{t('kits.pricing.extCost', { defaultValue: 'Ext. cost' })}</span>
                        <span>{t('kits.pricing.sellingPrice', { defaultValue: 'Selling price' })}</span>
                        <span className="text-right">{t('common.actions', { defaultValue: 'Actions' })}</span>
                      </div>
                      <div className="divide-y divide-[rgb(var(--color-border-100))]">
                        {detail.components.map((component) => (
                          <div key={component.component_service_id} className="grid grid-cols-2 gap-block px-block py-head text-sm md:grid-cols-[minmax(0,1.4fr)_80px_80px_100px_100px_130px_80px] md:items-center md:gap-toolbar md:py-head">
                            <div className="col-span-2 min-w-0 md:col-span-1">
                              <p className="truncate font-medium text-[rgb(var(--color-text-800))]">{component.service_name}</p>
                              <div className="mt-label flex flex-wrap gap-label text-xs text-[rgb(var(--color-text-500))]">
                                <span className="font-mono">{component.sku || t('common.emptyValue', { defaultValue: '—' })}</span>
                                <Badge variant={component.track_stock ? 'info' : 'default-muted'} size="sm">
                                  {component.track_stock ? t('kits.stock.stocked', { defaultValue: 'Stocked' }) : t('kits.stock.nonStocked', { defaultValue: 'Non-stocked' })}
                                </Badge>
                                {component.is_serialized && <Badge variant="secondary" size="sm">{t('kits.stock.serialized', { defaultValue: 'Serialized' })}</Badge>}
                              </div>
                            </div>
                            <div>
                              <span className="mb-label block text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] md:hidden">{t('kits.bom.qtyPerKit', { defaultValue: 'Qty per kit' })}</span>
                              <span className="font-mono text-[rgb(var(--color-text-800))]">{component.quantity}</span>
                            </div>
                            <div>
                              <span className="mb-label block text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] md:hidden">{t('kits.stock.available', { defaultValue: 'Available' })}</span>
                              <span className="font-mono text-[rgb(var(--color-text-800))]">{component.track_stock ? component.available : t('kits.stock.noStockLimitShort', { defaultValue: 'n/a' })}</span>
                            </div>
                            <div>
                              <span className="mb-label block text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] md:hidden">{t('kits.pricing.unitCost', { defaultValue: 'Unit cost' })}</span>
                              <span className="font-mono text-[rgb(var(--color-text-800))]">{component.unit_cost === null ? '—' : money(component.unit_cost)}</span>
                            </div>
                            <div>
                              <span className="mb-label block text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] md:hidden">{t('kits.pricing.extCost', { defaultValue: 'Ext. cost' })}</span>
                              <span className="font-mono text-[rgb(var(--color-text-800))]">{component.extended_cost === null ? '—' : money(component.extended_cost)}</span>
                            </div>
                            <div>
                              <span className="mb-label block text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] md:hidden">{t('kits.pricing.sellingPrice', { defaultValue: 'Selling price' })}</span>
                              <span className="block font-mono text-[rgb(var(--color-text-800))]">{money(component.default_rate)} {t('kits.pricing.each', { defaultValue: 'each' })}</span>
                              <span className="block text-xs text-[rgb(var(--color-text-500))]">{money(component.extended_price)} {t('kits.pricing.extended', { defaultValue: 'extended' })}</span>
                            </div>
                            <div className="col-span-2 text-right md:col-span-1">
                              <Button id={`remove-component-${component.component_service_id}`} variant="ghost" size="sm" onClick={() => setPendingRemove(component)}>
                                {t('common.remove', { defaultValue: 'Remove' })}
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </Panel>

              <div className="grid gap-block lg:grid-cols-2">
                <Panel title={t('kits.pricing.title', { defaultValue: 'Pricing and margin' })} icon={<DollarSign className="h-4 w-4" />}>
                  <div className="space-y-head">
                    <CustomSelect
                      id="kit-pricing-mode"
                      label={t('kits.pricing.mode', { defaultValue: 'Pricing mode' })}
                      value={pricingMode}
                      onValueChange={(value) => setPricingMode(value as 'sum' | 'fixed')}
                      options={[
                        { value: 'sum', label: t('kits.pricing.sum', { defaultValue: 'Sum of component prices' }) },
                        { value: 'fixed', label: t('kits.pricing.fixed', { defaultValue: 'Fixed price' }) },
                      ]}
                    />
                    {pricingMode === 'sum' ? (
                      <div className="rounded-md border border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-border-50))] p-tile">
                        <div className="flex items-baseline justify-between gap-block">
                          <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">
                            {t('kits.pricing.calculatedPrice', { defaultValue: 'Calculated kit price' })}
                          </span>
                          <span className="font-mono text-base font-semibold text-[rgb(var(--color-text-900))]">
                            {detail.component_count === 0 ? '—' : money(detail.computed_price)}
                          </span>
                        </div>
                        <p className="mt-label text-xs text-[rgb(var(--color-text-500))]">
                          {detail.component_count === 0
                            ? t('kits.pricing.addComponentsToCalculate', { defaultValue: 'Add components to calculate a price.' })
                            : t('kits.pricing.calculatedBasis', { defaultValue: 'Component selling prices × quantity' })}
                        </p>
                      </div>
                    ) : (
                      <CurrencyInput
                        id="kit-fixed-price"
                        label={t('kits.pricing.kitPriceWithCurrency', { defaultValue: 'Kit price ({{currency}})', currency })}
                        required
                        currencyCode={currency}
                        min={0}
                        value={textToNumber(fixedPriceInput)}
                        onChange={(value) => setFixedPriceInput(numberToText(value))}
                      />
                    )}
                    <div className="rounded-md bg-[rgb(var(--color-border-50))] p-tile text-sm">
                      <div className="flex justify-between gap-block">
                        <span className="text-[rgb(var(--color-text-500))]">{t('kits.pricing.componentCost', { defaultValue: 'Component cost' })}</span>
                        <span className="font-mono text-[rgb(var(--color-text-800))]">{detail.component_cost === null ? '—' : money(detail.component_cost)}</span>
                      </div>
                      <div className="mt-label flex justify-between gap-block">
                        <span className="text-[rgb(var(--color-text-500))]">{t('kits.pricing.grossProfit', { defaultValue: 'Gross profit' })}</span>
                        <span className="font-mono text-[rgb(var(--color-text-800))]">{draftGrossProfit === null ? '—' : money(draftGrossProfit)}</span>
                      </div>
                      <div className="mt-label flex justify-between gap-block">
                        <span className="text-[rgb(var(--color-text-500))]">{t('kits.pricing.grossMargin', { defaultValue: 'Gross margin' })}</span>
                        <span className="font-mono text-[rgb(var(--color-text-800))]">
                          {draftGrossMargin === null ? '—' : `${(draftGrossMargin * 100).toFixed(1)}%`}
                        </span>
                      </div>
                    </div>
                    {detail.component_cost === null && detail.component_count > 0 && (
                      <p className="text-xs text-[rgb(var(--color-accent-600))]">
                        {t('kits.pricing.marginUnavailable', { defaultValue: 'Add component costs in the kit currency to calculate margin.' })}
                      </p>
                    )}
                    {pricingDirty && (
                      <p className="text-xs text-[rgb(var(--color-accent-600))]">
                        {t('kits.pricing.unsaved', { defaultValue: 'Save pricing before creating a sales order.' })}
                      </p>
                    )}
                    <Button id="kit-save-pricing-button" onClick={handleSavePricing} disabled={savingPricing || !pricingDirty}>
                      {savingPricing ? t('common:actions.saving') : t('kits.pricing.save', { defaultValue: 'Save pricing' })}
                    </Button>
                  </div>
                </Panel>

                <Panel title={t('kits.stock.title', { defaultValue: 'Stock readiness' })} icon={<CheckCircle2 className="h-4 w-4" />}>
                  <div className="space-y-head text-sm">
                    <div className="flex justify-between gap-block">
                      <span className="text-[rgb(var(--color-text-500))]">{t('kits.stock.canBuildLabel', { defaultValue: 'Can build' })}</span>
                      <span className="font-mono font-medium text-[rgb(var(--color-text-900))]">{renderBuildable(detail)}</span>
                    </div>
                    <div className="flex justify-between gap-block">
                      <span className="text-[rgb(var(--color-text-500))]">{t('kits.stock.stockedComponents', { defaultValue: 'Stocked components' })}</span>
                      <span className="font-mono text-[rgb(var(--color-text-800))]">{detail.stocked_component_count}</span>
                    </div>
                    <div className="flex justify-between gap-block">
                      <span className="text-[rgb(var(--color-text-500))]">{t('kits.stock.shortComponents', { defaultValue: 'Short components' })}</span>
                      <span className="font-mono text-[rgb(var(--color-text-800))]">{detail.short_component_count}</span>
                    </div>
                    {detail.short_component_count > 0 && (
                      <Alert variant="warning">
                        <AlertDescription>
                          {t('kits.stock.shortWarning', { defaultValue: 'At least one stocked component cannot cover one complete kit from available stock.' })}
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                </Panel>
              </div>

              <Panel title={t('kits.salesOrder.title', { defaultValue: 'Sales-order behavior' })} icon={<ShoppingCart className="h-4 w-4" />}>
                <div className="grid gap-block text-sm lg:grid-cols-3">
                  <BehaviorFact label={t('kits.salesOrder.parentLine', { defaultValue: 'Parent kit line' })} value={t('kits.salesOrder.parentLineValue', { defaultValue: 'Priced at {{price}}', price: draftKitPrice === null ? '—' : money(draftKitPrice) })} />
                  <BehaviorFact label={t('kits.salesOrder.componentLines', { defaultValue: 'Component lines' })} value={t('kits.salesOrder.componentLinesValue', { defaultValue: 'Explode as child lines' })} />
                  <BehaviorFact label={t('kits.salesOrder.stockEffect', { defaultValue: 'Stock effect' })} value={t('kits.salesOrder.stockEffectValue', { defaultValue: 'Components allocate and fulfill stock' })} />
                </div>
                {detail.components.length > 0 && (
                  <div className="mt-head rounded-md border border-[rgb(var(--color-border-100))] p-tile">
                    <div className="flex flex-wrap items-end justify-between gap-block">
                      <p className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">
                        {t('kits.salesOrder.preview', { defaultValue: 'Sales-order preview' })}
                      </p>
                      <div className="w-28">
                        <NumericInput
                          id="kit-sales-order-preview-quantity"
                          label={t('kits.salesOrder.previewQuantity', { defaultValue: 'Kit quantity' })}
                          maxDecimals={0}
                          min={1}
                          value={textToNumber(previewQuantity)}
                          onChange={(value) => setPreviewQuantity(numberToText(value))}
                        />
                      </div>
                    </div>
                    {previewQuantityValue === null && (
                      <p className="mt-label text-xs text-[rgb(var(--color-accent-600))]">
                        {t('kits.salesOrder.previewQuantityInvalid', { defaultValue: 'Enter a positive whole number.' })}
                      </p>
                    )}
                    <ul className="mt-head space-y-label text-sm">
                      <li className="flex justify-between gap-block">
                        <span className="truncate text-[rgb(var(--color-text-700))]">
                          {previewQuantityValue === null ? '—' : previewQuantityValue} × {detail.service_name}
                        </span>
                        <span className="font-mono text-[rgb(var(--color-text-900))]">
                          {draftKitPrice === null || previewQuantityValue === null ? '—' : money(draftKitPrice * previewQuantityValue)}
                        </span>
                      </li>
                      {detail.components.map((component) => (
                        <li key={component.component_service_id} className="flex justify-between gap-block text-[rgb(var(--color-text-500))]">
                          <span className="truncate">
                            {previewQuantityValue === null ? '—' : component.quantity * previewQuantityValue} × {component.service_name}
                          </span>
                          <span className="font-mono">{money(0)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </Panel>
            </div>
          ) : null}
        </section>
      </div>

      <Dialog
        id="kit-create-dialog"
        isOpen={createOpen}
        onClose={closeCreateDialog}
        title={t('kits.create.title', { defaultValue: 'Create kit' })}
        footer={(
          <div className="flex justify-end gap-2">
            <Button id="kit-create-cancel" variant="outline" onClick={closeCreateDialog}>
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button id="kit-create-submit" onClick={handleCreate} disabled={creating || serviceTypes.length === 0}>
              {creating ? t('common:actions.saving') : t('kits.actions.createKit', { defaultValue: 'Create kit' })}
            </Button>
          </div>
        )}
      >
        <div className="space-y-4">
          {createError && (
            <Alert variant="destructive">
              <AlertDescription>{createError}</AlertDescription>
            </Alert>
          )}
          {serviceTypes.length === 0 && (
            <Alert variant="warning">
              <AlertDescription>
                {t('kits.create.noServiceTypes', { defaultValue: 'Create a product type in Billing before creating a kit.' })}
              </AlertDescription>
            </Alert>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            <Input
              id="kit-create-name"
              label={t('kits.create.fields.name', { defaultValue: 'Kit name' })}
              value={createDraft.service_name}
              onChange={(event) => setCreateDraft((prev) => ({ ...prev, service_name: event.target.value }))}
              required
            />
            <Input
              id="kit-create-sku"
              label={t('kits.fields.sku', { defaultValue: 'SKU' })}
              value={createDraft.sku}
              onChange={(event) => setCreateDraft((prev) => ({ ...prev, sku: event.target.value }))}
            />
            <CustomSelect
              id="kit-create-product-type"
              label={t('kits.create.fields.productType', { defaultValue: 'Product type' })}
              value={createDraft.custom_service_type_id}
              onValueChange={(value) => setCreateDraft((prev) => ({ ...prev, custom_service_type_id: value }))}
              options={serviceTypes.map((type) => ({ value: type.id, label: type.name }))}
              required
            />
            <div>
              <label className="mb-1 block text-sm font-medium">{t('kits.fields.unit', { defaultValue: 'Unit' })}</label>
              <UnitOfMeasureInput
                id="kit-create-unit-of-measure"
                value={{ code: createDraft.unit_code, label: createDraft.unit_of_measure }}
                onChange={(value: UnitSelection) => setCreateDraft((prev) => ({ ...prev, unit_of_measure: value.label, unit_code: value.code }))}
                serviceType="Product"
                loadCustomUnits={listKitTenantUnits}
                registerCustomUnit={registerKitTenantUnit}
              />
            </div>
            <Input
              id="kit-create-currency"
              label={t('kits.pricing.currency', { defaultValue: 'Currency' })}
              value={createDraft.currency_code}
              maxLength={3}
              onChange={(event) => setCreateDraft((prev) => ({ ...prev, currency_code: event.target.value.toUpperCase() }))}
            />
            <CustomSelect
              id="kit-create-pricing-mode"
              label={t('kits.pricing.mode', { defaultValue: 'Pricing mode' })}
              value={createDraft.kit_pricing_mode}
              onValueChange={(value) => setCreateDraft((prev) => ({ ...prev, kit_pricing_mode: value as 'sum' | 'fixed' }))}
              options={[
                { value: 'sum', label: t('kits.pricing.sum', { defaultValue: 'Sum of component prices' }) },
                { value: 'fixed', label: t('kits.pricing.fixed', { defaultValue: 'Fixed price' }) },
              ]}
            />
            {createDraft.kit_pricing_mode === 'fixed' ? (
              <CurrencyInput
                id="kit-create-fixed-price"
                label={t('kits.pricing.kitPriceWithCurrency', { defaultValue: 'Kit price ({{currency}})', currency: createDraft.currency_code || 'USD' })}
                required
                currencyCode={createDraft.currency_code || 'USD'}
                min={0}
                value={textToNumber(createDraft.fixed_price)}
                onChange={(value) => setCreateDraft((prev) => ({ ...prev, fixed_price: numberToText(value) }))}
              />
            ) : (
              <div className="rounded-md bg-[rgb(var(--color-border-50))] p-3 text-sm text-[rgb(var(--color-text-600))]">
                {t('kits.pricing.createSumHint', { defaultValue: 'Price will be calculated after components are added.' })}
              </div>
            )}
          </div>
        </div>
      </Dialog>

      <ConfirmationDialog
        id="kit-remove-component-confirm"
        isOpen={pendingRemove !== null}
        onClose={() => setPendingRemove(null)}
        onConfirm={() => {
          if (pendingRemove) return handleRemoveComponent(pendingRemove);
        }}
        title={t('kits.removeTitle', { defaultValue: 'Remove component' })}
        message={
          pendingRemove
            ? t('kits.removeConfirm', { defaultValue: 'Remove {{name}} from this kit?', name: pendingRemove.service_name })
            : ''
        }
        confirmLabel={t('common.remove', { defaultValue: 'Remove' })}
      />
    </ListPage>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-border-50))] p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">{label}</p>
      <p className="mt-1 truncate font-mono text-base font-semibold text-[rgb(var(--color-text-900))]">{value}</p>
    </div>
  );
}

function Panel({ title, icon, children }: { title: string; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-[rgb(var(--color-border-200))] p-4">
      <div className="mb-3 flex items-center gap-2">
        <span className="text-[rgb(var(--color-primary-500))]">{icon}</span>
        <h3 className="text-sm font-semibold text-[rgb(var(--color-text-800))]">{title}</h3>
      </div>
      {children}
    </section>
  );
}

function BehaviorFact({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-[rgb(var(--color-border-50))] p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">{label}</p>
      <p className="mt-1 text-sm font-medium text-[rgb(var(--color-text-800))]">{value}</p>
    </div>
  );
}
