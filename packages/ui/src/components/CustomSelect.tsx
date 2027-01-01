'use client';

import React, { useEffect, useMemo, useId, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import * as RadixSelect from '@radix-ui/react-select';
import { CreateButton } from './CreateButton';
import { useModality } from './ModalityContext';
import { FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';
import { FIELD_LABEL_CLASS, RequiredMark } from './FieldParts';
import { useFormFieldControl } from './FormFieldContext';

export interface SelectOption {
  value: string;
  label: string | React.JSX.Element;
  /** Plain-text value used by Radix for the trigger display when label is JSX */
  textValue?: string;
  /** Additional content shown only in the dropdown, not in the trigger */
  dropdownHint?: string | React.JSX.Element;
  className?: string;
  is_inactive?: boolean;
  disabled?: boolean;
}

export interface StyleProps {
  trigger?: string;
  content?: string;
  item?: string;
  itemIndicator?: string;
}

type SelectSize = 'sm' | 'md' | 'lg';

const sizeClasses: Record<SelectSize, string> = {
  sm: 'h-control-sm text-xs px-2',
  md: 'h-control text-sm px-3',
  lg: 'h-control-lg text-base px-4',
};

interface CustomSelectProps {
  options: SelectOption[];
  value?: string | null;
  onValueChange: (value: string) => void;
  /** Called when the list opens or closes, also when the user then picks the current value again. */
  onOpenChange?: (open: boolean) => void;
  placeholder?: string;
  className?: string;
  /** Classes for the box around label and trigger, e.g. `mb-0` when help text follows. */
  containerClassName?: string;
  disabled?: boolean;
  customStyles?: StyleProps;
  label?: string;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Whether the select is required */
  required?: boolean;
  /** Whether to allow clearing the selection */
  allowClear?: boolean;
  /** Whether the select should be modal (prevents interaction with outside elements) */
  modal?: boolean;
  /** Whether to show the placeholder as a disabled option in the dropdown (default: true) */
  showPlaceholderInDropdown?: boolean;
  /** Size variant for the select trigger */
  size?: SelectSize;
  /** Callback to add a new item - renders a sticky button at the bottom of the dropdown */
  onAddNew?: () => void;
  /** Label for the add new button (default: "Add new") */
  addNewLabel?: string;
}

const PLACEHOLDER_VALUE = '__SELECT_PLACEHOLDER__';
const EMPTY_SELECTION_VALUE = '__SELECT_EMPTY__';

function areMappedOptionsEqual(
  current: Array<{ value: string; label: string }>,
  next: Array<{ value: string; label: string }>
) {
  if (current.length !== next.length) {
    return false;
  }
  for (let i = 0; i < current.length; i++) {
    if (
      current[i].value !== next[i].value ||
      current[i].label !== next[i].label
    ) {
      return false;
    }
  }
  return true;
}

const CustomSelect = ({
  options,
  value,
  onValueChange,
  onOpenChange,
  placeholder,
  className = '',
  containerClassName,
  disabled = false,
  customStyles,
  label: ownLabel,
  id,
  "data-automation-type": dataAutomationType = 'select',
  "data-automation-id": dataAutomationId,
  required: ownRequired = false,
  allowClear = false,
  modal,
  showPlaceholderInDropdown = true,
  size = 'md',
  onAddNew,
  addNewLabel,
  ...props
}: CustomSelectProps & AutomationProps) => {
  const { t } = useTranslation();
  const resolvedPlaceholder = placeholder ?? t('form.selectPlaceholder', { defaultValue: 'Select...' });
  const { modal: parentModal } = useModality();
  
  // Generate a stable ID for this select instance
  const generatedId = useId();
  const selectId = id || generatedId;
  const field = useFormFieldControl(selectId);
  const label = field.labelText ?? ownLabel;
  const required = ownRequired || field.required;
  const labelId = field.labelId ?? `${selectId}-label`;
  
  // Ensure option values are unique to avoid duplicate keys in Radix lists
  const uniqueOptions = useMemo(() => {
    const seen = new Set<string>();
    return options.filter((option) => {
      if (seen.has(option.value)) {
        return false;
      }
      seen.add(option.value);
      return true;
    });
	  }, [options]);

  const normalizedOptions = useMemo(
    () =>
      uniqueOptions.map((option) => ({
        ...option,
        radixValue: option.value === '' ? EMPTY_SELECTION_VALUE : option.value,
      })),
    [uniqueOptions]
  );

  // Memoize the mapped options to prevent recreating on every render
  const mappedOptions = useMemo(
    () =>
      uniqueOptions.map((opt): { value: string; label: string } => ({
        value: opt.value,
        label: typeof opt.label === 'string' ? opt.label : 'Complex Label',
      })),
    [uniqueOptions]
  );
  
  
  // Use provided data-automation-id or register normally
  const { automationIdProps: selectProps, updateMetadata } = useAutomationIdAndRegister<FormFieldComponent>({
    type: 'formField',
    fieldType: 'select',
    id,
    label,
    value: value || '',
    disabled,
    required,
    options: mappedOptions
  }, true, dataAutomationId);
  
	  // Always use the generated automation props (which include our override ID if provided)
	  const { id: _selectPropsId, ...selectPropsWithoutId } = selectProps as any;
	  const { id: _propsId, ...propsWithoutId } = props as any;
	  const finalAutomationProps = { ...selectPropsWithoutId, ...propsWithoutId, id: selectId };
  const metadataSnapshotRef = useRef<{
    value: string;
    label?: string;
    disabled: boolean;
    required: boolean;
    options: { value: string; label: string }[];
  } | null>(null);

  // Update metadata when field props change - intentionally omitting updateMetadata from deps
  useEffect(() => {
    if (!updateMetadata) {
      metadataSnapshotRef.current = null;
      return;
    }

    const normalizedValue = value || '';
    const nextMetadata = {
      value: normalizedValue,
      label,
      disabled,
      required,
      options: mappedOptions
    };
    const previousMetadata = metadataSnapshotRef.current;

    const primitivesChanged =
      !previousMetadata ||
      previousMetadata.value !== nextMetadata.value ||
      previousMetadata.label !== nextMetadata.label ||
      previousMetadata.disabled !== nextMetadata.disabled ||
      previousMetadata.required !== nextMetadata.required;

    const optionsChanged =
      !previousMetadata ||
      !areMappedOptionsEqual(previousMetadata.options, nextMetadata.options);

    if (!primitivesChanged && !optionsChanged) {
      return;
    }

    metadataSnapshotRef.current = nextMetadata;
    updateMetadata(nextMetadata);
  }, [value, disabled, label, required, mappedOptions]); // updateMetadata intentionally omitted

  const radixValue =
    value === undefined || value === null
      ? PLACEHOLDER_VALUE
      : value === ''
        ? EMPTY_SELECTION_VALUE
        : value;
  const selectedOption = uniqueOptions.find((option) => option.value === value);

  // Explicit prop overrides parent modality context
  const isModal = modal !== undefined ? modal : parentModal;

  const selectTriggerRef = useRef<HTMLButtonElement>(null);
  const justClosedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Never leave the just-closed marker or its timer behind once the select unmounts.
  useEffect(() => () => {
    if (justClosedTimerRef.current !== null) {
      clearTimeout(justClosedTimerRef.current);
      justClosedTimerRef.current = null;
      document.body.removeAttribute('data-radix-select-just-closed');
    }
  }, []);

  const containerId = finalAutomationProps.id ? `${finalAutomationProps.id}-container` : undefined;

  return (
    <div className={cn(label && !field.inField && 'mb-field', field.inField && 'w-full', containerClassName)} id={containerId} data-automation-type={dataAutomationType} suppressHydrationWarning>
      {label && !field.inField && (
        <label id={labelId} htmlFor={selectId} className={cn(FIELD_LABEL_CLASS, 'mb-label')}>
          {required && <RequiredMark />}
          {label}
        </label>
      )}
      <RadixSelect.Root
        value={radixValue}
        {...({ modal: isModal } as any)}
        // Use internal handler to intercept clear action
        onValueChange={(newValue) => {
          if (allowClear && newValue === '__CLEAR__') {
            onValueChange('');
            return;
          }
          if (newValue === PLACEHOLDER_VALUE) {
            return;
          }
          // Radix mirrors the value into a hidden <select> so the select can take
          // part in form submission, and echoes that element's change event back
          // through here. While its option list is still registering, assigning
          // the value to an option-less <select> yields '', so the echo arrives as
          // an empty value and used to wipe a selection that was set
          // programmatically — an edit dialog filling its fields from a record
          // came up blank. No option here ever carries '' (an empty choice travels
          // as EMPTY_SELECTION_VALUE, clearing as __CLEAR__), so a bare '' is
          // always that echo and never a user's pick.
          if (newValue === '') {
            return;
          }
          const externalValue = newValue === EMPTY_SELECTION_VALUE ? '' : newValue;
          onValueChange(externalValue);
        }}
        disabled={disabled}
        required={required}
        onOpenChange={(open) => {
          // When select closes, mark it on the document to prevent dialog from closing
          // This helps with the portal timing issue
          if (!open) {
            document.body.setAttribute('data-radix-select-just-closed', 'true');
            if (justClosedTimerRef.current !== null) {
              clearTimeout(justClosedTimerRef.current);
            }
            justClosedTimerRef.current = setTimeout(() => {
              justClosedTimerRef.current = null;
              document.body.removeAttribute('data-radix-select-just-closed');
            }, 100);
          }
          onOpenChange?.(open);
        }}
      >
      <RadixSelect.Trigger
          ref={selectTriggerRef}
          {...finalAutomationProps}
          data-automation-type={dataAutomationType}
          className={cn(`
            inline-flex items-center justify-between
            rounded-lg ${sizeClasses[size]}
            font-medium transition-colors w-full
            bg-white dark:bg-[rgb(var(--color-card))] cursor-pointer
            border border-border text-[rgb(var(--color-text-700))]
            hover:bg-[rgb(var(--color-primary-50))] hover:text-[rgb(var(--color-primary-700))]
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2
            disabled:pointer-events-none disabled:cursor-not-allowed
            disabled:bg-muted disabled:text-muted-foreground disabled:border-border
            disabled:hover:bg-muted disabled:hover:text-muted-foreground
            overflow-hidden
          `, className, customStyles?.trigger)}
          aria-label={label ? undefined : resolvedPlaceholder}
          aria-labelledby={label ? labelId : undefined}
          {...field.aria}
          suppressHydrationWarning
          onPointerDown={(e) => {
            // Prevent click events from bubbling up to parent dialogs
            // This prevents dialogs from closing when clicking the select trigger
            // to toggle the dropdown open/closed state
            e.stopPropagation();
          }}
        >
          <span className={`flex-1 min-w-0 text-left truncate ${!selectedOption || disabled ? 'text-muted-foreground' : ''}`}>
            <RadixSelect.Value placeholder={resolvedPlaceholder}>
              {selectedOption?.label || resolvedPlaceholder}
            </RadixSelect.Value>
          </span>
          <RadixSelect.Icon>
            <ChevronDown className="w-4 h-4 text-muted-foreground" />
          </RadixSelect.Icon>
        </RadixSelect.Trigger>

        <RadixSelect.Portal>
          <RadixSelect.Content
            className={cn(`
              overflow-hidden bg-background dark:bg-[rgb(var(--color-card))] rounded-md shadow-lg pointer-events-auto
              border border-border dark:border-[rgb(var(--color-border-200))] mt-1 z-[10001] min-w-[var(--radix-select-trigger-width)] max-w-full
              [&[data-side=top]]:mb-2 [&[data-side=bottom]]:mt-2
            `, customStyles?.content)}
            position="popper"
            sideOffset={4}
            align="start"
            onCloseAutoFocus={(e) => e.preventDefault()}
            onEscapeKeyDown={(e) => e.stopPropagation()}
          >
            {/*
              No Radix ScrollUp/ScrollDownButton here. Those buttons mount and
              unmount in the content's flex flow whenever the viewport's scroll
              position crosses the top/bottom edge, which moves every option by
              the button's height. When that happens between pointerdown and
              pointerup (focus moving on press scrolls the viewport), the
              release lands on a different option, Radix drops the selection,
              and the user has to pick again. The viewport scrolls natively
              instead, with its scrollbar shown (Radix hides it by default).
            */}
            <RadixSelect.Viewport
              data-testid="custom-select-viewport"
              className={`
                p-1 max-h-[300px] overflow-y-auto
                ![scrollbar-width:thin] ![scrollbar-color:rgb(var(--color-border-300))_transparent]
                [&::-webkit-scrollbar]:!block [&::-webkit-scrollbar]:w-2
                [&::-webkit-scrollbar-track]:bg-transparent
                [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[rgb(var(--color-border-300)/0.65)]
              `}
            >
              {/* Add a placeholder option if needed */}
              {showPlaceholderInDropdown && (
                <RadixSelect.Item
                  value={PLACEHOLDER_VALUE}
                  className={cn(`
                    relative flex items-center px-3 py-2 text-sm rounded text-muted-foreground
                    cursor-default select-none
                  `, customStyles?.item)}
                  disabled
                >
                  <RadixSelect.ItemText>{resolvedPlaceholder}</RadixSelect.ItemText>
                </RadixSelect.Item>
              )}

              {allowClear && value !== undefined && value !== null && value !== '' && (
                <RadixSelect.Item
                  key="__CLEAR__"
                  value="__CLEAR__"
                  className={cn(`
                    relative flex items-center px-3 py-2 text-sm rounded text-destructive italic
                    cursor-pointer hover:bg-[rgb(var(--color-destructive)/0.1)] focus:bg-[rgb(var(--color-destructive)/0.1)]
                    focus:outline-none select-none whitespace-nowrap
                    data-[highlighted]:bg-[rgb(var(--color-destructive)/0.1)]
                  `, customStyles?.item)}
                >
                  <RadixSelect.ItemText>{t('form.clearSelection', { defaultValue: 'Clear selection' })}</RadixSelect.ItemText>
                </RadixSelect.Item>
              )}
              {normalizedOptions.map((option): React.JSX.Element => (
                <RadixSelect.Item
                  key={option.radixValue}
                  value={option.radixValue}
                  textValue={option.textValue ?? (typeof option.label === 'string' ? option.label : undefined)}
                  disabled={Boolean(option.disabled)}
                  className={cn(`
                    relative flex px-3 py-2 text-sm rounded text-foreground
                    cursor-pointer hover:bg-muted focus:bg-muted
                    focus:outline-none select-none
                    data-[highlighted]:bg-muted
                    data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed
                    data-[disabled]:opacity-50 data-[disabled]:hover:bg-transparent data-[disabled]:focus:bg-transparent
                  `, option.dropdownHint ? 'flex-col items-start' : 'items-center whitespace-nowrap', option.className, customStyles?.item)}
                >
                  <RadixSelect.ItemText>{option.label}</RadixSelect.ItemText>
                  {option.dropdownHint && (
                    <div className="text-[11px] text-gray-500 mt-0.5 whitespace-normal">{option.dropdownHint}</div>
                  )}
                  {customStyles?.itemIndicator && (
                    <RadixSelect.ItemIndicator className={customStyles.itemIndicator}>
                      <ChevronDown className="w-4 h-4 text-muted-foreground" />
                    </RadixSelect.ItemIndicator>
                  )}
                </RadixSelect.Item>
              ))}
            </RadixSelect.Viewport>

            {onAddNew && (
              <>
                <div className="border-t border-border" />
                <CreateButton
                  id="custom-select-add-new-btn"
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start rounded-none text-primary"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    // Close dropdown by dispatching Escape on the trigger, then open the add-new UI
                    selectTriggerRef.current?.dispatchEvent(
                      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
                    );
                    // Small delay to let Radix unmount the dropdown before opening the dialog
                    requestAnimationFrame(() => {
                      onAddNew?.();
                    });
                  }}
                  label={addNewLabel ?? t('actions.add')}
                />
              </>
            )}
          </RadixSelect.Content>
        </RadixSelect.Portal>
      </RadixSelect.Root>
    </div>
  );
};

export default CustomSelect;
