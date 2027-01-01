'use client';

import React, { useState, useEffect, useId, useSyncExternalStore, useRef } from 'react';
import * as RadixSelect from '@radix-ui/react-select';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useModality } from './ModalityContext';
import { AutomationProps } from '../ui-reflection/types';
import { Button } from './Button';
import { CreateButton } from './CreateButton';
import { FormFieldBoundary, useFormFieldControl } from './FormFieldContext';
import Spinner from './Spinner';
import { useTranslation } from '../lib/i18n/client';

// Hook to detect if we're on the client (after hydration)
const emptySubscribe = () => () => {};
function useIsClient() {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );
}

export interface TreeSelectOption<T extends string = string> {
  label: string | React.ReactNode;
  value: string;
  type: T;
  children?: TreeSelectOption<T>[];
  excluded?: boolean;
  selected?: boolean;
}

export interface TreeSelectPath {
  [key: string]: string;
}

export type TreeSelectMode = 'include' | 'exclude';

// Recursively test whether any option in the tree satisfies a predicate.
function optionTreeHas<T extends string>(
  opts: TreeSelectOption<T>[],
  pred: (o: TreeSelectOption<T>) => boolean
): boolean {
  return opts.some((o) => pred(o) || (o.children ? optionTreeHas(o.children, pred) : false));
}

interface TreeSelectProps<T extends string = string> extends AutomationProps {
  options: TreeSelectOption<T>[];
  value: string;
  onValueChange: (value: string, type: T, excluded: boolean, path?: TreeSelectPath) => void;
  placeholder?: string;
  selectedDisplayLabel?: React.ReactNode;
  className?: string;
  disabled?: boolean;
  label?: string;
  selectedClassName?: string;
  hoverClassName?: string;
  triggerClassName?: string;
  contentClassName?: string;
  multiSelect?: boolean;
  showExclude?: boolean;
  showReset?: boolean;
  allowEmpty?: boolean;
  modal?: boolean;
  onAddNew?: () => void;
  addNewLabel?: string;
  showSearch?: boolean;
  searchPlaceholder?: string;
  searchInputId?: string;
  // When set, a single Include/Exclude mode toggle is shown at the top of the dropdown
  // instead of per-row include + exclude controls. Each row then toggles membership in
  // the active mode's set, avoiding contradictory "include some / exclude others" state.
  modeToggle?: boolean;
  // Called when the user switches mode; the parent should clear the opposite set.
  onModeChange?: (mode: TreeSelectMode) => void;
  // Arbitrary content rendered in the dropdown header (e.g. an active/inactive filter).
  headerContent?: React.ReactNode;
  // Ancestors of the current selection, as handed back by onValueChange. Needed when the
  // same value appears under several branches (project task statuses are shared across
  // phases) — without it the trigger label shows the first match's ancestors.
  selectedPath?: TreeSelectPath;
}

