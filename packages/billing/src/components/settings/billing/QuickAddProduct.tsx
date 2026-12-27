'use client';

import { useCatalogRateNotifier } from '@alga-psa/ui/lib/catalogRateNotifications';


import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
import React, { useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '../../../lib/catalog/marketplaceFlag';

const ProductMarketplacePanel = dynamic(
  () =>
    import('@product/billing/entry').then(
      (mod) =>
        (
          mod as unknown as {
            ProductMarketplacePanel: React.ComponentType<{
              serviceId: string;
              onCatalogPriceApplied?: () => void;
            }>;
          }
        ).ProductMarketplacePanel
    ),
  { ssr: false }
);
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { EditableServiceTypeSelect } from '@alga-psa/ui/components/EditableServiceTypeSelect';
import {
  createServiceWithPricing,
  updateServicePricing,
  getServiceTypesForSelection,
  createServiceTypeInline,
  updateServiceTypeInline,
  deleteServiceTypeInline,
} from '@alga-psa/billing/actions/serviceActions';
import { getDefaultBillingSettings } from '@alga-psa/billing/actions/billingSettingsActions';
import { getTaxRates } from '@alga-psa/billing/actions/taxRateActions';
import { getTenantTaxSettings } from '@alga-psa/billing/actions/taxSettingsActions';
import {
  INHERIT_TAX_RATE_VALUE,
  NON_TAXABLE_VALUE,
  fromTaxRateSelectionValue,
  toTaxRateCreateField,
  toTaxRateSelectionValue,
} from './catalogTaxSelection';
import { ProductDocumentsSection } from './ProductDocumentsSection';
import {
  getProductInventorySettings,
  enableInventory,
  updateInventorySettings,
  setProductSerialized,
  setProductKit,
} from '@alga-psa/inventory/actions/productInventorySettingsActions';
import { listVendorProducts } from '@alga-psa/inventory/actions/vendorProductActions';
import toast from 'react-hot-toast';
import { ITaxRate } from '@alga-psa/types';
import { IService, IServiceCategory, KitPricingMode, PRODUCT_ASSET_ROLES, type ProductAssetRole } from '@alga-psa/types';
import { CURRENCY_OPTIONS, getCurrencySymbol } from '@alga-psa/core';
import {
  minorUnitsToRateText,
  rateTextToMinorUnits,
  rescaleRateToCurrency,
} from '@alga-psa/billing/lib/currency/rateInput';
import { getServiceCategories } from '@alga-psa/billing/actions/categoryActions';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { UnitOfMeasureInput, type UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import { BuiltinAssetSpecFields, useBuiltinAssetTypeOptions } from '@alga-psa/ui/components/BuiltinAssetSpecFields';
import { BUILTIN_ASSET_SPEC_FIELDS, normalizeAssetSpecValues, type AssetSpecValues } from '@alga-psa/core/builtinAssetSpecs';

const LICENSE_TERM_OPTION_VALUES = ['monthly', 'annual', 'perpetual'] as const;
const BILLING_METHOD_OPTION_VALUES = ['usage'] as const;

type ReturnedActionError = ActionMessageError | ActionPermissionError;

function isReturnedActionError(value: unknown): value is ReturnedActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

type PriceDraft = { currency_code: string; rate: number };

interface QuickAddProductProps {
  isOpen: boolean;
  onClose: () => void;
  onProductAdded: () => void;
  /** If provided, the dialog will be in edit mode */
  product?: IService | null;
}

export function QuickAddProduct({ isOpen, onClose, onProductAdded, product }: QuickAddProductProps) {
  const notifyRates = useCatalogRateNotifier();
  const { t } = useTranslation('msp/billing-settings');
  // S41 / F064: the Requestable toggle only exists with `asset-checkout` on.
  const assetCheckoutFlagState = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutEnabled = !assetCheckoutFlagState.loading && assetCheckoutFlagState.enabled;
  const marketplaceSubscriptionsFlagState = useFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { defaultValue: false });
  const marketplaceSubscriptionsEnabled =
    !marketplaceSubscriptionsFlagState.loading &&
    !marketplaceSubscriptionsFlagState.error &&
    Boolean(marketplaceSubscriptionsFlagState.enabled);
  const defaultAssetTypeOptions = useBuiltinAssetTypeOptions();
  const { money } = useCurrencyFormat();
  const isEditMode = !!product;
  const [error, setError] = useState<string | null>(null);
  const [defaultCurrency, setDefaultCurrency] = useState('USD');

  useEffect(() => {
    getDefaultBillingSettings()
      .then((settings) => {
        const currency = settings.defaultCurrencyCode || 'USD';
        setDefaultCurrency(currency);
        setFormProduct((prev) => ({ ...prev, cost_currency: currency }));
        setFormPrices([{ currency_code: currency, rate: 0 }]);
      })
      .catch(() => {});
  }, []);

  const [taxRates, setTaxRates] = useState<ITaxRate[]>([]);
  const [defaultTaxRateLabel, setDefaultTaxRateLabel] = useState<string | null>(null);
  const [isLoadingTaxRates, setIsLoadingTaxRates] = useState(true);

  const [categories, setCategories] = useState<IServiceCategory[]>([]);
  const [isLoadingCategories, setIsLoadingCategories] = useState(true);

  const [allServiceTypes, setAllServiceTypes] = useState<
    { id: string; name: string; is_standard: boolean }[]
  >([]);

  const getInitialProductState = (): Partial<IService> => ({
    item_kind: 'product',
    is_active: true,
    billing_method: 'usage',
    unit_of_measure: 'Each',
    unit_code: 'C62',
    cost_currency: defaultCurrency,
    is_license: false,
    license_term: 'monthly',
    license_billing_cadence: 'monthly'
  });

  const [formProduct, setFormProduct] = useState<Partial<IService>>(getInitialProductState());
  const [formPrices, setFormPrices] = useState<PriceDraft[]>([{ currency_code: defaultCurrency, rate: 0 }]);
  const [priceInput, setPriceInput] = useState<string>('');
  const [costInput, setCostInput] = useState<string>('');

  // --- Inventory panel state (only meaningful for item_kind='product') ---
  type InvDraft = {
    is_serialized: boolean;
    is_kit: boolean;
    creates_asset_on_delivery: boolean;
    reorder_point: string;
    reorder_quantity: string;
    kit_pricing_mode: KitPricingMode;
    default_asset_type: string;
    default_asset_ownership: 'client' | 'msp';
    asset_role: ProductAssetRole;
    /** S41 / F064: offered on service-request Equipment fields (flag `asset-checkout`). */
    requestable: boolean;
    /** flat spec field map (os_type, model, ...) for the selected default asset type */
    default_asset_metadata: AssetSpecValues;
  };
  const defaultInvDraft = (): InvDraft => ({
    is_serialized: false,
    is_kit: false,
    creates_asset_on_delivery: false,
    reorder_point: '',
    reorder_quantity: '',
    kit_pricing_mode: 'sum',
    default_asset_type: '',
    default_asset_ownership: 'client',
    asset_role: 'none',
    requestable: false,
    default_asset_metadata: {},
  });
  const [invSectionOpen, setInvSectionOpen] = useState(false);
  const [trackInventory, setTrackInventory] = useState(false);
  // Whether a product_inventory_settings row already exists in the DB.
  const [inventoryEnabled, setInventoryEnabled] = useState(false);
  const [inv, setInv] = useState<InvDraft>(defaultInvDraft());
  const inventoryServiceId = product?.service_id;
  const reorderToNum = (v: string): number | null => (v.trim() === '' ? null : Number(v));
  const billingMethodOptions = useMemo(
    () =>
      BILLING_METHOD_OPTION_VALUES.map((value) => ({
        value,
        label: t('common.billingMethod.usage', { defaultValue: 'Usage' }),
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

  // Initialize form when product changes (edit mode) or dialog opens
  useEffect(() => {
    if (isOpen && product) {
      setFormProduct({ ...product });
      const hasPrices = Boolean(product.prices && product.prices.length > 0);
      // An unpriced product (e.g. created by a quote import) opens with an empty
      // price, never a prefilled 0 that Save would persist.
      const unpriced = !hasPrices && product.default_rate == null;
      const prices = hasPrices
        ? product.prices!.map((p) => ({ currency_code: p.currency_code, rate: p.rate }))
        : [{ currency_code: unpriced ? defaultCurrency : 'USD', rate: product.default_rate ?? 0 }];
      setFormPrices(prices);
      setPriceInput(unpriced ? '' : minorUnitsToRateText(prices[0].rate, prices[0].currency_code));
      setCostInput(product.cost != null
        ? minorUnitsToRateText(product.cost, product.cost_currency ?? defaultCurrency)
        : '');
    } else if (isOpen && !product) {
      setFormProduct(getInitialProductState());
      setFormPrices([{ currency_code: defaultCurrency, rate: 0 }]);
      setPriceInput('');
      setCostInput('');
    }
  }, [isOpen, product]);

  // Vendor price-list offers for this product (read-only view — F055).
  const [vendorOffers, setVendorOffers] = useState<any[]>([]);
  useEffect(() => {
    if (isOpen && product && (product.item_kind ?? 'product') === 'product') {
      listVendorProducts({ service_id: product.service_id })
        .then((offers) => {
          if (isReturnedActionError(offers)) {
            setVendorOffers([]);
            return;
          }
          setVendorOffers(offers);
        })
        .catch(() => setVendorOffers([])); // decoration only — never block the dialog
    } else {
      setVendorOffers([]);
    }
  }, [isOpen, product]);

  // Load current inventory settings when opening an existing product.
  useEffect(() => {
    if (isOpen && product && (product.item_kind ?? 'product') === 'product') {
      getProductInventorySettings(product.service_id)
        .then((s) => {
          if (isReturnedActionError(s)) {
            setError(getErrorMessage(s));
            setInventoryEnabled(false);
            setTrackInventory(false);
            setInv(defaultInvDraft());
            return;
          }
          if (s) {
            setInventoryEnabled(true);
            setTrackInventory(!!s.track_stock);
            setInv({
              is_serialized: !!s.is_serialized,
              is_kit: !!s.is_kit,
              creates_asset_on_delivery: !!s.creates_asset_on_delivery,
              reorder_point: s.reorder_point != null ? String(s.reorder_point) : '',
              reorder_quantity: s.reorder_quantity != null ? String(s.reorder_quantity) : '',
              kit_pricing_mode: s.kit_pricing_mode ?? 'sum',
              default_asset_type: s.default_asset_type ?? '',
              default_asset_ownership: s.default_asset_ownership ?? 'client',
              asset_role: s.asset_role ?? 'none',
              requestable: s.requestable === true,
              default_asset_metadata: normalizeAssetSpecValues(s.default_asset_type ?? '', s.default_asset_metadata),
            });
          } else {
            setInventoryEnabled(false);
            setTrackInventory(false);
            setInv(defaultInvDraft());
          }
        })
        .catch((e) => {
          handleError(e);
          setError(getErrorMessage(e));
        });
    } else if (isOpen && !product) {
      setInventoryEnabled(false);
      setTrackInventory(false);
      setInv(defaultInvDraft());
      setInvSectionOpen(false);
    }
  }, [isOpen, product]);

  const cleanSpecMetadata = (metadata: AssetSpecValues): AssetSpecValues | null => {
    const values = normalizeAssetSpecValues(inv.default_asset_type, metadata);
    return Object.keys(values).length > 0 ? values : null;
  };

  // Persist a partial inventory patch (edit mode, once a settings row exists).
  const persistInventoryPatch = (patch: Parameters<typeof updateInventorySettings>[1]) => {
    if (!isEditMode || !inventoryServiceId || !inventoryEnabled) return;
    updateInventorySettings(inventoryServiceId, patch)
      .then((result) => {
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
        }
      })
      .catch((e) => {
        toast.error(e?.message || t('quickAddProduct.inventory.settingsFailed', {
          defaultValue: 'Failed to update inventory settings',
        }));
      });
  };

  const persistSpecMetadata = (values: AssetSpecValues) => {
    try {
      persistInventoryPatch({ default_asset_metadata: cleanSpecMetadata(values) });
    } catch (cause) {
      handleError(cause);
      setError(getErrorMessage(cause));
    }
  };

  const handleTrackInventoryChange = async (checked: boolean) => {
    setTrackInventory(checked);
    if (!isEditMode || !inventoryServiceId) {
      // Create mode: settings are applied after the product is created (handleSubmit).
      return;
    }
    try {
      if (checked && !inventoryEnabled) {
        const result = await enableInventory(inventoryServiceId, {
          is_serialized: inv.is_serialized,
          is_kit: inv.is_kit,
          creates_asset_on_delivery: inv.creates_asset_on_delivery,
          reorder_point: reorderToNum(inv.reorder_point),
          reorder_quantity: reorderToNum(inv.reorder_quantity),
          asset_role: inv.asset_role,
          requestable: inv.requestable,
        });
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
          setTrackInventory(!checked);
          return;
        }
        setInventoryEnabled(true);
        toast.success(t('quickAddProduct.inventory.trackingEnabled', { defaultValue: 'Inventory tracking enabled' }));
      } else if (inventoryEnabled) {
        const result = await updateInventorySettings(inventoryServiceId, { track_stock: checked });
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
          setTrackInventory(!checked);
          return;
        }
      }
    } catch (e: any) {
      toast.error(e?.message || t('quickAddProduct.inventory.trackingFailed', {
        defaultValue: 'Failed to update inventory tracking',
      }));
      setTrackInventory(!checked);
    }
  };

  const handleSerializedChange = async (checked: boolean) => {
    setInv((prev) => ({ ...prev, is_serialized: checked }));
    if (isEditMode && inventoryServiceId && inventoryEnabled) {
      try {
        const result = await setProductSerialized(inventoryServiceId, checked);
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
          setInv((prev) => ({ ...prev, is_serialized: !checked }));
          return;
        }
      } catch (e: any) {
        toast.error(e?.message || t('quickAddProduct.inventory.serializationFailed', {
          defaultValue: 'Failed to update serialization',
        }));
        setInv((prev) => ({ ...prev, is_serialized: !checked }));
      }
    }
  };

  const handleKitChange = async (checked: boolean) => {
    setInv((prev) => ({ ...prev, is_kit: checked }));
    if (isEditMode && inventoryServiceId && inventoryEnabled) {
      try {
        const result = await setProductKit(inventoryServiceId, checked);
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
          setInv((prev) => ({ ...prev, is_kit: !checked }));
          return;
        }
      } catch (e: any) {
        toast.error(e?.message || t('quickAddProduct.inventory.kitFailed', {
          defaultValue: 'Failed to update kit flag',
        }));
        setInv((prev) => ({ ...prev, is_kit: !checked }));
      }
    }
  };

  const handleCreatesAssetChange = (checked: boolean) => {
    setInv((prev) => ({ ...prev, creates_asset_on_delivery: checked }));
    persistInventoryPatch({ creates_asset_on_delivery: checked });
  };

  const handleKitPricingChange = (mode: KitPricingMode) => {
    setInv((prev) => ({ ...prev, kit_pricing_mode: mode }));
    persistInventoryPatch({ kit_pricing_mode: mode });
  };

  // Products and Services draw from one shared Type taxonomy (service_types),
  // managed on the dedicated Service Types settings tab. The full list is
  // exposed to both forms — no billing_method filtering.
  const productServiceTypes = allServiceTypes;

  const fetchServiceTypes = async () => {
    const types = await getServiceTypesForSelection();
    if (isActionMessageError(types) || isActionPermissionError(types)) {
      setError(getErrorMessage(types));
      setAllServiceTypes([]);
      return;
    }
    setAllServiceTypes(types);
  };

  const fetchTaxRates = async () => {
    setIsLoadingTaxRates(true);
    try {
      const rates = await getTaxRates();
      if (isActionMessageError(rates) || isActionPermissionError(rates)) {
        setError(getErrorMessage(rates));
        setTaxRates([]);
        return;
      }
      setTaxRates(rates);
    } finally {
      setIsLoadingTaxRates(false);
    }
  };

  const fetchCategories = async () => {
    setIsLoadingCategories(true);
    try {
      const cats = await getServiceCategories();
      if (isActionMessageError(cats) || isActionPermissionError(cats)) {
        setError(getErrorMessage(cats));
        setCategories([]);
        return;
      }
      setCategories(cats);
    } finally {
      setIsLoadingCategories(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      fetchServiceTypes().catch((e) => console.error('[QuickAddProduct] Failed to fetch service types:', e));
      fetchTaxRates().catch((e) => console.error('[QuickAddProduct] Failed to fetch tax rates:', e));
      fetchCategories().catch((e) => console.error('[QuickAddProduct] Failed to fetch categories:', e));
      getTenantTaxSettings()
        .then((settings) => {
          if (isActionMessageError(settings) || isActionPermissionError(settings)) return;
          const rate = settings?.default_tax_rate;
          setDefaultTaxRateLabel(
            rate
              ? `${rate.description || rate.region_code} — ${Number(rate.tax_percentage).toFixed(2)}%`
              : null
          );
        })
        .catch(() => {});
    }
  }, [isOpen]);

  const formatTaxRateLabel = (rate: ITaxRate) => {
    const descriptionPart = rate.description || rate.region_code || t('common.notAvailable', { defaultValue: 'N/A' });
    const percentageValue = typeof rate.tax_percentage === 'string' ? parseFloat(rate.tax_percentage) : Number(rate.tax_percentage);
    const percentagePart = !Number.isNaN(percentageValue) ? percentageValue.toFixed(2) : '0.00';
    return `${descriptionPart} - ${percentagePart}%`;
  };

  const validatePrices = (prices: PriceDraft[]): string | null => {
    if (prices.length === 0) {
      return t('quickAddProduct.validation.priceRequired', {
        defaultValue: 'At least one price is required'
      });
    }

    const seen = new Set<string>();
    for (const price of prices) {
      const currency = (price.currency_code || '').trim().toUpperCase();
      if (!currency) {
        return t('quickAddProduct.validation.currencyRequired', {
          defaultValue: 'Currency is required for each price'
        });
      }
      if (seen.has(currency)) {
        return t('quickAddProduct.validation.currencyUnique', {
          defaultValue: 'Each currency can only be used once'
        });
      }
      seen.add(currency);

      if (!Number.isFinite(price.rate) || price.rate < 0) {
        return t('quickAddProduct.validation.pricesNonNegative', {
          defaultValue: 'Prices must be non-negative'
        });
      }
    }

    if (!prices.some((p) => p.rate > 0)) {
      return t('quickAddProduct.validation.nonZeroPriceRequired', {
        defaultValue: 'At least one non-zero price is required'
      });
    }

    return null;
  };

  const resetForm = () => {
    setFormProduct(getInitialProductState());
    setFormPrices([{ currency_code: defaultCurrency, rate: 0 }]);
    setPriceInput('');
    setCostInput('');
    setError(null);
    setInvSectionOpen(false);
    setTrackInventory(false);
    setInventoryEnabled(false);
    setInv(defaultInvDraft());
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  const handleSubmit = async () => {
    if (!formProduct.service_name?.trim()) {
      setError(t('quickAddProduct.validation.productNameRequired', {
        defaultValue: 'Product name is required'
      }));
      return;
    }
    if (!formProduct.custom_service_type_id) {
      setError(t('quickAddProduct.validation.serviceTypeRequired', {
        defaultValue: 'Service type is required'
      }));
      return;
    }
    const priceError = validatePrices(formPrices);
    if (priceError) {
      setError(priceError);
      return;
    }

    try {
      const primary = formPrices[0];

      if (isEditMode && product) {
        // Update existing product
        const result = await updateServicePricing(product.service_id, {
          ...formProduct,
          item_kind: 'product',
        }, formPrices);
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
          return;
        }
        if (isActionMessageError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        notifyRates(product.service_id);
      } else {
        // Create new product
        // One transaction: a failed price write cannot leave a product with no prices.
        const created = await createServiceWithPricing({
          service_name: formProduct.service_name!.trim(),
          custom_service_type_id: formProduct.custom_service_type_id!,
          billing_method: (formProduct.billing_method || 'usage') as any,
          default_rate: primary.rate,
          unit_of_measure: formProduct.unit_of_measure!.trim(),
          description: formProduct.description ?? null,
          category_id: formProduct.category_id ?? null,
          // Create mode: omitted inherits the tenant default; explicit null is
          // non-taxable; a saved edit value is unaffected (update path above).
          ...toTaxRateCreateField(formProduct.tax_rate_id),
          item_kind: 'product',
          is_active: formProduct.is_active ?? true,
          sku: formProduct.sku ?? null,
          barcode: formProduct.barcode ?? null,
          cost: formProduct.cost ?? null,
          cost_currency: formProduct.cost_currency ?? 'USD',
          vendor: formProduct.vendor ?? null,
          manufacturer: formProduct.manufacturer ?? null,
          product_category: formProduct.product_category ?? null,
          is_license: formProduct.is_license ?? false,
          license_term: formProduct.license_term ?? null,
          license_billing_cadence: formProduct.license_billing_cadence ?? null
        } as any, formPrices);

        if (isActionPermissionError(created)) {
          handleError(created.permissionError);
          return;
        }
        if (isActionMessageError(created)) {
          setError(getErrorMessage(created));
          return;
        }
        notifyRates(created.service_id);

        // Apply inventory settings collected in the panel (create mode).
        if (trackInventory) {
          try {
            const inventoryResult = await enableInventory(created.service_id, {
              is_serialized: inv.is_serialized,
              is_kit: inv.is_kit,
              creates_asset_on_delivery: inv.creates_asset_on_delivery,
              reorder_point: reorderToNum(inv.reorder_point),
              reorder_quantity: reorderToNum(inv.reorder_quantity),
              asset_role: inv.asset_role,
              requestable: inv.requestable,
            });
            if (isReturnedActionError(inventoryResult)) {
              toast.error(t('quickAddProduct.inventory.createdWithError', {
                error: getErrorMessage(inventoryResult),
                defaultValue: 'Product created, but {{error}}',
              }));
            } else {
              const createModePatch: Parameters<typeof updateInventorySettings>[1] = {};
              if (inv.kit_pricing_mode !== 'sum') createModePatch.kit_pricing_mode = inv.kit_pricing_mode;
              if (inv.creates_asset_on_delivery && inv.default_asset_type) {
                createModePatch.default_asset_type = inv.default_asset_type;
                createModePatch.default_asset_metadata = cleanSpecMetadata(inv.default_asset_metadata);
              }
              if (inv.creates_asset_on_delivery) {
                createModePatch.default_asset_ownership = inv.default_asset_ownership;
              }
              if (Object.keys(createModePatch).length > 0) {
                const pricingResult = await updateInventorySettings(created.service_id, createModePatch);
                if (isReturnedActionError(pricingResult)) {
                  toast.error(t('quickAddProduct.inventory.createdWithError', {
                    error: getErrorMessage(pricingResult),
                    defaultValue: 'Product created, but {{error}}',
                  }));
                }
              }
            }
          } catch (invErr: any) {
            toast.error(t('quickAddProduct.inventory.createdWithError', {
              error: getErrorMessage(invErr),
              defaultValue: 'Product created, but {{error}}',
            }));
          }
        }
      }

      resetForm();
      onProductAdded();
    } catch (e) {
      console.error(`[QuickAddProduct] Failed to ${isEditMode ? 'update' : 'create'} product:`, e);
      setError(
        isEditMode
          ? t('quickAddProduct.errors.update', { defaultValue: 'Failed to update product' })
          : t('quickAddProduct.errors.create', { defaultValue: 'Failed to create product' })
      );
    }
  };

  const renderPricesEditor = (
    prices: PriceDraft[],
    setPrices: (p: PriceDraft[]) => void,
    primaryInput: string,
    setPrimaryInput: (v: string) => void
  ) => {
    return (
      <div className="border rounded-lg p-4 bg-muted">
        <div className="flex justify-between items-center mb-3">
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('quickAddProduct.fields.pricing.label', { defaultValue: 'Pricing *' })}
            <span className="text-xs font-normal text-muted-foreground ml-2">
              ({t('quickAddProduct.fields.pricing.rateType.rate', { defaultValue: 'Rate' })})
            </span>
          </label>
          <Button
            id="quick-add-product-price-add-currency"
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              const usedCurrencies = prices.map(p => p.currency_code);
              const availableCurrency = CURRENCY_OPTIONS.find(c => !usedCurrencies.includes(c.value));
              if (availableCurrency) {
                setPrices([...prices, { currency_code: availableCurrency.value, rate: 0 }]);
              }
            }}
            disabled={prices.length >= CURRENCY_OPTIONS.length}
          >
            {t('quickAddProduct.actions.addCurrency', { defaultValue: '+ Add currency' })}
          </Button>
        </div>
        <div className="space-y-3">
          {prices.map((price, index) => (
            <div key={`${price.currency_code}-${index}`} className="flex items-center gap-3">
              <div className="w-28">
                <CurrencyPicker
                  id={`quick-add-product-price-currency-${index}`}
                  options={CURRENCY_OPTIONS.filter((opt) => {
                    if (opt.value === price.currency_code) return true;
                    return !prices.some((p) => p.currency_code === opt.value);
                  }).map(c => ({ value: c.value, label: c.label }))}
                  value={price.currency_code}
                  onValueChange={(value) => {
                    const next = [...prices];
                    // Keep the amount the operator typed: minor units are per currency, so
                    // 50 stays 50 across a USD → JPY switch instead of becoming 5000. The
                    // primary row re-reads its live text, which may not have blurred yet.
                    next[index] = {
                      ...next[index],
                      currency_code: value,
                      rate: index === 0 && primaryInput.trim() !== ''
                        ? rateTextToMinorUnits(primaryInput, value)
                        : rescaleRateToCurrency(next[index].rate, next[index].currency_code, value),
                    };
                    setPrices(next);
                  }}
                  placeholder={t('quickAddProduct.fields.pricing.placeholders.currency', {
                    defaultValue: 'Currency'
                  })}
                />
              </div>
              <div className="relative flex-1">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                  {getCurrencySymbol(price.currency_code)}
                </span>
                <Input
                  id={`quick-add-product-price-rate-${index}`}
                  type="text"
                  inputMode="decimal"
                  value={index === 0
                    ? primaryInput
                    : (price.rate > 0 ? minorUnitsToRateText(price.rate, price.currency_code) : '')}
                  onChange={(e) => {
                    const value = e.target.value.replace(/[^0-9.]/g, '');
                    const decimalCount = (value.match(/\./g) || []).length;
                    if (decimalCount > 1) return;

                    if (index === 0) {
                      setPrimaryInput(value);
                      return;
                    }

                    const next = [...prices];
                    next[index] = { ...next[index], rate: rateTextToMinorUnits(value, price.currency_code) };
                    setPrices(next);
                  }}
                  onBlur={() => {
                    if (index !== 0) return;
                    // Only format if user actually entered a value
                    if (primaryInput.trim() === '') {
                      return;
                    }
                    const minorUnits = rateTextToMinorUnits(primaryInput, price.currency_code);
                    const next = [...prices];
                    next[0] = { ...next[0], rate: minorUnits };
                    setPrices(next);
                    setPrimaryInput(minorUnitsToRateText(minorUnits, price.currency_code));
                  }}
                  placeholder={t('quickAddProduct.fields.pricing.placeholders.rate', {
                    defaultValue: '0.00'
                  })}
                  className="pl-10"
                />
              </div>
              {prices.length > 1 && (
                <Button
                  id={`quick-add-product-price-remove-${index}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10 px-2"
                  onClick={() => {
                    const next = prices.filter((_, i) => i !== index);
                    setPrices(next);
                    if (index === 0 && next.length > 0) {
                      setPrimaryInput(minorUnitsToRateText(next[0].rate, next[0].currency_code));
                    }
                  }}
                >
                  {t('quickAddProduct.actions.remove', { defaultValue: 'Remove' })}
                </Button>
              )}
            </div>
          ))}
        </div>
        <p className="text-xs text-muted-foreground mt-2">
          {t('quickAddProduct.fields.pricing.help', {
            defaultValue: 'Add prices in multiple currencies. The first currency is the primary rate.'
          })}
        </p>
      </div>
    );
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleClose}
      title={
        isEditMode
          ? t('quickAddProduct.dialog.editTitle', { defaultValue: 'Edit product' })
          : t('quickAddProduct.dialog.addTitle', { defaultValue: 'Add product' })
      }
      footer={(
        <div className="flex justify-end space-x-2">
          <Button id="quick-add-product-cancel-button" variant="outline" onClick={handleClose}>
            {t('quickAddProduct.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button id="quick-add-product-submit-button" onClick={handleSubmit}>
            {isEditMode
              ? t('common:actions.saveChanges')
              : t('quickAddProduct.actions.create', { defaultValue: 'Create' })}
          </Button>
        </div>
      )}
    >
      <DialogContent>
        {error && <div className="mb-4 text-red-600 dark:text-red-400">{error}</div>}
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
              {t('quickAddProduct.fields.productName.label', { defaultValue: 'Product name *' })}
            </label>
            <Input
              id="quick-add-product-name"
              value={formProduct.service_name || ''}
              onChange={(e) => setFormProduct({ ...formProduct, service_name: e.target.value })}
            />
          </div>

          <div>
            <EditableServiceTypeSelect
              label={t('quickAddProduct.fields.type.label', { defaultValue: 'Type *' })}
              value={formProduct.custom_service_type_id || ''}
              onChange={(value) => setFormProduct({ ...formProduct, custom_service_type_id: value })}
              serviceTypes={productServiceTypes}
              onCreateType={async (name) => {
                const result = await createServiceTypeInline(name);
                if (isActionMessageError(result) || isActionPermissionError(result)) {
                  throw new Error(getErrorMessage(result));
                }
                await fetchServiceTypes();
              }}
              onUpdateType={async (id, name) => {
                const result = await updateServiceTypeInline(id, name);
                if (isActionMessageError(result) || isActionPermissionError(result)) {
                  throw new Error(getErrorMessage(result));
                }
                await fetchServiceTypes();
              }}
              onDeleteType={async (id) => {
                const result = await deleteServiceTypeInline(id);
                if (isActionMessageError(result) || isActionPermissionError(result)) {
                  throw new Error(getErrorMessage(result));
                }
                await fetchServiceTypes();
              }}
              placeholder={t('quickAddProduct.fields.type.placeholder', {
                defaultValue: 'Select type...'
              })}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.sku.label', { defaultValue: 'SKU' })}
              </label>
              <Input
                id="quick-add-product-sku"
                value={formProduct.sku || ''}
                onChange={(e) => setFormProduct({ ...formProduct, sku: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.barcode.label', { defaultValue: 'Barcode (UPC/EAN)' })}
              </label>
              <Input
                id="quick-add-product-barcode"
                value={formProduct.barcode || ''}
                onChange={(e) => setFormProduct({ ...formProduct, barcode: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.category.label', { defaultValue: 'Category' })}
              </label>
              <CustomSelect
                value={formProduct.category_id || ''}
                placeholder={
                  isLoadingCategories
                    ? t('quickAddProduct.fields.category.loading', { defaultValue: 'Loading...' })
                    : t('quickAddProduct.fields.category.placeholder', { defaultValue: 'Uncategorized' })
                }
                onValueChange={(v) => setFormProduct({ ...formProduct, category_id: v || null })}
                options={categories
                  .filter((c) => Boolean(c.category_id))
                  .map((c) => ({ value: c.category_id as string, label: c.category_name }))}
                disabled={isLoadingCategories}
                allowClear={true}
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
              {t('quickAddProduct.fields.label.label', { defaultValue: 'Category label' })}
            </label>
            <Input
              id="quick-add-product-label"
              value={formProduct.product_category || ''}
              onChange={(e) => setFormProduct({ ...formProduct, product_category: e.target.value })}
              placeholder={t('quickAddProduct.fields.label.placeholder', {
                defaultValue: 'Optional freeform label'
              })}
            />
            <p className="text-xs text-muted-foreground mt-1">
              {t('quickAddProduct.fields.label.help', {
                defaultValue: 'Internal identifier such as manufacturer/model; searchable, never shown to customers.'
              })}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.vendor.label', { defaultValue: 'Vendor' })}
              </label>
              <Input
                id="quick-add-product-vendor"
                value={formProduct.vendor || ''}
                onChange={(e) => setFormProduct({ ...formProduct, vendor: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.manufacturer.label', { defaultValue: 'Manufacturer' })}
              </label>
              <Input
                id="quick-add-product-manufacturer"
                value={formProduct.manufacturer || ''}
                onChange={(e) => setFormProduct({ ...formProduct, manufacturer: e.target.value })}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.cost.label', { defaultValue: 'Cost' })}
              </label>
              <div className="flex gap-2">
                <div className="w-24">
                  <CurrencyPicker
                    id="quick-add-product-cost-currency"
                    value={formProduct.cost_currency || 'USD'}
                    onValueChange={(v) => setFormProduct({
                      ...formProduct,
                      cost_currency: v,
                      // The typed cost keeps its value; only its minor-unit scale changes.
                      cost: formProduct.cost == null
                        ? formProduct.cost
                        : rescaleRateToCurrency(formProduct.cost, formProduct.cost_currency || 'USD', v),
                    })}
                  />
                </div>
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    {getCurrencySymbol(formProduct.cost_currency || 'USD')}
                  </span>
                  <Input
                    id="quick-add-product-cost"
                    type="text"
                    inputMode="decimal"
                    value={costInput}
                    onChange={(e) => {
                      const value = e.target.value.replace(/[^0-9.]/g, '');
                      const decimalCount = (value.match(/\./g) || []).length;
                      if (decimalCount > 1) return;
                      setCostInput(value);
                    }}
                    onBlur={() => {
                      if (costInput.trim() === '') {
                        setFormProduct({ ...formProduct, cost: null });
                        return;
                      }
                      const costCurrency = formProduct.cost_currency || 'USD';
                      const minorUnits = rateTextToMinorUnits(costInput, costCurrency);
                      setFormProduct({ ...formProduct, cost: minorUnits });
                      setCostInput(minorUnitsToRateText(minorUnits, costCurrency));
                    }}
                    placeholder={t('quickAddProduct.fields.cost.placeholder', { defaultValue: '0.00' })}
                    className="pl-8"
                  />
                </div>
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.billingMethod.label', { defaultValue: 'Billing method' })}
              </label>
              <CustomSelect
                options={billingMethodOptions}
                value={(formProduct.billing_method as string) || 'usage'}
                onValueChange={(v) => setFormProduct({ ...formProduct, billing_method: v as any })}
              />
            </div>
          </div>

          {renderPricesEditor(formPrices, setFormPrices, priceInput, setPriceInput)}

          <div>
            <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
              {t('quickAddProduct.fields.taxRate.label', { defaultValue: 'Tax rate' })}
            </label>
            <CustomSelect
              value={toTaxRateSelectionValue(formProduct.tax_rate_id)}
              placeholder={
                isLoadingTaxRates
                  ? t('quickAddProduct.fields.taxRate.loading', { defaultValue: 'Loading...' })
                  : t('quickAddProduct.fields.taxRate.placeholder', { defaultValue: 'Non-taxable' })
              }
              onValueChange={(v) => setFormProduct({
                ...formProduct,
                tax_rate_id: fromTaxRateSelectionValue(v),
              })}
              options={[
                ...(isEditMode
                  ? []
                  : [
                      {
                        value: INHERIT_TAX_RATE_VALUE,
                        label: defaultTaxRateLabel
                          ? t('quickAddProduct.fields.taxRate.inheritNamed', {
                              defaultValue: 'Use tenant default ({{rate}})',
                              rate: defaultTaxRateLabel,
                            })
                          : t('quickAddProduct.fields.taxRate.inherit', {
                              defaultValue: 'Use tenant default',
                            }),
                      },
                    ]),
                {
                  value: NON_TAXABLE_VALUE,
                  label: t('quickAddProduct.fields.taxRate.nonTaxable', { defaultValue: 'Non-taxable' }),
                },
                ...taxRates.map((r) => ({ value: r.tax_rate_id, label: formatTaxRateLabel(r) })),
              ]}
              disabled={isLoadingTaxRates}
              allowClear={false}
            />
          </div>

          <div className="grid grid-cols-2 gap-3 items-end">
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.active.label', { defaultValue: 'Active' })}
              </label>
              <CustomSelect
                options={[
                  { value: 'true', label: t('quickAddProduct.options.active', { defaultValue: 'Active' }) },
                  { value: 'false', label: t('quickAddProduct.options.inactive', { defaultValue: 'Inactive' }) }
                ]}
                value={(formProduct.is_active ?? true) ? 'true' : 'false'}
                onValueChange={(v) => setFormProduct({ ...formProduct, is_active: v === 'true' })}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.unitOfMeasure.label', {
                  defaultValue: 'Unit of measure'
                })}
              </label>
              <UnitOfMeasureInput
                id="quick-add-product-unit-of-measure"
                value={{ code: formProduct.unit_code || 'C62', label: formProduct.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label }}
                onChange={(value: UnitSelection | string) => {
                  if (typeof value !== 'string') setFormProduct({ ...formProduct, unit_of_measure: value.label, unit_code: value.code });
                }}
                loadCustomUnits={listTenantUnitsOfMeasure}
                registerCustomUnit={registerTenantUnitOfMeasure}
                serviceType="Product"
                placeholder={t('quickAddProduct.fields.unitOfMeasure.placeholder', {
                  defaultValue: 'e.g., each, item, license'
                })}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                {t('quickAddProduct.fields.license.label', { defaultValue: 'License?' })}
              </label>
              <CustomSelect
                options={[
                  { value: 'false', label: t('quickAddProduct.options.no', { defaultValue: 'No' }) },
                  { value: 'true', label: t('quickAddProduct.options.yes', { defaultValue: 'Yes' }) }
                ]}
                value={(formProduct.is_license ?? false) ? 'true' : 'false'}
                onValueChange={(v) => setFormProduct({ ...formProduct, is_license: v === 'true' })}
              />
            </div>
            <div>
              <CustomSelect
                label={t('quickAddProduct.fields.licenseTerm.label', { defaultValue: 'License term' })}
                options={licenseTermOptions}
                value={(formProduct.license_term as string) || 'monthly'}
                onValueChange={(v) => setFormProduct({ ...formProduct, license_term: v })}
                disabled={!(formProduct.is_license ?? false)}
              />
            </div>
          </div>

          {(formProduct.item_kind ?? 'product') === 'product' && (
            <div className="border rounded-lg">
              <button
                id="quick-add-product-inventory-toggle-section"
                type="button"
                className="w-full flex justify-between items-center px-4 py-3 text-sm font-medium text-[rgb(var(--color-text-700))]"
                onClick={() => setInvSectionOpen((o) => !o)}
              >
                <span>{t('quickAddProduct.fields.inventory.label', { defaultValue: 'Inventory' })}</span>
                <span className="text-muted-foreground">{invSectionOpen ? '▾' : '▸'}</span>
              </button>
              {invSectionOpen && (
                <div className="px-4 pb-4 pt-3 space-y-3 border-t">
                  <label className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]">
                    <input
                      id="quick-add-product-track-inventory"
                      type="checkbox"
                      checked={trackInventory}
                      onChange={(e) => handleTrackInventoryChange(e.target.checked)}
                    />
                    <span>{t('quickAddProduct.fields.inventory.track', { defaultValue: 'Track inventory' })}</span>
                  </label>

                  {trackInventory && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-2 gap-3">
                        <label className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]">
                          <input
                            id="quick-add-product-is-serialized"
                            type="checkbox"
                            checked={inv.is_serialized}
                            onChange={(e) => handleSerializedChange(e.target.checked)}
                          />
                          <span>{t('quickAddProduct.fields.inventory.serialized', { defaultValue: 'Serialized' })}</span>
                        </label>
                        <label className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]">
                          <input
                            id="quick-add-product-is-kit"
                            type="checkbox"
                            checked={inv.is_kit}
                            onChange={(e) => handleKitChange(e.target.checked)}
                          />
                          <span>{t('quickAddProduct.fields.inventory.kit', { defaultValue: 'Kit' })}</span>
                        </label>
                      </div>

                      <div>
                        <label
                          htmlFor="quick-add-product-asset-role"
                          className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1"
                        >
                          {t('quickAddProduct.fields.inventory.assetRole', {
                            defaultValue: 'Asset role',
                          })}
                        </label>
                        <CustomSelect
                          id="quick-add-product-asset-role"
                          options={[
                            {
                              value: 'none',
                              label: t('quickAddProduct.fields.inventory.assetRoleNone', {
                                defaultValue: 'None',
                              }),
                            },
                            {
                              value: 'accessory',
                              label: t('quickAddProduct.fields.inventory.assetRoleAccessory', {
                                defaultValue: 'Accessory',
                              }),
                            },
                            {
                              value: 'consumable',
                              label: t('quickAddProduct.fields.inventory.assetRoleConsumable', {
                                defaultValue: 'Consumable',
                              }),
                            },
                            {
                              value: 'component',
                              label: t('quickAddProduct.fields.inventory.assetRoleComponent', {
                                defaultValue: 'Component',
                              }),
                            },
                          ]}
                          value={inv.asset_role}
                          onValueChange={(value) => {
                            const role = (PRODUCT_ASSET_ROLES as readonly string[]).includes(value)
                              ? (value as ProductAssetRole)
                              : 'none';
                            setInv((prev) => ({ ...prev, asset_role: role }));
                            persistInventoryPatch({ asset_role: role });
                          }}
                        />
                        {inv.is_serialized && inv.asset_role !== 'none' && (
                          <p
                            id="quick-add-product-asset-role-serialized-note"
                            className="text-xs text-muted-foreground mt-1"
                          >
                            {t('quickAddProduct.fields.inventory.assetRoleSerializedHint', {
                              defaultValue:
                                'Product checkouts from client stock pools are only supported for non-serialized products.',
                            })}
                          </p>
                        )}
                      </div>

                      {assetCheckoutEnabled && inv.asset_role !== 'none' && inv.asset_role !== 'component' && (
                        <label className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]">
                          <input
                            id="quick-add-product-requestable"
                            type="checkbox"
                            checked={inv.requestable}
                            onChange={(e) => {
                              setInv((prev) => ({ ...prev, requestable: e.target.checked }));
                              persistInventoryPatch({ requestable: e.target.checked });
                            }}
                          />
                          <span>
                            {t('quickAddProduct.fields.inventory.requestable', {
                              defaultValue: 'Requestable through service requests',
                            })}
                          </span>
                        </label>
                      )}

                      <label className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]">
                        <input
                          id="quick-add-product-creates-asset"
                          type="checkbox"
                          checked={inv.creates_asset_on_delivery}
                          onChange={(e) => handleCreatesAssetChange(e.target.checked)}
                        />
                        <span>
                          {t('quickAddProduct.fields.inventory.createsAsset', {
                            defaultValue: 'Creates asset on delivery',
                          })}
                        </span>
                      </label>

                      {inv.creates_asset_on_delivery && (
                        <div>
                          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                            {t('quickAddProduct.fields.inventory.defaultAssetType', {
                              defaultValue: 'Default asset type',
                            })}
                          </label>
                          <CustomSelect
                            id="quick-add-product-default-asset-type"
                            options={defaultAssetTypeOptions}
                            value={inv.default_asset_type}
                            onValueChange={(value) => {
                              setInv((prev) => ({ ...prev, default_asset_type: value, default_asset_metadata: {} }));
                              persistInventoryPatch({ default_asset_type: value || null, default_asset_metadata: null });
                            }}
                          />
                        </div>
                      )}

                      {inv.creates_asset_on_delivery && (
                        <div>
                          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                            {t('quickAddProduct.fields.inventory.defaultAssetOwnership', {
                              defaultValue: 'Default asset ownership',
                            })}
                          </label>
                          <CustomSelect
                            id="quick-add-product-default-asset-ownership"
                            options={[
                              {
                                value: 'client',
                                label: t('quickAddProduct.fields.inventory.assetOwnershipClient', {
                                  defaultValue: 'Client-owned',
                                }),
                              },
                              {
                                value: 'msp',
                                label: t('quickAddProduct.fields.inventory.assetOwnershipMsp', {
                                  defaultValue: 'MSP-owned',
                                }),
                              },
                            ]}
                            value={inv.default_asset_ownership}
                            onValueChange={(value) => {
                              const ownership = value === 'msp' ? 'msp' : 'client';
                              setInv((prev) => ({ ...prev, default_asset_ownership: ownership }));
                              persistInventoryPatch({ default_asset_ownership: ownership });
                            }}
                          />
                        </div>
                      )}

                      {inv.creates_asset_on_delivery &&
                        BUILTIN_ASSET_SPEC_FIELDS[inv.default_asset_type] && (
                          <div className="space-y-2">
                            <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                              {t('quickAddProduct.fields.inventory.specDefaults', {
                                defaultValue: 'Default specs for delivered assets',
                              })}
                            </label>
                            <p className="text-xs text-muted-foreground">
                              {t('quickAddProduct.fields.inventory.specDefaultsHint', {
                                defaultValue:
                                  'Applied when a delivered serialized unit automatically creates its asset.',
                              })}
                            </p>
                            <BuiltinAssetSpecFields
                              idPrefix="quick-add-product-spec"
                              assetType={inv.default_asset_type}
                              values={inv.default_asset_metadata}
                              onChange={(key, value, commit) => {
                                const values = { ...inv.default_asset_metadata, [key]: value };
                                setInv((prev) => ({ ...prev, default_asset_metadata: values }));
                                if (commit) persistSpecMetadata(values);
                              }}
                              onBlur={() => persistSpecMetadata(inv.default_asset_metadata)}
                            />
                          </div>
                        )}

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                            {t('quickAddProduct.fields.inventory.reorderPoint', { defaultValue: 'Reorder point' })}
                          </label>
                          <Input
                            id="quick-add-product-reorder-point"
                            type="text"
                            inputMode="numeric"
                            value={inv.reorder_point}
                            onChange={(e) =>
                              setInv((prev) => ({ ...prev, reorder_point: e.target.value.replace(/[^0-9]/g, '') }))
                            }
                            onBlur={() => persistInventoryPatch({ reorder_point: reorderToNum(inv.reorder_point) })}
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                            {t('quickAddProduct.fields.inventory.reorderQuantity', { defaultValue: 'Reorder quantity' })}
                          </label>
                          <Input
                            id="quick-add-product-reorder-quantity"
                            type="text"
                            inputMode="numeric"
                            value={inv.reorder_quantity}
                            onChange={(e) =>
                              setInv((prev) => ({ ...prev, reorder_quantity: e.target.value.replace(/[^0-9]/g, '') }))
                            }
                            onBlur={() => persistInventoryPatch({ reorder_quantity: reorderToNum(inv.reorder_quantity) })}
                          />
                        </div>
                      </div>

                      {/* Vendor offers (read-only — F055): managed on the Vendor's price list. */}
                      {vendorOffers.length > 0 && (
                        <div>
                          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                            {t('quickAddProduct.vendorOffers.title', { defaultValue: 'Vendor offers' })}
                          </label>
                          <div className="space-y-1" id="quick-add-product-vendor-offers">
                            {vendorOffers.map((o) => (
                              <div
                                key={`${o.vendor_id}-${o.service_id}`}
                                className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]"
                              >
                                <span className="font-medium">{o.vendor_name || o.vendor_id}</span>
                                {o.vendor_sku && (
                                  <span className="font-mono text-xs text-[rgb(var(--color-text-600))]">
                                    {o.vendor_sku}
                                  </span>
                                )}
                                <span className="ml-auto tabular-nums">
                                  {o.unit_cost != null ? money(Number(o.unit_cost), o.cost_currency) : '—'}
                                </span>
                                {o.is_preferred && (
                                  <span className="rounded px-1.5 py-0.5 text-xs border-[rgb(var(--badge-success-border))] bg-[rgb(var(--badge-success-bg))] text-[rgb(var(--badge-success-text))]">
                                    {t('quickAddProduct.vendorOffers.preferred', { defaultValue: 'Preferred' })}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {inv.is_kit && (
                        <div>
                          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
                            {t('quickAddProduct.fields.inventory.kitPricingMode', {
                              defaultValue: 'Kit pricing mode',
                            })}
                          </label>
                          <select
                            id="quick-add-product-kit-pricing-mode"
                            value={inv.kit_pricing_mode}
                            onChange={(e) => handleKitPricingChange(e.target.value as KitPricingMode)}
                            className="w-full rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 h-control text-sm"
                          >
                            <option value="sum">
                              {t('quickAddProduct.fields.inventory.kitPricingSum', {
                                defaultValue: 'Sum of components',
                              })}
                            </option>
                            <option value="fixed">
                              {t('quickAddProduct.fields.inventory.kitPricingFixed', { defaultValue: 'Fixed price' })}
                            </option>
                          </select>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {marketplaceSubscriptionsEnabled &&
            isEditMode &&
            product?.service_id &&
            (product.item_kind ?? 'product') === 'product' && (
              <ProductMarketplacePanel
                serviceId={product.service_id}
                onCatalogPriceApplied={onProductAdded}
              />
            )}

          <div>
            <label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
              {t('quickAddProduct.fields.description.label', { defaultValue: 'Description' })}
            </label>
            <Input
              id="quick-add-product-description"
              value={formProduct.description || ''}
              onChange={(e) => setFormProduct({ ...formProduct, description: e.target.value })}
            />
          </div>

          {product ? (
            <ProductDocumentsSection productId={product.service_id} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('quickAddProduct.fields.documents.saveFirst', {
                defaultValue: 'To add images and files, create the product first, then edit it.',
              })}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
