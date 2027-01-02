'use client';

import React, { useLayoutEffect, useEffect, useId, useRef, useCallback, useState } from 'react';
import { FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { cn } from '../lib/utils';
import { FIELD_LABEL_CLASS, RequiredMark } from './FieldParts';
import { useFormFieldControl } from './FormFieldContext';

type TextAreaSize = 'sm' | 'md' | 'lg';

const textAreaSizeClasses: Record<TextAreaSize, string> = {
  sm: 'py-1 px-2 text-xs',
  // One row is as tall as a field: a 24px line, this padding and the border.
  md: 'py-[calc((var(--ui-control-height)-1.5rem-2px)/2)] px-control-x',
  lg: 'py-3 px-4 text-base',
};

/** How tall an empty area opens: 4 or 6 lines of 24px. */
const textAreaMinLines = {
  few: 'min-h-24',
  many: 'min-h-36',
} as const;

interface TextAreaProps extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'id'> {
  label?: string;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Whether the textarea is required */
  required?: boolean;
  /** Ref for the textarea element */
  ref?: React.Ref<HTMLTextAreaElement>;
  /** Optional wrapper class overrides */
  wrapperClassName?: string;
  /** Size variant */
  size?: TextAreaSize;
  /** An area for longer text opens at 4 (`few`) or 6 (`many`) lines. Every area grows with its text. */
  minLines?: keyof typeof textAreaMinLines;
}

export function TextArea(allProps: TextAreaProps & AutomationProps) {
  const isControlled = Object.prototype.hasOwnProperty.call(allProps, 'value');
  const {
    label: ownLabel,
    onChange,
    className,
    value,
    id,
    disabled,
    required: ownRequired,
    size = 'md',
    minLines,
    ref: forwardedRef,
    wrapperClassName,
    "data-automation-id": dataAutomationId,
    ...props
  } = allProps;
  const generatedId = useId();
  const textAreaId = dataAutomationId || id || generatedId;
  const field = useFormFieldControl(textAreaId);
  const label = field.labelText ?? ownLabel;
  const required = ownRequired || field.required || undefined;
  const [uncontrolledValue, setUncontrolledValue] = useState(() => props.defaultValue ?? '');
  const reflectedValue = isControlled ? value : uncontrolledValue;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const mergedRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      textareaRef.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef]
  );

  const adjustHeight = (element: HTMLTextAreaElement) => {
    // Temporarily collapse to get the minimum height
    element.style.height = 'auto';

    const style = window.getComputedStyle(element);
    const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);

    // A hidden area has no scroll height, so it opens at one line.
    const newHeight = Math.max(element.scrollHeight, parseFloat(style.lineHeight) + padding) + border;

    // Set the new height
    element.style.height = `${newHeight}px`;
  };

  // Initial setup and content-based adjustment
  useEffect(() => {
    if (textareaRef.current) {
      const element = textareaRef.current;

      // Ensure proper initial display
      element.style.height = 'auto';
      element.style.overflow = 'hidden';

      // Force a reflow and adjust height
      void element.offsetHeight;
      adjustHeight(element);
    }
  }, []);

  // Handle value changes
  useLayoutEffect(() => {
    if (textareaRef.current) {
      adjustHeight(textareaRef.current);
    }
  }, [reflectedValue]);

  // Use provided data-automation-id or register normally
  const { automationIdProps: textAreaProps, updateMetadata } = useAutomationIdAndRegister<FormFieldComponent>({
    type: 'formField',
    fieldType: 'textField',
    id,
    label,
    value: typeof reflectedValue === 'string' ? reflectedValue : undefined,
    disabled,
    required
  }, true, dataAutomationId);

  // Always use the generated automation props (which include our override ID if provided)
  const finalAutomationProps = textAreaProps;

  // Update metadata when field props change
  useEffect(() => {
    if (updateMetadata && typeof reflectedValue === 'string') {
      updateMetadata({
        value: reflectedValue,
        label,
        disabled,
        required
      });
    }
  }, [reflectedValue, updateMetadata, label, disabled, required]);

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (!isControlled) {
      setUncontrolledValue(e.currentTarget.value);
    }
    if (textareaRef.current) {
      adjustHeight(textareaRef.current);
    }

    if (onChange) {
      onChange(e);
    }
  };

  return (
    <div className={cn(!field.inField && 'px-0.5', wrapperClassName)}>
      {label && !field.inField && (
        <label htmlFor={textAreaId} className={cn(FIELD_LABEL_CLASS, 'mb-label')}>
          {required && <RequiredMark />}
          {label}
        </label>
      )}
      <textarea
        ref={mergedRef}
        rows={1}
        className={`
          block w-full ${field.inField ? '' : 'max-w-4xl'}
          ${textAreaSizeClasses[size]}
          ${minLines ? textAreaMinLines[minLines] : ''}
          border
          border-border
          rounded-lg
          shadow-sm
          focus:outline-none
          focus:ring-2
          focus:ring-[rgb(var(--color-primary-500))]
          focus:border-transparent
          resize-none
          overflow-hidden
          whitespace-pre-wrap break-words
          placeholder:text-[rgb(var(--color-text-400))]
          ${className}
        `}
        onChange={handleInput}
        {...(isControlled ? { value: value ?? '' } : {})}
        disabled={disabled}
        required={required}
        {...finalAutomationProps}
        id={textAreaId}
        {...field.aria}
        {...props}
      />
    </div>
  );
}
