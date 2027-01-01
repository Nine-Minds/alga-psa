'use client';

import React, { InputHTMLAttributes, useEffect, useId, useRef, useCallback } from 'react';
import { FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { CommonActions } from '../ui-reflection/actionBuilders';
import { useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';
import { FIELD_LABEL_CLASS, FieldError, RequiredMark } from './FieldParts';
import { useFormFieldControl } from './FormFieldContext';

type InputSize = 'sm' | 'md' | 'lg';

const inputSizeClasses: Record<InputSize, string> = {
  sm: 'px-2 text-xs h-control-sm',
  md: 'px-control-x text-sm h-control',
  lg: 'px-4 text-base h-control-lg',
};

interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'size'> {
  label?: string;
  preserveCursor?: boolean;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Whether the input is required */
  required?: boolean;
  /** Additional class names */
  className?: string;
  /** Additional class names for the container div */
  containerClassName?: string;
  /** Error message to display */
  error?: string;
  /** Array of error messages to display */
  errors?: string[];
  /** Whether the field has an error state */
  hasError?: boolean;
  /** Ref for the input element */
  ref?: React.Ref<HTMLInputElement>;
  /** Size variant */
  size?: InputSize;
  /** Content displayed inside the input before its value. */
  leadingAdornment?: React.ReactNode;
  /** Content at the right end of the input: a "show password" button, a unit, a spinner. */
  trailingAdornment?: React.ReactNode;
}

export function Input({
  label: ownLabel,
  className,
  containerClassName,
  preserveCursor = true,
  id,
  required: ownRequired,
  value,
  disabled,
  onChange,
  error,
  errors,
  hasError,
  size = 'md',
  leadingAdornment,
  trailingAdornment,
  ref: forwardedRef,
  "data-automation-type": dataAutomationType = 'input',
  "data-automation-id": dataAutomationId,
  ...props
}: InputProps & AutomationProps) {
  const { t } = useTranslation('common');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cursorPositionRef = useRef<number | null>(null);
  const isComposing = useRef(false);
  const generatedId = useId();
  // One id for both sides of the label association: the caller's id, else a
  // React-generated one. Not the automation id: that may be a static
  // data-automation-id shared by repeated rows, which would duplicate DOM ids.
  const fieldId = id || generatedId;
  const field = useFormFieldControl(fieldId);
  const label = field.labelText ?? ownLabel;
  const required = ownRequired || field.required || undefined;

  const mergedRef = useCallback(
    (element: HTMLInputElement | null) => {
      inputRef.current = element;
      // Forward the ref
      if (typeof forwardedRef === 'function') {
        forwardedRef(element);
      } else if (forwardedRef) {
        forwardedRef.current = element;
      }
    },
    [forwardedRef]
  );

  // Reflection metadata can be forwarded to automation clients.
  const reflectedValue = props.type?.toLowerCase() !== 'password' && typeof value === 'string'
    ? value : undefined;

  // Use provided data-automation-id or register normally
  const { automationIdProps: textProps, updateMetadata } = useAutomationIdAndRegister<FormFieldComponent>({
    id,
    type: 'formField',
    fieldType: 'textField',
    label,
    value: reflectedValue,
    disabled,
    required
  }, () => [
    CommonActions.type(label ? t('input.actions.typeIntoLabel', { label }) : t('input.actions.type')),
    CommonActions.focus(t('input.actions.focus')),
    CommonActions.clear(t('input.actions.clear'))
  ], dataAutomationId);

  // Always use the generated automation props (which include our override ID if provided)
  const finalAutomationProps = textProps;

  // Update metadata when field props change
  useEffect(() => {
    if (updateMetadata) {
      updateMetadata({
        value: reflectedValue,
        label,
        disabled,
        required
      });
    }
  }, [reflectedValue, updateMetadata, label, disabled, required]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!isComposing.current && preserveCursor) {
      cursorPositionRef.current = e.target.selectionStart;
    }
    onChange?.(e);
  };

  // Restore cursor position after value changes
  useEffect(() => {
    if (
      preserveCursor &&
      !isComposing.current &&
      cursorPositionRef.current !== null &&
      inputRef.current &&
      document.activeElement === inputRef.current
    ) {
      const pos = cursorPositionRef.current;
      requestAnimationFrame(() => {
        if (inputRef.current) {
          inputRef.current.setSelectionRange(pos, pos);
        }
      });
    }
  }, [value, preserveCursor]);

  const handleCompositionStart = () => {
    isComposing.current = true;
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    isComposing.current = false;
    if (preserveCursor) {
      const input = e.target as HTMLInputElement;
      cursorPositionRef.current = input.selectionStart;
    }
  };

  const displayErrors = errors || (error ? [error] : []);
  const hasErrorState = hasError || displayErrors.length > 0;
  const errorId = displayErrors.length > 0 ? `${fieldId}-error` : undefined;

  return (
    <div className={containerClassName !== undefined ? containerClassName : "mb-0"}>
      {label && !field.inField && (
        <label htmlFor={fieldId} className={cn(FIELD_LABEL_CLASS, 'mb-label', hasErrorState && 'text-destructive')}>
          {required && <RequiredMark />}
          {label}
        </label>
      )}
      <div className="relative">
        {leadingAdornment && (
          <span className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-[rgb(var(--color-text-500))]" aria-hidden="true">
            {leadingAdornment}
          </span>
        )}
        <input
          {...finalAutomationProps}
          id={fieldId}
          ref={mergedRef}
          className={`w-full ${inputSizeClasses[size]} border rounded-lg shadow-sm focus:outline-none focus:ring-2 bg-white dark:bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-900))] placeholder:text-[rgb(var(--color-text-400))] ${leadingAdornment ? 'pl-8' : ''} ${trailingAdornment ? 'pr-10' : ''} ${props.type === 'file' ? 'leading-[calc(var(--ui-control-height)-2px)]' : ''} ${
          hasErrorState
            ? 'border-destructive focus:ring-destructive focus:border-destructive bg-[rgb(var(--color-destructive)/0.1)]'
            : 'border-border focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent file:mr-3 file:rounded-md file:border-0 file:bg-[rgba(var(--color-primary-500),0.08)] file:px-3 file:py-0.5 file:text-sm file:leading-5 file:font-medium file:text-[rgb(var(--color-primary-700))]'
        } ${className}`}
        value={value}
        disabled={disabled}
        required={required}
        onChange={handleChange}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
          {...field.aria}
          aria-invalid={hasErrorState || field.invalid || undefined}
          aria-describedby={[errorId, field.aria['aria-describedby']].filter(Boolean).join(' ') || undefined}
          {...props}
        />
        {trailingAdornment && (
          // A button takes clicks over the whole end of the field, not only on its icon: the slot's height and 8px to each side.
          <span className="absolute inset-y-0 right-control-x flex items-center text-[rgb(var(--color-text-500))] [&>button]:static [&>button]:before:absolute [&>button]:before:inset-y-0 [&>button]:before:-inset-x-2 [&>button]:before:content-['']">
            {trailingAdornment}
          </span>
        )}
      </div>
      <FieldError id={errorId} messages={displayErrors} />
    </div>
  );
}