function TreeSelect<T extends string>({
  options = [],
  value,
  onValueChange,
  placeholder,
  selectedDisplayLabel,
  className,
  disabled,
  label,
  selectedClassName = 'bg-[rgb(var(--color-table-selected))]',
  hoverClassName = 'hover:bg-[rgb(var(--color-primary-500)/0.08)]',
  triggerClassName = 'hover:border-[rgb(var(--color-border-400))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent',
  contentClassName = 'bg-[rgb(var(--color-card))] rounded-md shadow-lg border border-[rgb(var(--color-border-200))]',
  multiSelect = false,
  showExclude = false,
  showReset = false,
  allowEmpty = false,
  modal,
  onAddNew,
  addNewLabel,
  showSearch = false,
  searchPlaceholder,
  searchInputId,
  modeToggle = false,
  onModeChange,
  headerContent,
  selectedPath,
}: TreeSelectProps<T>): React.JSX.Element {
  const { t } = useTranslation();
  const triggerId = useId();
  const field = useFormFieldControl(triggerId);
  const ownLabel = field.inField ? undefined : label;
  const { modal: parentModal } = useModality();
  const isClient = useIsClient();
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
  const [isOpen, setIsOpen] = useState(false);
  const [selectedValue, setSelectedValue] = useState(value);
  const [displayLabel, setDisplayLabel] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  // Include/Exclude mode (only used when modeToggle is enabled). Seed from the current
  // selection so an exclude-only filter opens in Exclude mode.
  const [selectMode, setSelectMode] = useState<TreeSelectMode>(() =>
    optionTreeHas(options, (o) => !!o.excluded) && !optionTreeHas(options, (o) => !!o.selected)
      ? 'exclude'
      : 'include'
  );

  // Explicit prop overrides parent modality context
  const isModal = modal !== undefined ? modal : parentModal;

  // Track when we're handling internal clicks to prevent Radix from closing prematurely
  const isHandlingInternalClick = useRef(false);

  // Track if this is the initial mount - only auto-expand parents on first render
  const hasInitializedRef = useRef(false);

  // Find the selected option and its ancestors
  const findSelectedOptionWithPath = (
    opts: TreeSelectOption<T>[],
    targetValue: string,
    parentPath: TreeSelectOption<T>[] = []
  ): { option: TreeSelectOption<T>; path: TreeSelectOption<T>[] } | undefined => {
    for (const opt of opts) {
      const currentPath = [...parentPath, opt];
      if (opt.value === targetValue) {
        return { option: opt, path: currentPath };
      }
      if (opt.children) {
        const found = findSelectedOptionWithPath(opt.children, targetValue, currentPath);
        if (found) return found;
      }
    }
    return undefined;
  };

  // Same search, but only through branches whose ancestors agree with the caller-supplied
  // path, so a value that exists under several branches resolves to the selected one.
  const findSelectedOptionAlongPath = (
    opts: TreeSelectOption<T>[],
    targetValue: string,
    path: TreeSelectPath,
    parentPath: TreeSelectOption<T>[] = []
  ): { option: TreeSelectOption<T>; path: TreeSelectOption<T>[] } | undefined => {
    for (const opt of opts) {
      const expected = path[opt.type];
      if (expected !== undefined && expected !== opt.value) continue;
      const currentPath = [...parentPath, opt];
      if (opt.value === targetValue) {
        return { option: opt, path: currentPath };
      }
      if (opt.children) {
        const found = findSelectedOptionAlongPath(opt.children, targetValue, path, currentPath);
        if (found) return found;
      }
    }
    return undefined;
  };

  // Update expanded items and display label when value changes
  useEffect(() => {
    if (!Array.isArray(options)) {
      console.error('TreeSelect: options is not an array', options);
      return;
    }

    // If value is empty, clear selection and label
    if (!value) {
      setSelectedValue('');
      setDisplayLabel('');
      if (!hasInitializedRef.current) {
        setExpandedItems(new Set());
        hasInitializedRef.current = true;
      }
      return;
    }

    // Otherwise, find and reflect the selected option
    setSelectedValue(value);
    const result =
      (selectedPath ? findSelectedOptionAlongPath(options, value, selectedPath) : undefined) ??
      findSelectedOptionWithPath(options, value);
    if (result) {
      // Only auto-expand parent nodes on initial mount, not on subsequent renders
      // This allows users to collapse categories while keeping their selection
      if (!hasInitializedRef.current) {
        setExpandedItems(prev => {
          const next = new Set(prev);
          result.path.forEach((p: TreeSelectOption<T>): void => {
            next.add(p.value);
          });
          return next;
        });
        hasInitializedRef.current = true;
      }

      // Build the path object (not used directly here, but kept for parity)
      const pathObj: TreeSelectPath = {};
      result.path.forEach((opt: TreeSelectOption<T>): void => {
        pathObj[opt.type] = opt.value;
      });

      // Set display label to show the full path
      const labels = result.path.map((p: TreeSelectOption<T>): string => {
        if (typeof p.label === 'string') {
          return p.label;
        }
        // If label is JSX (e.g., with ITIL badge), extract the text content
        if (React.isValidElement(p.label)) {
          const labelProps = p.label.props as { children?: React.ReactNode };
          if (labelProps.children) {
            const children = labelProps.children;
            if (Array.isArray(children)) {
              // Find the text content (usually the first string element)
              const textContent = children.find(child => typeof child === 'string');
              if (textContent) return textContent;
            } else if (typeof children === 'string') {
              return children;
            }
          }
        }
        return ''; // Don't fall back to value (UUID)
      });
      setDisplayLabel(labels.filter(l => l).join(' > '));
    }
  }, [value, options, selectedPath]);

  // Keep the mode in sync when the filter opens with a one-sided selection (e.g. a
  // persisted exclude-only filter). Only corrects a clear mismatch, so it never fights
  // a manual toggle made while no items are selected.
  useEffect(() => {
    if (!modeToggle) return;
    const hasInc = optionTreeHas(options, (o) => !!o.selected);
    const hasExc = optionTreeHas(options, (o) => !!o.excluded);
    if (hasExc && !hasInc && selectMode === 'include') {
      setSelectMode('exclude');
    } else if (hasInc && !hasExc && selectMode === 'exclude') {
      setSelectMode('include');
    }
  }, [modeToggle, options, selectMode]);

  // Focus the search box when the dropdown opens; clear the term when it closes.
  useEffect(() => {
    if (isOpen && showSearch) {
      const raf = window.requestAnimationFrame(() => searchInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
    if (!isOpen) {
      setSearchTerm('');
    }
  }, [isOpen, showSearch]);

  // Extract searchable plain text from a label that may be a string or JSX (e.g. an ITIL badge).
  const getOptionText = (label: string | React.ReactNode): string => {
    if (typeof label === 'string') return label;
    if (React.isValidElement(label)) {
      const children = (label.props as { children?: React.ReactNode }).children;
      if (typeof children === 'string') return children;
      if (Array.isArray(children)) {
        const text = children.find(child => typeof child === 'string');
        if (typeof text === 'string') return text;
      }
    }
    return '';
  };

  // Filter the option tree by the search term. A parent that matches keeps its
  // whole subtree; a parent that doesn't match is kept only if some descendant does.
  const filterOptionsBySearch = (opts: TreeSelectOption<T>[], term: string): TreeSelectOption<T>[] => {
    const query = term.trim().toLowerCase();
    if (!query) return opts;
    const result: TreeSelectOption<T>[] = [];
    for (const opt of opts) {
      const selfMatches = getOptionText(opt.label).toLowerCase().includes(query);
      if (selfMatches) {
        result.push(opt);
        continue;
      }
      if (opt.children && opt.children.length > 0) {
        const matchedChildren = filterOptionsBySearch(opt.children, term);
        if (matchedChildren.length > 0) {
          result.push({ ...opt, children: matchedChildren });
        }
      }
    }
    return result;
  };

  const isSearching = showSearch && searchTerm.trim().length > 0;
  const displayedOptions = isSearching ? filterOptionsBySearch(options, searchTerm) : options;

  const toggleExpand = (optionValue: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isHandlingInternalClick.current = true;
    setExpandedItems(prev => {
      const next = new Set(prev);
      if (next.has(optionValue)) {
        next.delete(optionValue);
      } else {
        next.add(optionValue);
      }
      return next;
    });
    // Reset the flag after a microtask to allow Radix's onOpenChange to be ignored
    Promise.resolve().then(() => {
      isHandlingInternalClick.current = false;
    });
  };

  const buildPathObject = (option: TreeSelectOption<T>, ancestors: TreeSelectOption<T>[]): TreeSelectPath => {
    const fullPath = [...ancestors, option];
    const pathObj: TreeSelectPath = {};
    fullPath.forEach((opt: TreeSelectOption<T>): void => {
      pathObj[opt.type] = opt.value;
    });
    return pathObj;
  };

  const handleSelect = (option: TreeSelectOption<T>, ancestors: TreeSelectOption<T>[], e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    isHandlingInternalClick.current = true;

    const pathObj = buildPathObject(option, ancestors);
    onValueChange(option.value, option.type, false, pathObj);

    // In multi-select mode, keep the dropdown open so the user can continue selecting.
    // In single-select mode, close unless the item has children or exclude is shown.
    const shouldClose = !multiSelect && (!option.children?.length && !showExclude);

    // Reset the flag after a microtask, then close if needed
    Promise.resolve().then(() => {
      isHandlingInternalClick.current = false;
      if (shouldClose) {
        setIsOpen(false);
      }
    });
  };

  const handleExclude = (option: TreeSelectOption<T>, ancestors: TreeSelectOption<T>[], e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    isHandlingInternalClick.current = true;

    const pathObj = buildPathObject(option, ancestors);
    onValueChange(option.value, option.type, true, pathObj);

    // Reset the flag after a microtask - exclude should not close the dropdown
    Promise.resolve().then(() => {
      isHandlingInternalClick.current = false;
    });
  };

  // Toggle membership in the active mode's set (used when modeToggle is enabled).
  const activateOption = (option: TreeSelectOption<T>, ancestors: TreeSelectOption<T>[], e: React.MouseEvent): void => {
    if (modeToggle && selectMode === 'exclude') {
      handleExclude(option, ancestors, e);
    } else {
      handleSelect(option, ancestors, e);
    }
  };

  const handleModeChange = (mode: TreeSelectMode, e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    if (mode === selectMode) return;
    isHandlingInternalClick.current = true;
    setSelectMode(mode);
    onModeChange?.(mode);
    Promise.resolve().then(() => {
      isHandlingInternalClick.current = false;
    });
  };

  const handleReset = (e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    isHandlingInternalClick.current = true;

    onValueChange('', '' as T, false);
    setSelectedValue('');
    setDisplayLabel('');

    // Reset the flag after a microtask, then close
    Promise.resolve().then(() => {
      isHandlingInternalClick.current = false;
      setIsOpen(false);
    });
  };

  const handleAddNew = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    isHandlingInternalClick.current = true;
    setIsOpen(false);
    Promise.resolve().then(() => {
      isHandlingInternalClick.current = false;
      onAddNew?.();
    });
  };

  // Wrapper for Radix's onOpenChange to prevent premature closing during internal clicks
  const handleOpenChange = (open: boolean) => {
    // If Radix is trying to close but we're handling an internal click, ignore it
    if (!open && isHandlingInternalClick.current) {
      return;
    }
    setIsOpen(open);
  };

  const renderOption = (
    option: TreeSelectOption<T>,
    level: number = 0,
    ancestors: TreeSelectOption<T>[] = []
  ): React.JSX.Element[] => {
    // While searching, force every branch open so matched descendants are visible.
    const isExpanded = isSearching ? true : expandedItems.has(option.value);
    const hasChildren = option.children && option.children.length > 0;

    const elements: React.JSX.Element[] = [];

    elements.push(
      <div
        key={option.value}
        className={`
            relative flex items-center py-2 text-sm rounded text-gray-900
            select-none whitespace-nowrap pl-3
            ${hoverClassName}
            ${option.selected ? selectedClassName : ''}
          `}
          style={{ paddingLeft: `${level * 16 + 12}px` }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="flex items-center justify-between w-full pr-2">
            <div className="flex items-center min-w-0">
              {hasChildren && (
                <div 
                  className="flex-shrink-0 cursor-pointer p-0.5 hover:text-gray-900 rounded transition-colors mr-1"
                  onClick={(e) => toggleExpand(option.value, e)}
                >
                  {isExpanded ? (
                    <ChevronDown className="w-4 h-4 text-gray-600" />
                  ) : (
                    <ChevronRight className="w-4 h-4 text-gray-600" />
                  )}
                </div>
              )}
              {!hasChildren && <div className="w-5" />}
              <div
                className={`
                  cursor-pointer truncate
                  ${option.excluded ? 'line-through text-red-500' : ''}
                  ${option.selected ? 'text-[rgb(var(--color-primary-600))]' : ''}
                `}
                onClick={(e) => activateOption(option, ancestors, e)}
              >
                {option.label}
              </div>
            </div>
            {modeToggle ? (
              <div className="flex items-center gap-1 ml-2">
                <Button
                  id={`mode-${option.value}`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={`
                    p-1 h-auto min-h-0
                    ${(selectMode === 'include' ? option.selected : option.excluded)
                      ? (selectMode === 'include' ? 'text-[rgb(var(--color-primary-500))]' : 'text-red-500')
                      : 'text-gray-400'}
                  `}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    activateOption(option, ancestors, e);
                  }}
                  title={selectMode === 'include'
                    ? t('form.include', { defaultValue: 'Include' })
                    : t('form.exclude', { defaultValue: 'Exclude' })}
                >
                  {selectMode === 'include' ? (
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  ) : (
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  )}
                </Button>
              </div>
            ) : (multiSelect || showExclude) && (
              <div className="flex items-center gap-1 ml-2">
                {multiSelect && (
                  <Button
                    id={`include-${option.value}`}
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={`
                      p-1 h-auto min-h-0
                      ${option.selected ? 'text-[rgb(var(--color-primary-500))]' : 'text-gray-400'}
                    `}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelect(option, ancestors, e);
                    }}
                    title={t('treeSelect.includeCategory', 'Include category')}
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  </Button>
                )}
                {showExclude && (
                  <div onClick={(e) => e.stopPropagation()}>
                    <Button
                      id={`exclude-${option.value}`}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`
                        p-1 h-auto min-h-0
                        ${option.excluded ? 'text-red-500' : 'text-gray-400'}
                      `}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleExclude(option, ancestors, e);
                      }}
                      title={t('treeSelect.excludeCategory', 'Exclude category')}
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
      </div>
    );

    if (isExpanded && option.children) {
      option.children.forEach((child: TreeSelectOption<T>) => {
        elements.push(...renderOption(child, level + 1, [...ancestors, option]));
      });
    }

    return elements;
  };

  const hasSelections = options.some(opt => opt.selected || opt.excluded);

  // Render a loading state during SSR to avoid hydration mismatch
  // caused by Radix UI's useId() generating different IDs on server vs client
  if (!isClient) {
    return (
      <div className={ownLabel ? 'mb-field' : ''}>
        {ownLabel && (
          <label className="block text-sm font-medium text-gray-700 mb-label">
            {ownLabel}
          </label>
        )}
        <div className="relative">
          <div
            className={`
              inline-flex items-center justify-center
              border border-border rounded-lg px-3 py-0.5
              bg-[rgb(var(--color-card))] min-h-control
              text-sm w-full
              ${className}
            `}
          >
            <Spinner size="xs" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={ownLabel ? 'mb-field' : ''}>
      {ownLabel && (
        <label className="block text-sm font-medium text-gray-700 mb-label">
          {ownLabel}
        </label>
      )}
      <div className="relative">
        <RadixSelect.Root
          value={selectedValue}
          open={isOpen}
          onOpenChange={handleOpenChange}
          disabled={disabled}
          {...({ modal: isModal } as any)}
        >
          <RadixSelect.Trigger
            {...(field.inField ? { id: triggerId, 'aria-labelledby': field.labelId, ...field.aria } : {})}
            className={`
              inline-flex items-center justify-between
              border border-border rounded-lg px-3 py-0.5
              bg-[rgb(var(--color-card))] min-h-control
              ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'}
              text-sm w-full min-w-0 gap-2 overflow-hidden
              ${triggerClassName}
              ${className}
            `}
          >
            <RadixSelect.Value 
              placeholder={placeholder}
              className="flex-1 min-w-0 overflow-hidden text-left"
            >
              <span className={`block truncate ${!displayLabel && !selectedDisplayLabel ? 'text-gray-400' : ''}`}>
                {selectedDisplayLabel ?? (displayLabel || placeholder)}
              </span>
            </RadixSelect.Value>
            <div className="flex items-center gap-2">
              {showReset && hasSelections && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    handleReset(e);
                  }}
                  className="p-1 hover:bg-[rgb(var(--color-primary-500)/0.08)] rounded-full cursor-pointer"
                  role="button"
                  aria-label={t('form.clearSelection', { defaultValue: 'Clear selection' })}
                >
                  <X className="w-4 h-4 text-gray-500" />
                </div>
              )}
              <RadixSelect.Icon>
                <ChevronDown className="w-4 h-4 text-gray-500" />
              </RadixSelect.Icon>
            </div>
          </RadixSelect.Trigger>

          <FormFieldBoundary>
          <RadixSelect.Portal>
            <RadixSelect.Content
              className={`overflow-hidden mt-1 z-[60] w-fit min-w-[200px] ${contentClassName}`}
              position="popper"
              sideOffset={4}
              align="start"
              avoidCollisions={true}
              sticky="always"
            >
              {(headerContent || modeToggle || showSearch) && (
                <div className="p-2 border-b border-[rgb(var(--color-border-200))] space-y-2">
                  {headerContent}
                  {modeToggle && (
                    <div
                      className="flex items-center gap-0.5 rounded-md bg-[rgb(var(--color-border-200))] p-0.5"
                      onMouseDown={(e) => e.preventDefault()}
                    >
                      {(['include', 'exclude'] as TreeSelectMode[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={(e) => handleModeChange(m, e)}
                          className={`flex-1 px-2 py-1 text-xs font-medium rounded transition-colors ${
                            selectMode === m
                              ? 'chip-primary shadow-sm'
                              : 'text-gray-500 hover:text-[rgb(var(--color-primary-600))]'
                          }`}
                        >
                          {m === 'include'
                            ? t('form.include', { defaultValue: 'Include' })
                            : t('form.exclude', { defaultValue: 'Exclude' })}
                        </button>
                      ))}
                    </div>
                  )}
                  {showSearch && (
                    <input
                      id={searchInputId}
                      ref={searchInputRef}
                      type="text"
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      // Stop keystrokes from reaching Radix Select's typeahead/keyboard handlers
                      onKeyDown={(e) => e.stopPropagation()}
                      placeholder={searchPlaceholder || t('form.searchPlaceholder', { defaultValue: 'Search...' })}
                      className="w-full px-2 py-1.5 text-sm border border-[rgb(var(--color-border-300))] rounded focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent bg-[rgb(var(--color-card))]"
                    />
                  )}
                </div>
              )}
              <RadixSelect.Viewport className="p-1 max-h-[300px] overflow-y-auto">
                {allowEmpty && (
                  <div
                    className={`
                      relative flex items-center py-2 text-sm rounded text-gray-900
                      select-none whitespace-nowrap pl-3 cursor-pointer
                      ${hoverClassName}
                    `}
                    onClick={handleReset}
                  >
                    {t('form.clearSelection', { defaultValue: 'Clear selection' })}
                  </div>
                )}
                {isSearching && displayedOptions.length === 0 ? (
                  <div className="px-3 py-2 text-sm text-gray-500 whitespace-nowrap">
                    {t('form.noResults', { defaultValue: 'No results found' })}
                  </div>
                ) : (
                  displayedOptions.flatMap((option: TreeSelectOption<T>) => renderOption(option))
                )}
              </RadixSelect.Viewport>
              {onAddNew && (
                <>
                  <div className="border-t border-[rgb(var(--color-border-200))]" />
                  <CreateButton
                    id="tree-select-add-new-btn"
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start rounded-none text-primary"
                    onClick={handleAddNew}
                    label={addNewLabel ?? t('actions.add')}
                  />
                </>
              )}
            </RadixSelect.Content>
          </RadixSelect.Portal>
          </FormFieldBoundary>
        </RadixSelect.Root>
      </div>
    </div>
  );
}

export default TreeSelect;
