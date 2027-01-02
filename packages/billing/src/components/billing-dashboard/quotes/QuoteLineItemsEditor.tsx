'use client';

import React, { useEffect, useRef, useMemo, useState } from 'react';
import { fromMinorUnits } from '@alga-psa/core';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useBillingFrequencyOptions, useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { UnitOfMeasureInput } from '@alga-psa/ui/components/UnitOfMeasureInput';
import type { UnitSelection } from '@alga-psa/ui/components/UnitOfMeasureInput';
import { listTenantUnitsOfMeasure, registerTenantUnitOfMeasure } from '@alga-psa/billing/actions/unitOfMeasureActions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Pencil, Info, RotateCcw } from 'lucide-react';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { getServiceCatalogDescriptions, type CatalogPickerItem } from '../../../actions/serviceActions';
import ServiceCatalogPicker from '../contracts/ServiceCatalogPicker';
import { QuoteLineImage } from './QuoteLineImage';
import { quoteBillingMethodLabel } from './quoteBillingMethodLabel';
import LocationPicker from '../locations/LocationPicker';
import LocationAddress from '../locations/LocationAddress';
import {
  buildLocationGroups,
  getLocationKey,
  pickDefaultLocation,
  relocateLocationGroup,
  shouldShowLocationGroups,
  type LocationGroupEntry,
  type LocationSummary,
} from '../locations/locationGrouping';
import {
  calculateDraftNetTotals,
  createCustomDraftQuoteItem,
  createDraftDiscountQuoteItem,
  createDraftQuoteItemFromService,
  isCatalogDescriptionDiverged,
  draftTaxRowKey,
  resolveDraftDiscountAmounts,
  resolveDraftHiddenAmounts,
  withEditedCatalogDescription,
  type DraftQuoteItem,
} from './quoteLineItemDraft';
import { resolveCatalogDescriptionWrite } from '../../../lib/quoteItemCatalogDescription';
import { isQuoteItemIncluded } from '../../../lib/quoteItemInclusion';
import { isTaxUnresolvedLine, type DraftRowTaxById } from './QuoteTaxUnresolvedNote';
import { minorUnitsToRateText, parseRateTextToMinorUnits } from '../../../lib/currency/rateInput';

interface InlineEditableValueProps {
  displayValue: string;
  value: number;
  onCommit: (value: number | undefined, edited: boolean) => void;
  /** Makes the value an amount of money; without it, it is a whole number from 1. */
  currencyCode?: string;
  disabled?: boolean;
  highlight?: boolean;
}

const InlineEditableValue: React.FC<InlineEditableValueProps> = ({
  displayValue,
  value,
  onCommit,
  currencyCode,
  disabled = false,
  highlight = false,
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState<number | undefined>(value);
  const [edited, setEdited] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing) {
      setDraft(value);
      setEdited(false);
      setTimeout(() => {
        inputRef.current?.select();
        // Selecting focuses the field but does not scroll the line table to it.
        inputRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }, 0);
    }
  }, [isEditing]);

  const commit = () => {
    onCommit(draft, edited);
    setIsEditing(false);
  };

  if (disabled || !isEditing) {
    return (
      <button
        type="button"
        onClick={() => !disabled && setIsEditing(true)}
        disabled={disabled}
        className={`group flex w-full items-center gap-toolbar rounded-md border px-inset-x py-list-row text-left text-sm font-medium transition-colors hover:border-border hover:bg-muted/40 disabled:pointer-events-none ${highlight ? 'border-amber-400 bg-amber-50/60 text-amber-700 dark:border-amber-600 dark:bg-amber-950/30 dark:text-amber-400' : 'border-transparent text-foreground'}`}
      >
        <span>{displayValue}</span>
        {!disabled && <Pencil className="h-3 w-3 shrink-0 text-muted-foreground" />}
      </button>
    );
  }

  const field = {
    ref: inputRef,
    value: draft,
    onChange: (next: number | undefined) => {
      setDraft(next);
      setEdited(true);
    },
    onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') commit();
      if (event.key === 'Escape') setIsEditing(false);
    },
    className: 'w-full scroll-mx-3',
  };

  // A table cell shrinks to its content: without a smallest width the padding and the
  // currency sign leave no room for the number in a narrow window.
  return currencyCode
    ? <CurrencyInput {...field} currencyCode={currencyCode} min={0} containerClassName="min-w-32" />
    : <NumericInput {...field} maxDecimals={0} min={1} containerClassName="min-w-20" />;
};

interface PhaseSectionInputProps {
  id: string;
  value: string;
  onCommit: (value: string | null) => void;
  placeholder?: string;
  disabled?: boolean;
}

/**
 * Phase / Section field. The committed phase groups rows into sections, so
 * writing it on every keystroke remounted the section the row lives in and
 * stole focus mid-word (and trimming per keystroke ate spaces). Keep an
 * untrimmed local draft while focused and commit once on blur / Enter.
 */
const PhaseSectionInput: React.FC<PhaseSectionInputProps> = ({
  id,
  value,
  onCommit,
  placeholder,
  disabled = false,
}) => {
  const [draft, setDraft] = useState(value);
  const [isFocused, setIsFocused] = useState(false);

  useEffect(() => {
    if (!isFocused) setDraft(value);
  }, [value, isFocused]);

  const commit = () => {
    const nextValue = draft.trim() || null;
    if (nextValue === (value || null)) return;
    onCommit(nextValue);
  };

  return (
    <Input
      id={id}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onFocus={() => setIsFocused(true)}
      onBlur={() => {
        setIsFocused(false);
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        }
      }}
      placeholder={placeholder}
      disabled={disabled}
    />
  );
};

