'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Command } from 'cmdk';
import { Check, ChevronsUpDown, Loader2, Search } from 'lucide-react';
import type { VariantProps } from 'class-variance-authority';
import { cn } from '../lib/utils';
import { Button, buttonVariants } from './Button';
import { FIELD_LABEL_CLASS, RequiredMark } from './FieldParts';
import { FormFieldBoundary, useFormFieldControl } from './FormFieldContext';
import { FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { useTranslation } from '../lib/i18n/client';

export interface SelectOption {
  value: string;
  label: string;
  /** Muted second line under the label; omit to keep the row single-line. */
  secondaryLabel?: React.ReactNode;
  disabled?: boolean;
  /** Native tooltip for the row (e.g. why it is disabled). */
  title?: string;
  /** Leading visual (avatar, logo) rendered before the label. */
  icon?: React.ReactNode;
  /** Trailing visual after the label (e.g. tag badges). */
  trailing?: React.ReactNode;
  badge?: {
    text: string;
    variant?: 'default' | 'primary' | 'secondary' | 'success' | 'warning' | 'danger';
  };
}

type LoadOptionsResult = {
  options: SelectOption[];
  total: number;
};

type ButtonVariant = VariantProps<typeof buttonVariants>['variant'];
type ButtonSize = VariantProps<typeof buttonVariants>['size'];

// Overlay flip estimates, mirroring the in-memory ClientPicker: the search row, the
// optional filter row and the optional footer surround the scrollable list.
const SEARCH_ROW_HEIGHT = 53;
const HEADER_ROW_HEIGHT = 56;
const FOOTER_ROW_HEIGHT = 49;
const MIN_LIST_HEIGHT = 150;
const MAX_LIST_HEIGHT = 320;

interface AsyncSearchableSelectBaseProps {
  loadOptions: (args: { search: string; page: number; limit: number }) => Promise<LoadOptionsResult>;
  limit?: number;
  placeholder?: string;
  selectedLabel?: string;
  className?: string;
  disabled?: boolean;
  label?: string;
  id?: string;
  required?: boolean;
  emptyMessage?: string;
  dropdownMode?: 'inline' | 'overlay';
  /** Overlay mode only: the panel is at least this wide, even under a narrower trigger. */
  overlayMinWidth?: number;
  /**
   * Overlay mode only: open above the trigger when there is no room below, and cap the list at
   * the space that is actually free (overriding `maxListHeight`).
   */
  overlayFlip?: boolean;
  searchPlaceholder?: string;
  autoFocusSearch?: boolean;
  maxListHeight?: string;
  portalContainer?: Element | null;
  debounceMs?: number;
  showMoreIndicator?: boolean;
  /** Content rendered below the scrollable list, always visible (sticky footer). */
  footerContent?: (args: { search: string; close: () => void }) => React.ReactNode;
  /** Content rendered between the search input and the list (e.g. filter controls). Mounted only while open. */
  headerContent?: React.ReactNode;
  /** Overrides the DOM id of the trigger button (defaults to the registered automation id). */
  triggerId?: string;
  /** Leading visual shown on the trigger next to the selected label. */
  selectedIcon?: React.ReactNode;
  /** Trailing visual after the selected value (e.g. tag badges). */
  selectedTrailing?: React.ReactNode;
  /** Trigger sizes itself to its content instead of filling the row. */
  fitContent?: boolean;
  triggerVariant?: ButtonVariant;
  triggerSize?: ButtonSize;
  /** Extra classes for the trigger button only (the root `className` also lands there). */
  triggerClassName?: string;
  /** `data-automation-type` for the trigger button; the root keeps its own. */
  triggerDataAutomationType?: string;
}

/** One value: picking a row commits it and closes the list. */
interface AsyncSearchableSingleProps {
  value: string;
  onChange: (value: string, option?: SelectOption) => void;
  values?: undefined;
  onValuesChange?: undefined;
}

/**
 * Many values: picking a row toggles it and the list stays open. The trigger shows `selectedLabel`
 * (the caller owns the wording: a name, a count) once anything is selected, and the footer gains a
 * Clear action. Rows are never fetched for selected values that are off the loaded page; the caller
 * hydrates labels for those.
 */
interface AsyncSearchableMultiProps {
  values: string[];
  onValuesChange: (values: string[]) => void;
  value?: undefined;
  onChange?: undefined;
}

export type AsyncSearchableSelectProps = AsyncSearchableSelectBaseProps &
  (AsyncSearchableSingleProps | AsyncSearchableMultiProps);

export function AsyncSearchableSelect({
  value: singleValue,
  onChange,
  values,
  onValuesChange,
  loadOptions,
  limit = 10,
  placeholder,
  selectedLabel,
  className = '',
  disabled = false,
  label: ownLabel,
  id,
  required: ownRequired = false,
  emptyMessage,
  dropdownMode = 'inline',
  overlayMinWidth,
  overlayFlip = false,
  searchPlaceholder,
  autoFocusSearch = true,
  maxListHeight = '15rem',
  portalContainer,
  debounceMs = 300,
  showMoreIndicator = true,
  footerContent,
  headerContent,
  selectedIcon,
  selectedTrailing,
  triggerId,
  fitContent = false,
  triggerVariant = 'outline',
  triggerSize,
  triggerClassName,
  triggerDataAutomationType,
}: AsyncSearchableSelectProps & AutomationProps): React.JSX.Element {
  const { t } = useTranslation();
  const generatedId = useId();
  const controlId = triggerId || id || generatedId;
  const field = useFormFieldControl(controlId);
  const label = field.labelText ?? ownLabel;
  const required = ownRequired || field.required;
  const isMulti = values !== undefined;
  const selectedValues = useMemo(
    () => (values !== undefined ? values : singleValue ? [singleValue] : []),
    [values, singleValue],
  );
  // Single mode keeps its string; multi mode has no one value, so the trigger keys off the list.
  const value = isMulti ? (selectedValues.length > 0 ? selectedValues.join(',') : '') : (singleValue ?? '');
  const isSelected = (optionValue: string) => selectedValues.includes(optionValue);
  const resolvedPlaceholder = placeholder ?? t('form.selectPlaceholder', { defaultValue: 'Select...' });
  const resolvedEmptyMessage = emptyMessage ?? t('form.noResults', { defaultValue: 'No results found' });
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [options, setOptions] = useState<SelectOption[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasLoadError, setHasLoadError] = useState(false);

  const pageRef = useRef(1);
  const requestGenerationRef = useRef(0);
  // Term the rendered options were loaded for; null until a load lands.
  const loadedTermRef = useRef<string | null>(null);
  const inFlightTermRef = useRef<string | null>(null);
  // Term an Enter is waiting on: the top result is selected once that term's options arrive.
  const pendingEnterTermRef = useRef<string | null>(null);
  const selectOptionRef = useRef<(option: SelectOption) => void>(() => {});
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [overlayPosition, setOverlayPosition] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    listMaxHeight?: number;
  } | null>(null);

  const selectedOption = useMemo(() => {
    if (isMulti || !value) return undefined;
    return options.find((o) => o.value === value);
  }, [options, value, isMulti]);

  const resolvedSearchPlaceholder =
    searchPlaceholder ?? t('form.searchPlaceholder', { defaultValue: 'Search...' });

  const { automationIdProps, updateMetadata } = useAutomationIdAndRegister<FormFieldComponent>({
    type: 'formField',
    fieldType: 'select',
    id,
    label,
    value: value || '',
    disabled,
    required,
    options,
  });

  useEffect(() => {
    if (!updateMetadata) return;
    updateMetadata({
      value: value || '',
      label,
      disabled,
      required,
      options,
    });
  }, [updateMetadata, value, disabled, label, required, options]);

  const getResolvedPortalContainer = useCallback((): Element | null => {
    if (typeof document === 'undefined') return null;
    if (portalContainer) return portalContainer;
    const trigger = triggerRef.current;
    const dialog = trigger?.closest?.('[role="dialog"]');
    return dialog ?? document.body;
  }, [portalContainer]);

  // Booleans, not the nodes: a new header/footer element on every render would make
  // updateOverlayPosition unstable and the reposition effect would loop.
  const hasHeaderContent = !!headerContent;
  // The multi-select Clear row also lives in the footer area.
  const hasFooterContent = !!footerContent || (isMulti && selectedValues.length > 0);

  const updateOverlayPosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const container = getResolvedPortalContainer();
    const bounds =
      !container || container === document.body
        ? { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight }
        : container.getBoundingClientRect();

    // LEVERAGE: pattern dropdown-overlay-position — ContactPicker and the in-memory ClientPicker hand-roll the same widen-and-clamp math.
    const margin = 16;
    const width = Math.max(rect.width, Math.min(overlayMinWidth ?? 0, bounds.width - margin * 2));
    let left = rect.left - bounds.left;
    // A panel wider than its trigger right-aligns to it rather than running off the edge.
    if (width > rect.width && left + width > bounds.width - margin) {
      left = Math.max(margin, rect.right - bounds.left - width);
    }

    if (!overlayFlip) {
      setOverlayPosition({
        top: rect.bottom - bounds.top + 4,
        left,
        width,
      });
      return;
    }

    // Space is measured against the viewport; coordinates stay relative to the portal container.
    const chromeHeight =
      SEARCH_ROW_HEIGHT + (hasHeaderContent ? HEADER_ROW_HEIGHT : 0) + (hasFooterContent ? FOOTER_ROW_HEIGHT : 0);
    const spaceBelow = window.innerHeight - rect.bottom - 4 - margin;
    const spaceAbove = rect.top - 4 - margin;
    const showAbove = spaceBelow < chromeHeight + MIN_LIST_HEIGHT && spaceAbove > spaceBelow;
    const available = (showAbove ? spaceAbove : spaceBelow) - chromeHeight;

    setOverlayPosition({
      top: showAbove ? undefined : rect.bottom - bounds.top + 4,
      bottom: showAbove ? bounds.top + bounds.height - rect.top + 4 : undefined,
      left,
      width,
      listMaxHeight: Math.max(MIN_LIST_HEIGHT, Math.min(MAX_LIST_HEIGHT, available)),
    });
  }, [getResolvedPortalContainer, overlayMinWidth, overlayFlip, hasHeaderContent, hasFooterContent]);

  // Closing must not strand the keyboard on a removed panel, so focus goes back to the
  // trigger - but only when it would otherwise be lost, never stealing it from whatever
  // the user just clicked outside.
  const closeAndRestoreFocus = useCallback(() => {
    const active = document.activeElement;
    const focusWasInPanel = !active || active === document.body || !!contentRef.current?.contains(active);
    setOpen(false);
    if (focusWasInPanel) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open || disabled || dropdownMode !== 'overlay') return;
    updateOverlayPosition();

    const handle = () => updateOverlayPosition();
    window.addEventListener('resize', handle);
    window.addEventListener('scroll', handle, true);

    return () => {
      window.removeEventListener('resize', handle);
      window.removeEventListener('scroll', handle, true);
    };
  }, [open, disabled, dropdownMode, updateOverlayPosition]);

  useEffect(() => {
    if (!open || disabled) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      // Radix selects/popovers rendered in headerContent portal outside contentRef.
      if (
        target instanceof Element &&
        target.closest('[data-radix-select-content], [data-radix-popper-content-wrapper]')
      ) {
        return;
      }
      if (
        triggerRef.current &&
        !triggerRef.current.contains(target) &&
        contentRef.current &&
        !contentRef.current.contains(target)
      ) {
        closeAndRestoreFocus();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [open, disabled, closeAndRestoreFocus]);

  // Escape belongs to the top-most layer: while this dropdown is open it must
  // dismiss the list only. Radix dismissable layers (Dialog, Drawer) listen for
  // Escape on `document` in the capture phase, so a React handler on the input
  // or the trigger cannot stop them and the surrounding dialog closes too -
  // taking any unsaved edits with it. A window-capture listener runs first.
  useEffect(() => {
    if (!open || disabled) return;

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A select list or popover opened from headerContent (the client picker's status,
      // type and tag filters) is the layer above this panel: let Radix dismiss just that
      // one, the same exemption the outside-click handler makes. A layer that wraps this
      // control instead of sitting on top of it (an inline dropdown inside a popover) is
      // below us and still loses Escape to the panel.
      const target = event.target;
      const layer =
        target instanceof Element
          ? target.closest('[data-radix-select-content], [data-radix-popper-content-wrapper]')
          : null;
      if (layer && !layer.contains(contentRef.current) && !layer.contains(triggerRef.current)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };

    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [open, disabled]);

  const resolvedMaxListHeight =
    dropdownMode === 'overlay' && overlayPosition?.listMaxHeight != null
      ? `${overlayPosition.listMaxHeight}px`
      : maxListHeight;

  useEffect(() => {
    if (open) return;
    setSearch('');
    setHasLoadError(false);
    pendingEnterTermRef.current = null;
  }, [open]);

  useEffect(() => {
    loadedTermRef.current = null;
  }, [loadOptions]);

  const fetchOptions = useCallback(
    async (term: string, page: number) => {
      const generation = ++requestGenerationRef.current;
      if (page === 1) {
        inFlightTermRef.current = term;
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setHasLoadError(false);
      try {
        const result = await loadOptions({ search: term, page, limit });
        if (generation !== requestGenerationRef.current) return;
        if (page === 1) {
          setOptions(result.options);
        } else {
          setOptions((prev) => [...prev, ...result.options]);
        }
        setTotal(result.total);
        pageRef.current = page;
        if (page === 1) {
          loadedTermRef.current = term;
          if (pendingEnterTermRef.current === term) {
            pendingEnterTermRef.current = null;
            const first = result.options.find((o) => !o.disabled);
            if (first) selectOptionRef.current(first);
          }
        }
      } catch (e) {
        if (generation !== requestGenerationRef.current) return;
        console.error('[AsyncSearchableSelect] Failed to load options:', e);
        if (page === 1) {
          setOptions([]);
          setTotal(0);
          loadedTermRef.current = term;
          pendingEnterTermRef.current = null;
        }
        setHasLoadError(true);
      } finally {
        if (generation === requestGenerationRef.current) {
          inFlightTermRef.current = null;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [loadOptions, limit]
  );

  // Reset to page 1 when search term changes or dropdown opens
  useEffect(() => {
    if (!open || disabled) return;

    pageRef.current = 1;
    const t = window.setTimeout(() => {
      fetchOptions(search.trim(), 1);
    }, debounceMs);

    return () => window.clearTimeout(t);
  }, [open, disabled, search, debounceMs, fetchOptions]);

  const hasMore = showMoreIndicator && total > options.length;

  // Load next page on scroll to bottom (infinite scroll)
  const fetchNextPage = useCallback(() => {
    if (loadingMore || loading || !hasMore) return;
    fetchOptions(search.trim(), pageRef.current + 1);
  }, [loadingMore, loading, hasMore, search, fetchOptions]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || !open) return;

    // Command.List may wrap content in a nested scrollable div
    const scrollEl = list.querySelector('[role="listbox"]')?.parentElement ?? list;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollEl;
      if (scrollHeight - scrollTop - clientHeight < 40) {
        fetchNextPage();
      }
    };

    scrollEl.addEventListener('scroll', handleScroll, { passive: true });
    return () => scrollEl.removeEventListener('scroll', handleScroll);
  }, [open, fetchNextPage]);

  const selectOption = (option: SelectOption) => {
    if (option.disabled) return;
    if (isMulti) {
      onValuesChange!(
        isSelected(option.value)
          ? selectedValues.filter((v) => v !== option.value)
          : [...selectedValues, option.value],
      );
      return;
    }
    onChange!(option.value, option);
    closeAndRestoreFocus();
  };
  useEffect(() => {
    selectOptionRef.current = selectOption;
  });

  // A barcode scanner (or a fast typist) sends Enter inside the debounce window, while the
  // list still shows an earlier term's options. Never select from that list: load the typed
  // term now and select its top result.
  const handleCommandKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    const term = search.trim();
    if (loadedTermRef.current === term) return;
    e.preventDefault();
    pendingEnterTermRef.current = term;
    if (inFlightTermRef.current !== term) void fetchOptions(term, 1);
  };

  const dropdown = (
    <div
      ref={contentRef}
      className={cn(
        dropdownMode === 'overlay'
          ? 'bg-white dark:bg-[rgb(var(--color-card))] rounded-md shadow-lg border border-gray-200 dark:border-[rgb(var(--color-border-200))] overflow-hidden'
          : 'rounded-md border border-gray-200 dark:border-[rgb(var(--color-border-200))] bg-white dark:bg-[rgb(var(--color-card))] shadow-md overflow-hidden'
      )}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <Command className="w-full h-full" shouldFilter={false} onKeyDown={handleCommandKeyDown}>
        <div className="flex items-center border-b px-3 py-2">
          <Search className="mr-2 h-4 w-4 shrink-0 opacity-50" />
          <Command.Input
            autoFocus={autoFocusSearch}
            value={search}
            onValueChange={(next) => {
              pendingEnterTermRef.current = null;
              setSearch(next);
            }}
            className="flex h-9 w-full rounded-md bg-transparent py-3 text-sm outline-none placeholder:text-[rgb(var(--color-text-400))]"
            placeholder={resolvedSearchPlaceholder}
          />
          {loading && <Loader2 className="ml-2 h-4 w-4 animate-spin text-[rgb(var(--color-text-300))]" />}
        </div>

        {headerContent}

        <Command.List ref={listRef} className="overflow-y-auto overscroll-contain p-1" style={{ maxHeight: resolvedMaxListHeight }}>
          {hasLoadError ? (
            <div className="py-empty text-center text-sm text-red-600">{t('messages.loadError', { defaultValue: 'Failed to load data' })}</div>
          ) : options.length > 0 ? (
            <>
              {options.map((option) => (
                <Command.Item
                  key={option.value}
                  value={option.value}
                  title={option.title}
                  disabled={option.disabled}
                  onSelect={() => selectOption(option)}
                  aria-disabled={option.disabled || undefined}
                  className={cn(
                    'flex items-center px-2 py-1.5 text-sm rounded-sm',
                    option.disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                    'hover:bg-[rgb(var(--color-border-100))]',
                    'aria-selected:bg-[rgb(var(--color-border-100))]',
                    isSelected(option.value) && 'bg-[rgb(var(--color-border-100))]'
                  )}
                >
                  {/* cmdk overwrites `id` on Command.Item, so the stable option id lives on this child; clicks bubble to the item. */}
                  <span
                    id={id ? `${id}-option-${option.value}` : undefined}
                    className="flex-1 flex items-center gap-2 min-w-0"
                  >
                    {option.icon}
                    {option.badge && (
                      <span className={cn(
                        'inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium',
                        option.badge.variant === 'primary' && 'chip-primary',
                        option.badge.variant === 'secondary' && 'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-600))]',
                        option.badge.variant === 'success' && 'bg-[rgb(var(--badge-success-bg))] text-[rgb(var(--badge-success-text))]',
                        option.badge.variant === 'warning' && 'bg-[rgb(var(--badge-warning-bg))] text-[rgb(var(--badge-warning-text))]',
                        option.badge.variant === 'danger' && 'bg-[rgb(var(--badge-error-bg))] text-[rgb(var(--badge-error-text))]',
                        (!option.badge.variant || option.badge.variant === 'default') && 'bg-[rgb(var(--badge-info-bg))] text-[rgb(var(--badge-info-text))]'
                      )}>
                        {option.badge.text}
                      </span>
                    )}
                    <span className="flex-1 min-w-0">
                      <span className="block truncate">{option.label}</span>
                      {option.secondaryLabel && (
                        <span className="block truncate text-xs text-[rgb(var(--color-text-400))]">
                          {option.secondaryLabel}
                        </span>
                      )}
                    </span>
                    {option.trailing}
                  </span>
                  {isSelected(option.value) && <Check className="w-4 h-4 text-primary-600" aria-label={t('form.selected', { defaultValue: 'Selected' })} />}
                </Command.Item>
              ))}

              {hasMore && (
                <div className="flex items-center justify-center gap-2 px-2 py-2 text-xs text-[rgb(var(--color-text-400))]">
                  {loadingMore && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[rgb(var(--color-text-300))]" />
                  )}
                  <span>
                    {t('form.showingOfTotal', {
                      defaultValue: 'Showing {{shown}} of {{total}} — type to narrow',
                      shown: options.length,
                      total,
                    })}
                  </span>
                </div>
              )}
            </>
          ) : (
            <div className="py-empty text-center text-sm text-[rgb(var(--color-text-400))]">{resolvedEmptyMessage}</div>
          )}
        </Command.List>

        {(footerContent || (isMulti && selectedValues.length > 0)) && (
          <div className="border-t border-gray-200 dark:border-[rgb(var(--color-border-200))]">
            {isMulti && selectedValues.length > 0 && (
              <Button
                id={`${id ?? "async-searchable-select"}-clear`}
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start rounded-none"
                onClick={() => onValuesChange!([])}
              >
                {t('actions.clear', { defaultValue: 'Clear' })}
              </Button>
            )}
            {footerContent?.({ search, close: () => setOpen(false) })}
          </div>
        )}
      </Command>
    </div>
  );

  return (
    /* `className` was declared, destructured and then applied to nothing —
       ServiceCatalogPicker forwards it faithfully into the void. It lands on
       the root, which is also the only way a caller can undo the margin below:
       that margin assumes a stacked form, and in a horizontal row it pushes
       the control 16px above the baseline of whatever sits beside it. */
    <div
      className={cn(label && !field.inField ? 'mb-field' : '', fitContent ? 'inline-block' : '', className)}
      // The label of a field points at the trigger, so there the trigger alone carries the id.
      id={field.inField && !triggerId ? undefined : id}
      data-automation-type="async-searchable-select"
    >
      {label && !field.inField && (
        <label className={cn(FIELD_LABEL_CLASS, 'mb-label')}>
          {required && <RequiredMark />}
          {label}
        </label>
      )}

      <div className="relative">
        <Button
          ref={triggerRef}
          type="button"
          variant={triggerVariant}
          size={triggerSize}
          role="combobox"
          aria-expanded={open}
          className={cn(
            fitContent ? 'w-auto' : 'w-full',
            // Leaves room for a 24px picture at the smallest standard height. On the text baseline
            // that picture would make the box around the button taller than the button.
            'justify-between py-0.5 align-middle',
            disabled && 'opacity-50 cursor-not-allowed',
            className,
            triggerClassName
          )}
          onClick={() => !disabled && setOpen(!open)}
          onKeyDown={(e) => {
            if (disabled) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setOpen(true);
            }
          }}
          disabled={disabled}
          {...automationIdProps}
          {...(triggerId || field.inField ? { id: controlId } : {})}
          aria-labelledby={field.labelId}
          {...field.aria}
          {...(triggerDataAutomationType ? { 'data-automation-type': triggerDataAutomationType } : {})}
        >
          <span className="flex items-center gap-2 min-w-0">
            {value ? selectedIcon : null}
            <span className={cn('truncate', !value && 'text-[rgb(var(--color-text-300))]')}>
              {selectedOption?.label ?? selectedLabel ?? (value && !isMulti ? value : resolvedPlaceholder)}
            </span>
            {value ? selectedTrailing : null}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>

        {open && !disabled && dropdownMode === 'inline' && <div className="absolute z-50 w-full mt-1"><FormFieldBoundary>{dropdown}</FormFieldBoundary></div>}

        {open &&
          !disabled &&
          dropdownMode === 'overlay' &&
          overlayPosition &&
          typeof document !== 'undefined' &&
          (() => {
            const container = getResolvedPortalContainer();
            if (!container) return null;

            const overlayNode = (
              <div
                className="z-[99999]"
                style={{
                  position: container === document.body ? 'fixed' : 'absolute',
                  top: overlayPosition.top,
                  bottom: overlayPosition.bottom,
                  left: overlayPosition.left,
                  width: overlayPosition.width,
                  marginTop: 0,
                }}
              >
                <FormFieldBoundary>{dropdown}</FormFieldBoundary>
              </div>
            );

            return createPortal(overlayNode, container);
          })()}
      </div>
    </div>
  );
}

export default AsyncSearchableSelect;
