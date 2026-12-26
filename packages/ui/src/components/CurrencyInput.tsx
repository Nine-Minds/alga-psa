'use client';

import React, { useState, useEffect } from 'react';
import { Input } from './Input';
import { useOptionalI18n } from '../lib/i18n/client';
import { LOCALE_CONFIG } from '../lib/i18n/config';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { useCurrencyFormat } from '../lib/currency/useCurrencyFormat';

interface CurrencyInputProps {
  id?: string;
  label?: string;
  value?: number;
  onChange?: (value: number | undefined) => void;
  currencyCode?: string;
  allowNegative?: boolean;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
  className?: string;
  containerClassName?: string;
}

export function getNumberSeparators(locale: string): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
  return {
    group: parts.find((p) => p.type === 'group')?.value ?? ',',
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
  };
}

export function formatCurrencyValue(value: number, locale: string, currencyCode: string = 'USD'): string {
  const fractionDigits = currencyFractionDigits(currencyCode, locale);
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(value);
}

/** Parse a complete locale number; never discard unknown characters or a malformed group. */
export function parseCurrencyValue(raw: string, locale: string): number {
  const { group, decimal } = getNumberSeparators(locale);
  const text = raw.trim();
  // A dot is an unambiguous decimal alternative only when it is not the locale's group separator.
  const separator = decimal !== '.' && group !== '.' && !text.includes(decimal) ? '.' : decimal;
  const parts = text.split(separator);
  if (parts.length > 2 || (parts[1] !== undefined && !/^\d*$/.test(parts[1]))) return NaN;
  let integer = parts[0];
  const localeMinus = new Intl.NumberFormat(locale).formatToParts(-1)
    .find((part) => part.type === 'minusSign')?.value ?? '-';
  const minus = integer.startsWith('-') ? '-' : integer.startsWith(localeMinus) ? localeMinus : '';
  const negative = minus !== '';
  if (negative) integer = integer.slice(minus.length);
  const whitespaceGroup = /^[\s\u00a0\u202f]$/.test(group);
  if (whitespaceGroup) integer = integer.replace(/[ \u00a0\u202f]/g, group);
  const groups = integer.split(group);
  if (groups.length > 1) {
    // Intl also supports asymmetric grouping, e.g. 12,34,567 under en-IN.
    const sizes = new Intl.NumberFormat(locale).formatToParts(1234567890123)
      .filter((part) => part.type === 'integer').map((part) => part.value.length);
    const primary = sizes[sizes.length - 1];
    const secondary = sizes[sizes.length - 2] ?? primary;
    if (!groups.every((chunk) => /^\d+$/.test(chunk))
      || groups.at(-1)!.length !== primary
      || groups[0].length > secondary
      || groups.slice(1, -1).some((chunk) => chunk.length !== secondary)) return NaN;
    integer = groups.join('');
  }
  if (!/^\d*$/.test(integer) || !(integer || parts[1])) return NaN;
  const numeric = Number(`${negative ? '-' : ''}${integer || '0'}${parts.length === 2 ? `.${parts[1]}` : ''}`);
  return Number.isFinite(numeric) ? numeric : NaN;
}

export function CurrencyInput({
  id,
  label,
  value,
  onChange,
  currencyCode = 'USD',
  allowNegative = true,
  disabled = false,
  required,
  placeholder,
  className = '',
  containerClassName,
}: CurrencyInputProps) {
  const i18n = useOptionalI18n();
  const locale = i18n?.locale ?? LOCALE_CONFIG.defaultLocale;
  const { symbol } = useCurrencyFormat();
  const [displayValue, setDisplayValue] = useState('');
  // Emit the same currency precision that blur displays, including submission before blur.
  const parseValue = (raw: string) => {
    const numeric = parseCurrencyValue(raw, locale);
    // Check before currency rounding can turn a negative fraction into zero.
    if (!allowNegative && numeric < 0) return NaN;
    return Number.isFinite(numeric)
      ? parseCurrencyValue(formatCurrencyValue(numeric, locale, currencyCode), locale)
      : NaN;
  };

  // Only sync from `value` when the change is external. While the user types,
  // the parent echoes back what we just parsed, and reformatting here would
  // rewrite the text mid-keystroke ("1" → "1.00"). Blur does the formatting.
  useEffect(() => {
    const parsed = parseValue(displayValue);
    if (value === undefined || value === null || isNaN(value)) {
      if (displayValue !== '' && !isNaN(parsed)) {
        setDisplayValue('');
      }
      return;
    }
    if (parsed !== value) {
      setDisplayValue(formatCurrencyValue(value, locale, currencyCode));
    }
  }, [currencyCode, value, locale]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDisplayValue(raw);

    const numeric = parseValue(raw);
    if (raw === '' || isNaN(numeric)) {
      onChange?.(undefined);
    } else {
      onChange?.(numeric);
    }
  };

  const handleBlur = () => {
    const numeric = parseValue(displayValue);
    if (!isNaN(numeric)) {
      setDisplayValue(formatCurrencyValue(numeric, locale, currencyCode));
    } else {
      setDisplayValue('');
    }
  };

  return (
    <Input
      id={id}
      label={label}
      type="text"
      value={displayValue}
      onChange={handleChange}
      onBlur={handleBlur}
      placeholder={placeholder ?? formatCurrencyValue(0, locale, currencyCode)}
      disabled={disabled}
      required={required}
      className={className}
      containerClassName={containerClassName}
      leadingAdornment={symbol(currencyCode)}
    />
  );
}
