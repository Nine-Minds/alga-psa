'use client';

import * as React from 'react';
import { DateTimeField } from './DateTimeField';

interface DatePickerBaseProps {
  value?: Date;
  /** Only what an empty field means ("No end date"), or the name of a filter. */
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Human-readable label for accessibility */
  label?: string;
  /** Whether the field is required */
  required?: boolean;
  /** Earliest selectable date (inclusive). Days before this are disabled and navigation starts here. */
  minDate?: Date;
  /** Latest selectable date (inclusive). Days after this are disabled, including the "Today" shortcut. */
  maxDate?: Date;
  /** Per-day rule for gaps inside the range; a disabled day cannot be clicked, typed, or reached via "Today". */
  isDateDisabled?: (date: Date) => boolean;
  /** Ref for the component */
  ref?: React.Ref<HTMLDivElement>;
}

interface DatePickerClearableProps extends DatePickerBaseProps {
  /** Whether the value can be cleared */
  clearable: true;
  onChange: (date: Date | undefined) => void;
}

interface DatePickerNonClearableProps extends DatePickerBaseProps {
  /** Whether the value can be cleared */
  clearable?: false;
  onChange: (date: Date) => void;
}

export type DatePickerProps = DatePickerClearableProps | DatePickerNonClearableProps;

/**
 * The date-only member of the field family: a typeable field over a calendar
 * panel. Everything it can do, the date+time and time-only variants do the
 * same way — see DateTimeField.
 */
export function DatePicker({
  value,
  onChange,
  placeholder,
  className,
  disabled,
  id,
  label,
  required,
  clearable = false,
  minDate,
  maxDate,
  isDateDisabled,
  ref
}: DatePickerProps) {
  return (
    <DateTimeField
      variant="date"
      value={value}
      onChange={onChange as (value: Date | string | undefined) => void}
      placeholder={placeholder}
      className={className}
      disabled={disabled}
      clearable={clearable}
      id={id}
      label={label}
      required={required}
      minDate={minDate}
      maxDate={maxDate}
      isDateDisabled={isDateDisabled}
      ref={ref}
    />
  );
}
