'use client';

import React, { useEffect } from 'react';
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';
import { cn } from '../lib/utils';

export interface RadioOption {
  /** Unique value for this option */
  value: string;
  /** Display label for this option */
  label: React.ReactNode;
  /** Optional description shown below the label */
  description?: React.ReactNode;
  /** Whether this option is disabled */
  disabled?: boolean;
  /** Optional icon to display before the label */
  icon?: React.ReactNode;
}

interface RadioGroupProps {
  /** Array of options to display */
  options: RadioOption[];
  /** Currently selected value */
  value?: string;
  /** Callback when selection changes */
  onChange?: (value: string) => void;
  /** Name attribute for the radio group */
  name: string;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Label for the entire radio group */
  label?: string;
  /** Whether the radio group is required */
  required?: boolean;
  /** Whether the entire radio group is disabled */
  disabled?: boolean;
  /** Optional class name for the container */
  className?: string;
  /** Orientation of the radio group */
  orientation?: 'vertical' | 'horizontal';
  /** Size variant */
  size?: 'sm' | 'md' | 'lg';
}

const radioSizeClasses: Record<'sm' | 'md' | 'lg', string> = {
  sm: 'h-3.5 w-3.5',
  md: 'h-4 w-4',
  lg: 'h-5 w-5',
};

interface RadioProps extends Omit<React.ComponentPropsWithRef<'input'>, 'type' | 'size'> {
  /** Size variant */
  size?: 'sm' | 'md' | 'lg';
}

/** One radio on its own, for a table row or a card that carries more than a label. A plain list is a `RadioGroup`. */
export function Radio({ id, size = 'md', disabled, className, ...props }: RadioProps & AutomationProps) {
  return (
    <input
      type="radio"
      disabled={disabled}
      className={cn(
        'shrink-0 border-[rgb(var(--color-border-300))] text-primary-500',
        radioSizeClasses[size],
        'focus:ring-2 focus:ring-primary-500 focus:ring-offset-0',
        'focus-visible:outline-none focus:outline-none',
        disabled && 'cursor-not-allowed opacity-50',
        className
      )}
      style={{ accentColor: 'rgb(var(--color-primary-500))' }}
      {...props}
      {...(id ? withDataAutomationId({ id }) : {})}
    />
  );
}

export const RadioGroup = ({
  options,
  value,
  onChange,
  name,
  id,
  label,
  required,
  disabled,
  className,
  orientation = 'vertical',
  size = 'md',
}: RadioGroupProps & AutomationProps) => {
  // Register with UI reflection system if id is provided
  const updateMetadata = useRegisterUIComponent<FormFieldComponent>({
    type: 'formField',
    fieldType: 'select',
    id: id || '__skip_registration_radiogroup',
    label,
    value,
    disabled,
    required
  });

  // Update metadata when field props change
  useEffect(() => {
    if (updateMetadata) {
      updateMetadata({
        value,
        label,
        disabled,
        required
      });
    }
  }, [value, updateMetadata, label, disabled, required]);

  const handleChange = (optionValue: string) => {
    if (onChange && !disabled) {
      onChange(optionValue);
    }
  };

  return (
    <div
      className={cn(
        'space-y-3',
        orientation === 'horizontal' && 'flex flex-row gap-field space-y-0',
        className
      )}
      role="radiogroup"
      aria-label={label}
      {...(id ? withDataAutomationId({ id }) : {})}
    >
      {options.map((option) => {
        const isSelected = value === option.value;
        const isDisabled = disabled || option.disabled;
        const optionId = `${id || name}-${option.value}`;

        return (
          <div
            key={option.value}
            className="flex items-start space-x-3"
          >
            <Radio
              id={optionId}
              name={name}
              value={option.value}
              checked={isSelected}
              onChange={() => handleChange(option.value)}
              disabled={isDisabled}
              aria-describedby={option.description ? `${optionId}-description` : undefined}
              size={size}
              className="mt-1"
            />
            <div className="space-y-1">
              <label
                htmlFor={optionId}
                className={cn(
                  'flex items-center gap-2 text-sm text-[rgb(var(--color-text-900))] cursor-pointer',
                  isDisabled && 'cursor-not-allowed opacity-50'
                )}
              >
                {option.icon}
                {option.label}
              </label>
              {option.description && (
                <p id={`${optionId}-description`} className="text-sm text-muted-foreground">
                  {option.description}
                </p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default RadioGroup;
