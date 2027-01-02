'use client';

import React from 'react';
import { Input } from './Input';
import { useOptionalI18n } from '../lib/i18n/client';
import { LOCALE_CONFIG } from '../lib/i18n/config';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { useCurrencyFormat } from '../lib/currency/useCurrencyFormat';
import { useNumberText } from '../lib/useNumberText';

type CurrencyInputProps = Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'type' | 'min' | 'max' | 'step' | 'leadingAdornment'> & {
  value?: number | null;
  /** `undefined` while the field is empty. */
  onChange?: (value: number | undefined) => void;
  /** The tenant's currency unless set. */
  currencyCode?: string;
  /** Applied when the field is left; from 0 up, a minus sign is not accepted. */
  min?: number;
  max?: number;
};

export function getNumberSeparators(locale: string): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
  return {
    group: parts.find((p) => p.type === 'group')?.value ?? ',',
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
  };
}

export function formatCurrencyValue(value: number, locale: string, currencyCode: string = 'USD', maxDecimals = 0): string {
  const fractionDigits = currencyFractionDigits(currencyCode, locale);
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: Math.max(fractionDigits, maxDecimals),
  }).format(value);
}

function getLocaleMinus(locale: string): string {
  return new Intl.NumberFormat(locale).formatToParts(-1)
    .find((part) => part.type === 'minusSign')?.value ?? '-';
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
  const localeMinus = getLocaleMinus(locale);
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
      || groups[groups.length - 1].length !== primary
      || groups[0].length > secondary
      || groups.slice(1, -1).some((chunk) => chunk.length !== secondary)) return NaN;
    integer = groups.join('');
  }
  if (!/^\d*$/.test(integer) || !(integer || parts[1])) return NaN;
  const numeric = Number(`${negative ? '-' : ''}${integer || '0'}${parts.length === 2 ? `.${parts[1]}` : ''}`);
  return Number.isFinite(numeric) ? numeric : NaN;
}

/**
 * The shared money field. Rules: docs/ui/design_guidelines.md#number-fields.
 */
export function CurrencyInput({
  value,
  onChange,
  currencyCode: currencyOverride,
  min,
  max,
  placeholder,
  className = '',
  onBlur,
  onKeyDown,
  ...props
}: CurrencyInputProps) {
  const i18n = useOptionalI18n();
  const locale = i18n?.locale ?? LOCALE_CONFIG.defaultLocale;
  const localeMinus = getLocaleMinus(locale);
  const { symbol, currencyCode: tenantCurrency } = useCurrencyFormat();
  const currencyCode = currencyOverride || tenantCurrency;
  const { text, edit, commit } = useNumberText({
    value,
    onChange,
    parse: (raw) => parseCurrencyValue(raw, locale),
    // Some screens store every currency in hundredths: show ¥12.50 as it is, not as ¥13.
    format: (amount) => formatCurrencyValue(amount, locale, currencyCode, 2),
    sanitize: min !== undefined && min >= 0
      ? (raw) => {
          const stripped = raw.replace(/-/g, '');
          return localeMinus !== '-' ? stripped.split(localeMinus).join('') : stripped;
        }
      : undefined,
    min,
    max,
  });

  return (
    <Input
      {...props}
      data-number-field=""
      type="text"
      inputMode="decimal"
      className={className}
      placeholder={placeholder ?? formatCurrencyValue(0, locale, currencyCode)}
      value={text}
      onChange={(event) => edit(event.target.value)}
      onBlur={(event) => {
        commit();
        onBlur?.(event);
      }}
      onKeyDown={(event) => {
        // Enter submits a form without leaving the field.
        if (event.key === 'Enter') commit();
        onKeyDown?.(event);
      }}
      leadingAdornment={symbol(currencyCode)}
    />
  );
}
