'use client';

import { useMemo } from 'react';
import CustomSelect from './CustomSelect';
import { useFormatters } from '../lib/i18n/client';

/** How many months back the list offers, counting the current one. */
const DEFAULT_MONTHS = 24;

/** `YYYY-MM` for a month `offset` months before `from`. */
function monthKey(from: Date, offset: number): string {
  const month = new Date(from.getFullYear(), from.getMonth() - offset, 1);
  return `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * Pick a month, in the app's own select rather than the browser's.
 *
 * `<input type="month">` draws whatever calendar the browser ships, which next to the app's date
 * pickers reads as a different control from a different program — and it can be emptied, which no
 * month-scoped report has an answer for. This lists the recent months instead: always a real month,
 * named in the viewer's locale.
 */
export function MonthSelect({
  id,
  value,
  onChange,
  months = DEFAULT_MONTHS,
  className,
  label,
  disabled,
}: {
  id?: string;
  /** `YYYY-MM`. A value outside the offered window is added to the list so it can still be shown. */
  value: string;
  onChange: (month: string) => void;
  months?: number;
  className?: string;
  label?: string;
  disabled?: boolean;
}) {
  const { formatCalendarDate } = useFormatters();

  const options = useMemo(() => {
    const today = new Date();
    const keys: string[] = [];
    for (let offset = 0; offset < Math.max(1, months); offset += 1) {
      keys.push(monthKey(today, offset));
    }
    // A bookmarked link can name a month older than the list, and dropping it would silently move the
    // report to another month. Keep it, in date order.
    if (value && !keys.includes(value)) {
      keys.push(value);
      keys.sort((left, right) => right.localeCompare(left));
    }
    return keys.map((key) => ({
      value: key,
      label: formatCalendarDate(`${key}-01`, { year: 'numeric', month: 'long' }),
    }));
  }, [months, value, formatCalendarDate]);

  return (
    <CustomSelect
      id={id}
      label={label}
      options={options}
      value={value}
      onValueChange={onChange}
      className={className}
      disabled={disabled}
    />
  );
}

export default MonthSelect;