interface QuoteLineItemsEditorProps {
  items: DraftQuoteItem[];
  /** Tax region names by region code, for the "No tax rate for <region>" badge. */
  taxRegionNames?: Record<string, string>;
  /** The engine's per-row tax for these items (see `useQuoteDraftTax`); drives the unresolved badge. */
  rowTaxById?: DraftRowTaxById | null;
  currencyCode: string;
  disabled?: boolean;
  onChange: (items: DraftQuoteItem[]) => void;
  /** Pictures of saved lines as embedded data, by quote_item_id. */
  lineImages?: Record<string, string>;
  /**
   * Client locations available for assignment. When a second location is
   * chosen via "Add location", this dropdown feeds every group picker.
   */
  locations?: LocationSummary[];
  /**
   * When true, the editor shows per-location groups with per-group subtotals
   * and "+ Add item" actions. When false (default) it shows today's flat
   * layout. The caller decides based on `shouldShowLocationGroups(items)`
   * plus an explicit "+ Add location" click.
   */
  showLocationGroups?: boolean;
  /**
   * Extra location_ids that should render as empty groups even if no items
   * reference them yet. Populated by the "+ Add location" flow so the user
   * can pick a second location before adding any line items.
   */
  extraGroupLocationIds?: string[];
  /** Fires when the user asks to add a new empty location group. */
  onAddLocationGroup?: () => void;
  /**
   * Fires when a group header's picker re-points that group at another
   * location. The owner also tracks the empty (item-less) groups, so it — not
   * this editor — decides where the placeholder goes; without a handler the
   * editor falls back to moving its own items.
   */
  onChangeLocationGroup?: (fromLocationId: string | null, toLocationId: string) => void;
  /**
   * Fires when a location group goes away (used to auto-revert to flat).
   * `source` tells the owner whether the user clicked "Remove location" —
   * which must account for the group's items — or whether the group merely
   * emptied out when its last item was removed here.
   */
  onRemoveLocationGroup?: (locationId: string | null, source: 'user' | 'empty-group') => void;
}

interface QuotePhaseSection {
  key: string;
  label: string;
  items: DraftQuoteItem[];
}

function computeEffectiveUnitPrice(item: DraftQuoteItem, items: DraftQuoteItem[]): number {
  const price = item.unit_price ?? 0;
  if (item.is_discount || item.quantity === 0) return price;

  const includedBaseItems = items.filter((i) => !i.is_discount && isQuoteItemIncluded(i));
  const itemKey = item.quote_item_id ?? item.local_id;
  const isIncluded = includedBaseItems.some((i) => (i.quote_item_id ?? i.local_id) === itemKey);
  if (!isIncluded) return price;

  const itemTotal = item.quantity * price;
  if (itemTotal === 0) return price;

  const quoteSubtotal = includedBaseItems.reduce((sum, i) => sum + i.quantity * (i.unit_price ?? 0), 0);

  let totalReduction = 0;
  for (const d of items) {
    if (!d.is_discount) continue;

    let baseAmount: number;
    if (d.applies_to_item_id) {
      if (d.applies_to_item_id !== itemKey) continue;
      baseAmount = itemTotal;
    } else if (d.applies_to_service_id) {
      if (!item.service_id || d.applies_to_service_id !== item.service_id) continue;
      baseAmount = includedBaseItems
        .filter((i) => i.service_id === d.applies_to_service_id)
        .reduce((sum, i) => sum + i.quantity * (i.unit_price ?? 0), 0);
    } else {
      baseAmount = quoteSubtotal;
    }

    if (baseAmount <= 0) continue;

    const discountAmount = d.discount_type === 'percentage'
      ? baseAmount * ((d.discount_percentage ?? 0) / 100)
      : d.quantity * (d.unit_price ?? 0);

    totalReduction += discountAmount * (itemTotal / baseAmount);
  }

  return (itemTotal - totalReduction) / item.quantity;
}

function computeMarkupPercent(
  effectiveUnitPrice: number,
  cost: number | null | undefined,
  costCurrency: string | null | undefined,
  quoteCurrency: string
): number | null {
  if (cost == null || cost === 0) return null;
  if (costCurrency && costCurrency !== quoteCurrency) return null;
  return ((effectiveUnitPrice - cost) / cost) * 100;
}

const UNGROUPED_PHASE_KEY = '__ungrouped__';

const getPhaseKey = (phase?: string | null): string => phase?.trim() || UNGROUPED_PHASE_KEY;

/**
 * Discounts are deliberately never sited, so a band holding nothing but
 * discounts belongs to the whole quote (the PDF names it the same way). It is
 * not a location the user can pick or remove.
 */
const isQuoteWideGroup = (group: LocationGroupEntry<DraftQuoteItem>): boolean =>
  group.location_id === null
  && group.items.length > 0
  && group.items.every((item) => item.is_discount);

const LOOKUP_RETRY_INITIAL_DELAY_MS = 1000;
const LOOKUP_RETRY_MAX_DELAY_MS = 30000;

