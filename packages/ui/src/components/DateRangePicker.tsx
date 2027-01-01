import React from 'react';
import { Label } from './Label';
import { DatePicker } from './DatePicker';
import { AutomationProps } from '../ui-reflection/types';
import { useTranslation } from '../lib/i18n/client';
import { dateFromString, dateToString } from '../lib/dateInput';

export interface DateRange {
  from: Date | undefined;
  to: Date | undefined;
}

interface DateRangePickerProps {
  id?: string;
  /** Stands above the two fields, which then show the shape of a date instead of their names. */
  label?: string;
  value: DateRange;
  /** Either end can be emptied; an open end is `undefined`. */
  onChange: (range: DateRange) => void;
  disabled?: boolean;
  /** Latest selectable day for either bound (inclusive). */
  maxDate?: Date;
  /**
   * Keep the span forwards: the end cannot be picked before the start, nor the
   * start after the end. Off by default so existing callers are unchanged.
   */
  constrainOrder?: boolean;
}

export const DateRangePicker = ({
  id,
  label,
  value,
  onChange,
  disabled,
  maxDate,
  constrainOrder = false,
}: DateRangePickerProps & AutomationProps) => {
  const fromMax = constrainOrder && value.to && (!maxDate || value.to < maxDate) ? value.to : maxDate;
  const toMin = constrainOrder ? value.from : undefined;
  const { t } = useTranslation();
  const fromName = t('form.fromDate', { defaultValue: 'From date' });
  const toName = t('form.toDate', { defaultValue: 'To date' });
  return (
    <div id={id} className="space-y-label">
      {label && <Label>{label}</Label>}
      <div className="flex flex-wrap gap-toolbar">
        <DatePicker
          id={id ? `${id}-from` : undefined}
          label={fromName}
          placeholder={label ? undefined : fromName}
          clearable
          value={value.from}
          onChange={(date) => onChange({ ...value, from: date })}
          className="min-w-[160px]"
          disabled={disabled}
          maxDate={fromMax}
        />
        <DatePicker
          id={id ? `${id}-to` : undefined}
          label={toName}
          placeholder={label ? undefined : toName}
          clearable
          value={value.to}
          onChange={(date) => onChange({ ...value, to: date })}
          className="min-w-[160px]"
          disabled={disabled}
          minDate={toMin}
          maxDate={maxDate}
        />
      </div>
    </div>
  );
};

/** Format a Date as a 'YYYY-MM-DD' calendar day using its LOCAL components (not UTC). */
export function formatLocalYMD(date: Date): string {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

/** Days as `yyyy-MM-dd`; an open end is `''`. */
interface StringDateRange {
  from: string;
  to: string;
}

interface StringDateRangePickerProps {
  id?: string;
  label?: string;
  value: StringDateRange;
  onChange: (range: StringDateRange) => void;
}

/** `DateRangePicker` for a screen that keeps its days as text. */
export const StringDateRangePicker = ({
  value,
  onChange,
  ...props
}: StringDateRangePickerProps & AutomationProps) => (
  <DateRangePicker
    {...props}
    value={{ from: dateFromString(value.from), to: dateFromString(value.to) }}
    onChange={({ from, to }) => onChange({ from: dateToString(from), to: dateToString(to) })}
  />
);
