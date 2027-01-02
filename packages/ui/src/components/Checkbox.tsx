'use client';

import React, { InputHTMLAttributes, useEffect, useId, useRef } from 'react';
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';
import { cn } from '../lib/utils';
import { useFormFieldControl } from './FormFieldContext';

interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'id' | 'size'> {
  label?: string | React.ReactNode;
  /** One line under the label that says what ticking the box does. */
  help?: React.ReactNode;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Whether the checkbox is required */
  required?: boolean;
  /** Skip UI reflection registration (useful when parent component handles registration) */
  skipRegistration?: boolean;
  /** Optional wrapper class overrides */
  containerClassName?: string;
  /** Display indeterminate state */
  indeterminate?: boolean;
  /** Size variant */
  size?: 'sm' | 'md' | 'lg';
}

const checkboxSizeClasses: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-3.5 w-3.5',
  md: 'h-4 w-4',
  lg: 'h-5 w-5',
};

export function Checkbox({
  label: ownLabel,
  help,
  className,
  id,
  checked,
  disabled,
  required: ownRequired,
  skipRegistration = false,
  containerClassName,
  indeterminate,
  size = 'md',
  ...props
}: CheckboxProps & AutomationProps): React.ReactElement {
  const checkboxRef = useRef<HTMLInputElement | null>(null);
  const generatedId = useId();
  const controlId = id || generatedId;
  const helpId = `${controlId}-help`;
  const field = useFormFieldControl(controlId);
  const label = field.labelText ?? ownLabel;
  const required = ownRequired || field.required || undefined;

  // Register with UI reflection system if id is provided and not skipped
  const updateMetadata = useRegisterUIComponent<FormFieldComponent>({
    type: 'formField',
    fieldType: 'checkbox',
    id: skipRegistration ? '__skip_registration_checkbox' : (id || '__skip_registration_checkbox'),
    label: typeof label === 'string' ? label : undefined,
    value: typeof checked === 'boolean' ? checked : undefined,
    disabled,
    required
  });

  // Update metadata when field props change
  useEffect(() => {
    if (updateMetadata) {
      updateMetadata({
        value: typeof checked === 'boolean' ? checked : undefined,
        label: typeof label === 'string' ? label : undefined,
        disabled,
        required
      });
    }
  }, [checked, updateMetadata, label, disabled, required]);

  useEffect(() => {
    if (checkboxRef.current) {
      checkboxRef.current.indeterminate = !!indeterminate && !checked;
    }
  }, [indeterminate, checked]);

  // Margin-less by default: a checkbox is an inline control, so vertical spacing
  // between stacked form fields belongs to the form layout (space-y/grid), not the
  // checkbox. Pass containerClassName for any bespoke spacing.
  const wrapperClasses = cn('flex gap-2', help ? 'items-start' : 'items-center', containerClassName);

  const labelElement = label && !field.inField && (
    <label htmlFor={controlId} className="text-sm text-[rgb(var(--color-text-900))] select-none cursor-pointer">
      {label}
    </label>
  );

  return (
    <div className={wrapperClasses}>
      <input
        type="checkbox"
        className={cn(
          'alga-checkbox shrink-0 rounded-md border-[rgb(var(--color-border-300))] text-primary-500 focus-visible:outline-none focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-0 focus:border-primary-500',
          checkboxSizeClasses[size],
          help && 'mt-title',
          className
        )}
        style={{ accentColor: 'rgb(var(--color-primary-500))' }}
        checked={checked}
        disabled={disabled}
        required={required}
        ref={checkboxRef}
        onChange={(event) => {
          props.onChange?.(event);
        }}
        {...field.aria}
        {...(help ? { 'aria-describedby': helpId } : {})}
        {...props}
        {...(id ? withDataAutomationId({ id }) : { id: controlId })}
      />
      {help ? (
        <div className="min-w-0">
          {labelElement}
          <p id={helpId} className="mt-help text-xs text-[rgb(var(--color-text-500))]">{help}</p>
        </div>
      ) : labelElement}
    </div>
  );
}
