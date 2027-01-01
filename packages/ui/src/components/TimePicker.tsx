'use client';

import * as React from 'react';
import { DateTimeField } from './DateTimeField';

export interface TimePickerProps {
  value?: string;
  onChange: (value: string) => void;
  /** Only what an empty field means, or the name of a filter. */
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  /** Whether the value can be cleared; `onChange` then gets `''` */
  clearable?: boolean;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Human-readable label for accessibility */
  label?: string;
  /** Whether the field is required */
  required?: boolean;
  /** Ref for the component */
  ref?: React.Ref<HTMLDivElement>;
}

/**
 * The time-only member of the field family: the same typeable field, over the
 * panel with the calendar pane dropped. Shortcuts like `930p`, `1435` and
 * `2:35 pm` parse everywhere now, not only where a caller opted in.
 */
export function TimePicker({
  value,
  onChange,
  placeholder,
  className,
  disabled,
  id,
  label,
  required,
  clearable = false,
  ref
}: TimePickerProps) {
  return (
    <DateTimeField
      variant="time"
      value={value}
      onChange={onChange as (value: Date | string | undefined) => void}
      placeholder={placeholder}
      className={className}
      disabled={disabled}
      id={id}
      label={label}
      required={required}
      clearable={clearable}
      ref={ref}
    />
  );
}