const QuoteLineItemsEditor: React.FC<QuoteLineItemsEditorProps> = ({
  items,
  currencyCode,
  taxRegionNames = {},
  rowTaxById,
  disabled = false,
  onChange,
  lineImages = {},
  locations = [],
  showLocationGroups = false,
  extraGroupLocationIds = [],
  onAddLocationGroup,
  onChangeLocationGroup,
  onRemoveLocationGroup,
}) => {
  const { t } = useTranslation('msp/quotes');
  const { formatCurrency } = useFormatters();
  const billingFrequencyOptions = useBillingFrequencyOptions();
  const formatBillingFrequency = useFormatBillingFrequency();
  const [servicePickerValue, setServicePickerValue] = useState('');
  const [isDiscountOpen, setIsDiscountOpen] = useState(false);
  const [discountType, setDiscountType] = useState<'percentage' | 'fixed'>('percentage');
  const [discountValue, setDiscountValue] = useState('10');
  const [discountTargetType, setDiscountTargetType] = useState<'quote' | 'item' | 'service'>('quote');
  const [discountTargetValue, setDiscountTargetValue] = useState('');
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});

  // Current catalog text per product, for "Use current product description".
  // `undefined` for a service id = not loaded yet; a loaded id with no key in
  // the result means the product no longer exists (stored as `null` here would
  // be indistinguishable from "empty text", so absence is tracked separately).
  const [currentDescriptions, setCurrentDescriptions] = useState<Record<string, string | null>>({});
  const [goneServiceIds, setGoneServiceIds] = useState<Record<string, true>>({});
  const requestedServiceIds = useRef<Set<string>>(new Set());

  // Stable key: only changes when the *set* of catalog-backed services changes,
  // so typing / quantity edits don't re-run the lookup effect.
  const catalogBackedServiceKey = useMemo(
    () => Array.from(new Set(
      items.filter((item) => !item.is_discount && item.service_id).map((item) => item.service_id as string)
    )).sort().join('\u0000'),
    [items]
  );

  // Unmount-only guard. Results of a started lookup are merged by id (idempotent)
  // even if the quote lines changed meanwhile; dropping them would leave their ids
  // marked as requested and therefore never fetched again.
  const isMountedRef = useRef(true);

  // A failed lookup releases its ids and schedules ONE retry timer. When it fires it
  // bumps `lookupRetryNonce`, which re-runs the lookup effect even though the set of
  // service ids (`catalogBackedServiceKey`) is unchanged. Backoff doubles per
  // consecutive failure (1s, 2s, 4s ... capped at 30s) and resets after a success.
  const [lookupRetryNonce, setLookupRetryNonce] = useState(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelayRef = useRef(LOOKUP_RETRY_INITIAL_DELAY_MS);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const ids = catalogBackedServiceKey ? catalogBackedServiceKey.split('\u0000') : [];
    const missing = ids.filter((id) => !requestedServiceIds.current.has(id));
    if (missing.length === 0) return;
    missing.forEach((id) => requestedServiceIds.current.add(id));

    // Release the ids and, unless a retry is already pending, schedule one.
    const failLookup = () => {
      missing.forEach((id) => requestedServiceIds.current.delete(id));
      if (!isMountedRef.current || retryTimerRef.current !== null) return;
      const delay = retryDelayRef.current;
      retryDelayRef.current = Math.min(delay * 2, LOOKUP_RETRY_MAX_DELAY_MS);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        if (isMountedRef.current) setLookupRetryNonce((n) => n + 1);
      }, delay);
    };

    getServiceCatalogDescriptions(missing)
      .then((result) => {
        if (!isMountedRef.current) return;
        if (isActionPermissionError(result) || isActionMessageError(result)) {
          // A refusal is an answer, not an outage: retrying will not change it.
          // Release the ids (a later change of lines may ask again) and leave the
          // refresh button disabled; never read the error's keys as products.
          missing.forEach((id) => requestedServiceIds.current.delete(id));
          return;
        }
        if (!result || typeof result !== 'object') {
          failLookup();
          return;
        }
        retryDelayRef.current = LOOKUP_RETRY_INITIAL_DELAY_MS;
        setCurrentDescriptions((prev) => ({ ...prev, ...result }));
        const gone: Record<string, true> = {};
        for (const id of missing) {
          if (!Object.prototype.hasOwnProperty.call(result, id)) gone[id] = true;
        }
        if (Object.keys(gone).length > 0) setGoneServiceIds((prev) => ({ ...prev, ...gone }));
      })
      .catch(failLookup);
  }, [catalogBackedServiceKey, lookupRetryNonce]);

  const renderProductDescription = (item: DraftQuoteItem) => {
    if (item.is_discount) return null;

    // A line whose product was deleted keeps its frozen snapshot, read-only.
    if (!item.service_id) {
      if (!item.catalog_description) return null;
      return (
        <div className="space-y-fact">
          <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('quoteLineItems.productDescription.label', { defaultValue: 'Product description' })}
          </div>
          <p
            id={`quote-line-product-description-readonly-${item.local_id}`}
            className="whitespace-pre-wrap text-xs text-muted-foreground"
          >
            {item.catalog_description}
          </p>
        </div>
      );
    }

    const serviceId = item.service_id;
    const isGone = Boolean(goneServiceIds[serviceId]);
    const isLoaded = Object.prototype.hasOwnProperty.call(currentDescriptions, serviceId);
    const currentText = isLoaded ? currentDescriptions[serviceId] : undefined;
    const matches = isLoaded
      && !resolveCatalogDescriptionWrite(item.catalog_description, currentText).catalog_description_edited;
    const canRefresh = !disabled && isLoaded && !isGone && !matches;
    const disabledReason = isGone
      ? t('quoteLineItems.productDescription.productGone', { defaultValue: 'Product no longer in the catalog' })
      : matches
        ? t('quoteLineItems.productDescription.matchesProduct', { defaultValue: 'Matches the product' })
        : null;

    const refreshButton = (
      <Button
        id={`quote-line-product-description-refresh-${item.local_id}`}
        type="button"
        variant="ghost"
        size="sm"
        disabled={!canRefresh}
        onClick={() => updateItem(item.local_id, withEditedCatalogDescription(item, currentText ?? null))}
      >
        <RotateCcw className="h-3 w-3" />
        {t('quoteLineItems.productDescription.useCurrent', { defaultValue: 'Use current product description' })}
      </Button>
    );

    return (
      <div className="space-y-fact">
        <TextArea
          id={`quote-line-product-description-${item.local_id}`}
          label={t('quoteLineItems.productDescription.label', { defaultValue: 'Product description' })}
          value={item.catalog_description ?? ''}
          onChange={(event) => updateItem(item.local_id, withEditedCatalogDescription(item, event.target.value))}
          disabled={disabled}
          rows={2}
        />
        {isCatalogDescriptionDiverged(item, isLoaded ? currentText : undefined) && (
          <div
            id={`quote-line-product-description-edited-${item.local_id}`}
            className="text-xs text-muted-foreground"
          >
            {t('quoteLineItems.productDescription.edited', { defaultValue: 'Edited for this quote' })}
          </div>
        )}
        {!disabled && (
          // A disabled button swallows pointer events, so the tooltip hangs off a wrapper.
          <div className="flex flex-wrap pt-fact">
            {disabledReason ? (
              <Tooltip content={disabledReason}>
                <span className="inline-block">{refreshButton}</span>
              </Tooltip>
            ) : refreshButton}
          </div>
        )}
      </div>
    );
  };

  const itemTargetOptions = items.filter((item) => !item.is_discount);
  const serviceTargetOptions = Array.from(new Map(
    items
      .filter((item) => !item.is_discount && item.service_id)
      .map((item) => [item.service_id!, { value: item.service_id!, label: item.service_name || item.description }])
  ).values());

  const defaultLocation = useMemo(() => pickDefaultLocation(locations), [locations]);

  const locationGroups = useMemo<LocationGroupEntry<DraftQuoteItem>[]>(
    () => {
      const groups = buildLocationGroups(items, locations);
      // Surface empty groups the caller asked us to keep rendering so the
      // user can pick a location / add items into them.
      const existingKeys = new Set(groups.map((group) => group.key));
      for (const extraId of extraGroupLocationIds) {
        if (!extraId || existingKeys.has(extraId)) continue;
        const resolved = locations.find((loc) => loc.location_id === extraId) ?? null;
        groups.push({
          key: extraId,
          location_id: extraId,
          location: resolved,
          items: [],
        });
      }
      return groups;
    },
    [items, locations, extraGroupLocationIds]
  );

  const phaseSections = useMemo(
    (): QuotePhaseSection[] => buildPhaseSections(items),
    [items]
  );

  // null is a figure that depends on a price the user cannot read.
  const formatMoney = (minorUnits: number | null): string => (
    minorUnits === null
      ? t('quoteLineItems.labels.hidden', { defaultValue: 'Hidden' })
      : formatCurrency(fromMinorUnits(minorUnits || 0, undefined, currencyCode), currencyCode)
  );

  const updateItem = (localId: string, patch: Partial<DraftQuoteItem>) => {
    onChange(items.map((item) => item.local_id === localId ? { ...item, ...patch } : item));
  };

  const moveItem = (draggedId: string, targetId: string) => {
    if (draggedId === targetId) {
      return;
    }

    const draggedIndex = items.findIndex((item) => item.local_id === draggedId);
    const targetIndex = items.findIndex((item) => item.local_id === targetId);

    if (draggedIndex === -1 || targetIndex === -1) {
      return;
    }

    const reorderedItems = [...items];
    const [draggedItem] = reorderedItems.splice(draggedIndex, 1);
    const targetItem = items[targetIndex];
    const adjustedTargetIndex = draggedIndex < targetIndex ? targetIndex - 1 : targetIndex;

    reorderedItems.splice(adjustedTargetIndex, 0, {
      ...draggedItem,
      phase: targetItem.phase ?? null,
      // When dropping across location groups, inherit the target's location.
      location_id: targetItem.location_id ?? draggedItem.location_id ?? null,
    });
    onChange(reorderedItems);
  };

  const removeItem = (localId: string) => {
    const next = items.filter((item) => item.local_id !== localId);
    const removed = items.find((item) => item.local_id === localId);
    onChange(next);

    // Empty-group auto-removal: if the removed item leaves its location group empty
    // (and the group wasn't the default), let the parent know so it can revert to
    // flat layout when only the default group remains.
    if (showLocationGroups && removed?.location_id) {
      const locationStillInUse = next.some((item) => item.location_id === removed.location_id);
      if (!locationStillInUse) {
        onRemoveLocationGroup?.(removed.location_id, 'empty-group');
      }
    }
  };

  const toggleSection = (sectionKey: string) => {
    setCollapsedSections((current) => ({
      ...current,
      [sectionKey]: !current[sectionKey],
    }));
  };

  const handleAddServiceForLocation = (service: CatalogPickerItem, locationId: string | null) => {
    const nextItem = createDraftQuoteItemFromService(service, currencyCode);
    nextItem.location_id = locationId ?? defaultLocation?.location_id ?? null;
    onChange([...items, nextItem]);
    setServicePickerValue('');
  };

  const handleAddCustomItemForLocation = (description: string, locationId: string | null) => {
    const nextItem = createCustomDraftQuoteItem({
      description,
      quantity: 1,
      unit_price: 0,
    });
    nextItem.location_id = locationId ?? defaultLocation?.location_id ?? null;
    onChange([...items, nextItem]);
    setServicePickerValue('');
  };

  const handleAddDiscount = () => {
    const numericValue = Number.parseFloat(discountValue || '0');
    if (Number.isNaN(numericValue) || numericValue <= 0) {
      return;
    }
    // A fixed discount is money in the quote currency: parse it at that
    // currency's exponent so zero-decimal currencies are not scaled by 100.
    const fixedAmountMinor = discountType === 'fixed' ? parseRateTextToMinorUnits(discountValue, currencyCode) : 0;
    if (fixedAmountMinor === null || (discountType === 'fixed' && fixedAmountMinor <= 0)) {
      return;
    }

    const discountItem = createDraftDiscountQuoteItem({
      description: discountType === 'percentage' ? `Discount (${numericValue}%)` : 'Discount',
      discount_type: discountType,
      discount_percentage: discountType === 'percentage' ? Math.round(numericValue) : null,
      fixed_amount: fixedAmountMinor,
      applies_to_item_id: discountTargetType === 'item' ? discountTargetValue || null : null,
      applies_to_service_id: discountTargetType === 'service' ? discountTargetValue || null : null,
    });

    onChange([...items, discountItem]);

    setDiscountValue(discountType === 'percentage' ? '10' : minorUnitsToRateText(0, currencyCode));
    setDiscountTargetType('quote');
    setDiscountTargetValue('');
  };

  const getDiscountTargetLabel = (item: DraftQuoteItem): string => {
    if (item.applies_to_item_id) {
      const target = items.find((i) => (i.quote_item_id ?? i.local_id) === item.applies_to_item_id);
      return target
        ? t('quoteLineItems.discounts.targets.namedItem', {
          defaultValue: 'on "{{name}}"',
          name: target.description,
        })
        : t('quoteLineItems.discounts.targets.specificItem', {
          defaultValue: 'on specific item',
        });
    }
    if (item.applies_to_service_id) {
      const target = items.find((i) => i.service_id === item.applies_to_service_id);
      return target
        ? t('quoteLineItems.discounts.targets.namedService', {
          defaultValue: 'on {{name}}',
          name: target.service_name || t('quoteLineItems.labels.service', { defaultValue: 'service' }),
        })
        : t('quoteLineItems.discounts.targets.specificService', {
          defaultValue: 'on specific service',
        });
    }
    return t('quoteLineItems.discounts.targets.fullQuote', {
      defaultValue: 'on full quote',
    });
  };

  const renderItemRows = (sectionItems: DraftQuoteItem[]) => {
    const discountAmounts = resolveDraftDiscountAmounts(items);
    const hiddenAmounts = resolveDraftHiddenAmounts(items);
    return sectionItems.map((item) => {
      const isDiscount = item.is_discount === true;
      const amountKey = item.quote_item_id ?? item.local_id;
      // `get` is null for a hidden amount, so only a missing entry means zero.
      const discountAmount = discountAmounts.has(amountKey) ? discountAmounts.get(amountKey)! : 0;
      const resolvedTotal = isDiscount
        ? discountAmount
        : (item.price_hidden ? null : item.quantity * (item.unit_price ?? 0));
      const dragClass = draggedItemId === item.local_id ? 'opacity-60' : '';
      const discountRowClass = isDiscount ? 'bg-amber-50/60 dark:bg-amber-950/20 border-l-2 border-l-amber-400' : '';

      return (
        <tr
          key={item.local_id}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (draggedItemId) {
            moveItem(draggedItemId, item.local_id);
          }
          setDraggedItemId(null);
        }}
        className={`${dragClass} ${discountRowClass}`.trim() || undefined}
      >
        <td className="px-cell-x py-list-row align-top text-lg text-muted-foreground">
          {/* Only the handle drags: a draggable row swallows click-drag text
              selection inside the row's inputs. */}
          <span
            draggable={!disabled}
            onDragStart={(event) => {
              setDraggedItemId(item.local_id);
              const transfer = event.dataTransfer;
              if (transfer) {
                transfer.setData('text/plain', item.local_id);
                transfer.effectAllowed = 'move';
              }
            }}
            onDragEnd={() => setDraggedItemId(null)}
            className="cursor-grab select-none"
            aria-label={t('quoteLineItems.columns.move', { defaultValue: 'Move' })}
          >
            ⋮⋮
          </span>
        </td>
        <td className="px-cell-x py-list-row align-top">
          <div className="space-y-toolbar">
            {isDiscount && (
              <Badge className="bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border-transparent">
                {t('quoteLineItems.discounts.badge', { defaultValue: 'Discount' })}
                {item.discount_type === 'percentage' ? ` (${item.discount_percentage}%)` : ''}
              </Badge>
            )}
            <div className="space-y-help">
              <Input
                value={item.description}
                onChange={(event) => updateItem(item.local_id, { description: event.target.value })}
                disabled={disabled}
              />
              <div className="text-xs text-muted-foreground">
                {isDiscount
                  ? getDiscountTargetLabel(item)
                  : (
                    <>
                      {item.service_name || t('quoteLineItems.labels.customItem', { defaultValue: 'Custom item' })}
                      {item.service_sku ? ` • ${item.service_sku}` : ''}
                      {item.unit_of_measure ? ` • ${item.unit_of_measure}` : ''}
                    </>
                  )
                }
              </div>
            </div>
            {renderProductDescription(item)}
            {!isDiscount && (
              <QuoteLineImage
                item={item}
                savedImage={item.quote_item_id ? lineImages[item.quote_item_id] : undefined}
                disabled={disabled}
                onChoose={(image_choice) => updateItem(item.local_id, { image_choice })}
              />
            )}
            {!isDiscount && (
              <UnitOfMeasureInput
                id={`quote-line-item-unit-${item.local_id}`}
                value={{ code: item.unit_code || '', label: item.unit_of_measure || '' }}
                onChange={(value: UnitSelection) => updateItem(item.local_id, { unit_of_measure: value.label, unit_code: value.code })}
                loadCustomUnits={listTenantUnitsOfMeasure}
                registerCustomUnit={registerTenantUnitOfMeasure}
                required={item.billing_method === 'usage'}
              />
            )}
            {!isDiscount && (
              <div className="space-y-fact">
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t('quoteLineItems.labels.phaseSection', { defaultValue: 'Phase / section' })}
                </div>
                <PhaseSectionInput
                  id={`quote-line-phase-${item.local_id}`}
                  value={item.phase ?? ''}
                  onCommit={(phase) => updateItem(item.local_id, { phase })}
                  placeholder={t('quoteLineItems.placeholders.phaseSection', {
                    defaultValue: 'e.g. Discovery, Rollout, Ongoing',
                  })}
                  disabled={disabled}
                />
              </div>
            )}
          </div>
        </td>
        <td className="px-cell-x py-list-row align-top text-muted-foreground">
          {isDiscount ? (
            <span className="text-xs text-amber-600 dark:text-amber-400">
              {item.discount_type === 'percentage'
                ? t('quoteLineItems.discounts.types.percentage', { defaultValue: 'Percentage' })
                : t('quoteLineItems.discounts.types.fixed', { defaultValue: 'Fixed' })}
            </span>
          ) : (
            <>
              {quoteBillingMethodLabel(item.billing_method, t) ?? '—'}
              {item.is_recurring && item.billing_frequency ? (
                <div className="mt-fact text-xs text-muted-foreground">
                  {formatBillingFrequency(item.billing_frequency)}
                </div>
              ) : null}
            </>
          )}
        </td>
        <td className="px-cell-x py-list-row align-top">
          {isDiscount ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            <div className="space-y-fact">
              <Checkbox
                id={`quote-line-optional-${item.local_id}`}
                checked={item.is_optional}
                label={t('quoteLineItems.labels.optional', { defaultValue: 'Optional' })}
                disabled={disabled}
                // An add-on starts unselected (excluded from the total until the
                // customer opts in); clearing Optional makes the row required.
                onChange={(event) => updateItem(item.local_id, {
                  is_optional: event.target.checked,
                  is_selected: !event.target.checked,
                })}
              />
              {item.is_optional ? (
                <Checkbox
                  id={`quote-line-preselected-${item.local_id}`}
                  checked={item.is_selected}
                  label={t('quoteLineItems.labels.preselected', { defaultValue: 'Pre-selected' })}
                  disabled={disabled}
                  onChange={(event) => updateItem(item.local_id, { is_selected: event.target.checked })}
                />
              ) : null}
              <Checkbox
                id={`quote-line-taxable-${item.local_id}`}
                checked={item.is_taxable !== false}
                label={t('quoteLineItems.labels.taxable', { defaultValue: 'Taxable' })}
                disabled={disabled}
                onChange={(event) => updateItem(item.local_id, { is_taxable: event.target.checked })}
              />
              {isTaxUnresolvedLine(item, rowTaxById) ? (
                <Badge id={`quote-line-tax-unresolved-${item.local_id}`} variant="warning">
                  {(() => {
                    const region = rowTaxById?.[draftTaxRowKey(item)]?.taxRegion ?? item.tax_region ?? '';
                    // No region: the default rate could not be provisioned, so there is no region to name.
                    if (!region) {
                      return t('quoteLineItems.taxUnresolved.badgeNoRegion', {
                        defaultValue: 'Default tax rate unavailable',
                      });
                    }
                    return t('quoteLineItems.taxUnresolved.badge', {
                      defaultValue: 'No tax rate for {{region}}',
                      region: taxRegionNames[region] || region,
                    });
                  })()}
                </Badge>
              ) : null}
              <Checkbox
                id={`quote-line-recurring-${item.local_id}`}
                checked={item.is_recurring}
                label={t('quoteLineItems.labels.recurring', { defaultValue: 'Recurring' })}
                disabled={disabled}
                onChange={(event) => updateItem(item.local_id, {
                  is_recurring: event.target.checked,
                  billing_frequency: event.target.checked ? (item.billing_frequency ?? 'monthly') : null,
                })}
              />
              {item.is_recurring ? (
                <CustomSelect
                  id={`quote-line-frequency-${item.local_id}`}
                  value={item.billing_frequency ?? 'monthly'}
                  onValueChange={(value) => updateItem(item.local_id, { billing_frequency: value })}
                  disabled={disabled}
                  options={billingFrequencyOptions}
                />
              ) : null}
            </div>
          )}
        </td>
        <td className="px-cell-x py-list-row align-top text-muted-foreground">
          {isDiscount && item.discount_type === 'percentage' ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            <InlineEditableValue
              displayValue={String(item.quantity)}
              value={Number(item.quantity)}
              disabled={disabled}
              onCommit={(quantity) => updateItem(item.local_id, { quantity: quantity || 1 })}
            />
          )}
        </td>
        <td className="px-cell-x py-list-row align-top text-muted-foreground">
          {isDiscount && item.discount_type === 'percentage' ? (
            <span className="text-xs text-muted-foreground">{item.discount_percentage}%</span>
          ) : item.price_hidden ? (
            <span className="text-sm">{formatMoney(null)}</span>
          ) : (
            <div className="space-y-fact">
              <InlineEditableValue
                displayValue={item.needs_price
                  ? t('quoteLineItems.labels.setPrice', { defaultValue: 'Set price' })
                  : formatMoney(item.unit_price ?? 0)}
                value={Number(minorUnitsToRateText(item.unit_price ?? 0, currencyCode))}
                currencyCode={currencyCode}
                disabled={disabled}
                highlight={item.needs_price}
                onCommit={(value, edited) => {
                  if (!edited) return;
                  const unitPrice = parseRateTextToMinorUnits(numberToText(value), currencyCode);
                  if (unitPrice == null || unitPrice < 0) return;
                  updateItem(item.local_id, { unit_price: unitPrice, needs_price: false });
                }}
              />
              {item.needs_price && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  {t('quoteLineItems.labels.noPriceInCurrency', {
                    defaultValue: 'No price in {{currencyCode}}',
                    currencyCode,
                  })}
                </p>
              )}
              {!isDiscount && item.service_item_kind === 'product' && item.cost != null && item.cost !== 0
                && !hiddenAmounts.nets.has(amountKey) && (() => {
                if (item.cost_currency && item.cost_currency !== currencyCode) {
                  return (
                    <Tooltip
                      content={t('quoteLineItems.markup.unavailableTooltip', {
                        defaultValue: 'Markup can\'t be calculated because cost is tracked in {{costCurrency}} and this quote is in {{quoteCurrency}}.',
                        costCurrency: item.cost_currency,
                        quoteCurrency: currencyCode,
                      })}
                    >
                      <span className="inline-flex items-center gap-fact text-xs text-muted-foreground">
                        <Info className="h-3 w-3" aria-hidden="true" />
                        {t('quoteLineItems.markup.unavailable', { defaultValue: 'Markup unavailable' })}
                      </span>
                    </Tooltip>
                  );
                }
                const effectiveUnitPrice = computeEffectiveUnitPrice(item, items);
                const markup = computeMarkupPercent(effectiveUnitPrice, item.cost, item.cost_currency, currencyCode);
                if (markup === null) return null;
                const colorClass = markup < 0
                  ? 'text-red-600 dark:text-red-400'
                  : markup === 0
                    ? 'text-muted-foreground'
                    : 'text-emerald-600 dark:text-emerald-400';
                return (
                  <p className={`text-xs ${colorClass}`}>
                    {t('quoteLineItems.markup.badge', {
                      defaultValue: '{{sign}}{{value}}% markup',
                      sign: markup >= 0 ? '+' : '',
                      value: markup.toFixed(1),
                    })}
                  </p>
                );
              })()}
            </div>
          )}
        </td>
        <td className={`px-cell-x py-list-row align-top font-medium ${isDiscount ? 'text-amber-700 dark:text-amber-400' : 'text-foreground'}`}>
          {isDiscount && resolvedTotal !== null ? `- ${formatMoney(resolvedTotal)}` : formatMoney(resolvedTotal)}
        </td>
        <td className="px-cell-x py-list-row align-top">
          <Button
            id={`quote-line-remove-${item.local_id}`}
            type="button"
            variant="outline"
            onClick={() => removeItem(item.local_id)}
            disabled={disabled}
          >
            {t('quoteLineItems.actions.remove', { defaultValue: 'Remove' })}
          </Button>
        </td>
      </tr>
    );
    });
  };

  const renderPhaseSections = (sections: QuotePhaseSection[], sectionKeyPrefix: string) => (
    <div className="space-y-block">
      {sections.map((section) => {
        const sectionKey = `${sectionKeyPrefix}:${section.key}`;
        const isCollapsed = collapsedSections[sectionKey] === true;

        return (
          <div key={sectionKey} className="overflow-hidden rounded-md border border-border">
            <Button
              id={`quote-section-toggle-${sectionKey}`}
              variant="ghost"
              size="row"
              className="justify-between bg-muted/40 font-normal"
              onClick={() => toggleSection(sectionKey)}
            >
              <div>
                <div className="text-sm font-semibold text-foreground">
                  {section.label || t('quoteLineItems.labels.ungroupedItems', { defaultValue: 'Ungrouped items' })}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t('quoteLineItems.labels.itemCount', {
                    count: section.items.length,
                    defaultValue_one: '{{count}} item',
                    defaultValue_other: '{{count}} items',
                  })}
                </div>
              </div>
              <span className="text-sm text-muted-foreground">{isCollapsed ? t('quoteLineItems.actions.expand', {
                defaultValue: 'Expand',
              }) : t('quoteLineItems.actions.collapse', {
                defaultValue: 'Collapse',
              })}</span>
            </Button>

            {!isCollapsed ? (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-border text-sm">
                  <thead className="bg-background text-left">
                    <tr>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.move', { defaultValue: 'Move' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.item', { defaultValue: 'Item' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.billing', { defaultValue: 'Billing' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.flags', { defaultValue: 'Flags' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.quantity', { defaultValue: 'Qty' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.unitPrice', { defaultValue: 'Unit price' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.total', { defaultValue: 'Total' })}</th>
                      <th className="px-cell-x py-list-row font-medium">{t('quoteLineItems.columns.actions', { defaultValue: 'Actions' })}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border bg-background">
                    {renderItemRows(section.items)}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );

  const renderServicePicker = (locationId: string | null, keySuffix: string) => (
    <div className="w-full max-w-md">
      <ServiceCatalogPicker
        value={servicePickerValue}
        selectedLabel=""
        onSelect={(service) => handleAddServiceForLocation(service, locationId)}
        onAddCustom={(description) => handleAddCustomItemForLocation(description, locationId)}
        disabled={disabled}
        currencyCode={currencyCode}
        pricingContext="quote"
        showProductImages
        placeholder={t('quoteLineItems.placeholders.servicePicker', { defaultValue: 'Search or type custom item name...' })}
      />
    </div>
  );

  /**
   * Every one of the client's locations already has a group, so "+ Add
   * location" has nothing left to seed. Reported instead of letting the button
   * swallow the click silently.
   */
  const allLocationsInUse = useMemo(() => {
    if (locations.length === 0) return false;
    const used = new Set<string>();
    for (const item of items) {
      if (item.location_id) used.add(item.location_id);
    }
    for (const extraId of extraGroupLocationIds) {
      if (extraId) used.add(extraId);
    }
    return locations.every((loc) => used.has(loc.location_id));
  }, [items, locations, extraGroupLocationIds]);

  const renderLocationGroupHeader = (group: LocationGroupEntry<DraftQuoteItem>, index: number) => {
    const pickerId = `quote-location-picker-${group.location_id ?? 'unassigned'}`;
    const isQuoteWideBand = isQuoteWideGroup(group);
    // The quote-wide band carries no number, so the numbered bands stay 1..n.
    const bandNumber = locationGroups
      .slice(0, index)
      .filter((candidate) => !isQuoteWideGroup(candidate)).length + 1;

    return (
      <div className="flex flex-col gap-toolbar rounded-t-md bg-muted/40 px-tile-x py-tile-y md:flex-row md:items-start md:justify-between">
        <div className="flex-1 space-y-label">
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {isQuoteWideBand
              ? t('quoteLineItems.locations.quoteWide', { defaultValue: 'Quote-wide' })
              : t('quoteLineItems.locations.groupHeading', {
                  defaultValue: 'Location {{index}}',
                  index: bandNumber,
                })}
          </div>
          {isQuoteWideBand ? null : (
            <div className="max-w-md">
              <LocationPicker
                id={pickerId}
                locations={locations}
                value={group.location_id}
                onChange={(nextLocationId) => {
                  if (!nextLocationId || nextLocationId === group.location_id) return;
                  if (onChangeLocationGroup) {
                    onChangeLocationGroup(group.location_id, nextLocationId);
                    return;
                  }
                  // Standalone fallback: move this band's items, swapping with
                  // the target band rather than merging the two.
                  onChange(relocateLocationGroup(items, group.location_id, nextLocationId));
                }}
                placeholder={t('quoteLineItems.locations.pickerPlaceholder', { defaultValue: 'Select a location' })}
                disabled={disabled}
                allowClear={false}
              />
            </div>
          )}
          {group.location ? (
            <LocationAddress location={group.location} showName={false} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {isQuoteWideBand
                ? t('quoteLineItems.locations.quoteWideHint', { defaultValue: 'Discounts apply across the quote, so they are not tied to a location.' })
                : t('quoteLineItems.locations.unassigned', { defaultValue: 'Items without a location are listed here until one is chosen.' })}
            </p>
          )}
        </div>
        {onRemoveLocationGroup && group.location_id ? (
          <div>
            <Button
              id={`quote-location-remove-${group.location_id}`}
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onRemoveLocationGroup(group.location_id, 'user')}
              disabled={disabled}
            >
              {t('quoteLineItems.locations.removeGroup', { defaultValue: 'Remove location' })}
            </Button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderLocationGroupSubtotal = (group: LocationGroupEntry<DraftQuoteItem>) => {
    const totals = calculateDraftNetTotals(group.items);
    return (
      <div className="flex flex-wrap items-center justify-end gap-toolbar border-t border-border bg-background/70 px-tile-x py-list-row text-sm">
        <span className="text-xs uppercase tracking-wide text-muted-foreground">
          {t('quoteLineItems.locations.subtotal', { defaultValue: 'Location subtotal' })}
        </span>
        <span className="font-semibold">
          {formatMoney(totals.subtotal === null || totals.discount_total === null ? null : totals.subtotal - totals.discount_total)}
        </span>
      </div>
    );
  };

  return (
    <section className="space-y-head">
      <div className="space-y-help">
        <div className="flex flex-wrap items-center gap-toolbar">
          {!showLocationGroups && renderServicePicker(defaultLocation?.location_id ?? null, 'root')}
          {isDiscountOpen ? (
            <Button
              id="quote-line-toggle-discount"
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsDiscountOpen(false)}
              disabled={disabled}
            >
              {t('quoteLineItems.actions.hideDiscount', { defaultValue: 'Hide discount' })}
            </Button>
          ) : (
            <CreateButton
              id="quote-line-toggle-discount"
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsDiscountOpen(true)}
              disabled={disabled}
              label={t('quoteLineItems.actions.addDiscount', { defaultValue: 'Add discount' })}
            />
          )}
          {onAddLocationGroup ? (
            <CreateButton
              id="quote-line-add-location"
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onAddLocationGroup()}
              disabled={disabled || locations.length < 2 || allLocationsInUse}
              label={t('quoteLineItems.locations.addLocationButton', { defaultValue: 'Add location' })}
            />
          ) : null}
        </div>
        {onAddLocationGroup && locations.length < 2 ? (
          <p className="text-xs text-muted-foreground">
            {t('quoteLineItems.locations.needMoreLocations', {
              defaultValue: 'This client only has one active location. Add a second location in Client settings to enable multi-site quoting.',
            })}
          </p>
        ) : null}
        {onAddLocationGroup && locations.length >= 2 && allLocationsInUse ? (
          <p id="quote-line-all-locations-in-use" className="text-xs text-muted-foreground">
            {t('quoteLineItems.locations.allLocationsInUse', {
              defaultValue: 'Every active location for this client already has a group on this quote.',
            })}
          </p>
        ) : null}
      </div>

      {isDiscountOpen && (
        <div className="grid gap-toolbar rounded-md border border-dashed border-amber-300 bg-amber-50/40 dark:border-amber-700 dark:bg-amber-950/20 p-tile lg:grid-cols-[1fr,1fr,1fr,1fr,auto]">
          <CustomSelect
            id="quote-discount-type"
            value={discountType}
            onValueChange={(value) => setDiscountType(value as 'percentage' | 'fixed')}
            disabled={disabled}
            options={[
              {
                value: 'percentage',
                label: t('quoteLineItems.discounts.percentage', { defaultValue: 'Percentage discount' }),
              },
              {
                value: 'fixed',
                label: t('quoteLineItems.discounts.fixed', { defaultValue: 'Fixed discount' }),
              },
            ]}
          />
          {discountType === 'percentage' ? (
            <NumericInput
              maxDecimals={0}
              min={0}
              value={textToNumber(discountValue)}
              onChange={(percent) => setDiscountValue(numberToText(percent))}
              disabled={disabled}
            />
          ) : (
            <CurrencyInput
              currencyCode={currencyCode}
              min={0}
              value={textToNumber(discountValue)}
              onChange={(amount) => setDiscountValue(numberToText(amount))}
              disabled={disabled}
            />
          )}
          <CustomSelect
            id="quote-discount-target-type"
            value={discountTargetType}
            onValueChange={(value) => {
              const nextTargetType = value as 'quote' | 'item' | 'service';
              setDiscountTargetType(nextTargetType);
              setDiscountTargetValue('');
            }}
            disabled={disabled}
            options={[
              {
                value: 'quote',
                label: t('quoteLineItems.discounts.fullQuote', { defaultValue: 'Whole quote' }),
              },
              {
                value: 'item',
                label: t('quoteLineItems.discounts.item', { defaultValue: 'Specific item' }),
              },
              {
                value: 'service',
                label: t('quoteLineItems.discounts.service', { defaultValue: 'Specific service' }),
              },
            ]}
          />
          {discountTargetType === 'item' ? (
            <CustomSelect
              id="quote-discount-target-item"
              value={discountTargetValue || undefined}
              onValueChange={(value) => setDiscountTargetValue(value)}
              disabled={disabled}
              placeholder={t('quoteLineItems.placeholders.selectItem', { defaultValue: 'Select item' })}
              options={itemTargetOptions.map((item) => ({
                value: item.local_id,
                label: item.description,
              }))}
            />
          ) : discountTargetType === 'service' ? (
            <CustomSelect
              id="quote-discount-target-service"
              value={discountTargetValue || undefined}
              onValueChange={(value) => setDiscountTargetValue(value)}
              disabled={disabled}
              placeholder={t('quoteLineItems.placeholders.selectService', { defaultValue: 'Select service' })}
              options={serviceTargetOptions}
            />
          ) : (
            <div className="flex min-h-control items-center rounded-md border border-dashed border-amber-300 dark:border-amber-700 px-inset-x text-sm text-muted-foreground">
              {t('quoteLineItems.discounts.fullQuoteSubtotal', {
                defaultValue: 'Applies to the full quote subtotal',
              })}
            </div>
          )}
          <CreateButton
            id="quote-line-add-discount"
            type="button"
            onClick={() => { handleAddDiscount(); setIsDiscountOpen(false); }}
            disabled={disabled}
            label={t('quoteLineItems.actions.addDiscount', { defaultValue: 'Add discount' })}
          />
        </div>
      )}

      {items.length === 0 && !showLocationGroups ? (
        <div className="rounded-md border border-dashed border-border p-empty text-center text-sm text-muted-foreground">
          {t('quoteLineItems.empty', {
            defaultValue: 'No line items yet. Use the catalog search above to add your first item.',
          })}
        </div>
      ) : showLocationGroups ? (
        <div className="space-y-block">
          {locationGroups.map((group, index) => (
            <div key={group.key} className="overflow-hidden rounded-md border border-border">
              {renderLocationGroupHeader(group, index)}
              <div className="border-t border-border p-tile space-y-head">
                {/* A catalog row added here would be sited anyway, so the
                    quote-wide band offers no picker. */}
                {isQuoteWideGroup(group) ? null : renderServicePicker(group.location_id ?? null, `loc-${group.key}`)}
                {group.items.length === 0 ? (
                  <div className="rounded-md border border-dashed border-border p-empty text-center text-sm text-muted-foreground">
                    {t('quoteLineItems.locations.emptyGroup', { defaultValue: 'No items yet for this location.' })}
                  </div>
                ) : (
                  renderPhaseSections(buildPhaseSections(group.items), `loc-${group.key}`)
                )}
              </div>
              {group.items.length > 0 && !isQuoteWideGroup(group) ? renderLocationGroupSubtotal(group) : null}
            </div>
          ))}
        </div>
      ) : (
        renderPhaseSections(phaseSections, 'root')
      )}
    </section>
  );
};

function buildPhaseSections(items: DraftQuoteItem[]): QuotePhaseSection[] {
  const grouped = new Map<string, QuotePhaseSection>();
  for (const item of items) {
    const key = getPhaseKey(item.phase);
    if (!grouped.has(key)) {
      grouped.set(key, {
        key,
        label: item.phase?.trim() || '',
        items: [],
      });
    }
    grouped.get(key)!.items.push(item);
  }
  return Array.from(grouped.values());
}

export default QuoteLineItemsEditor;
