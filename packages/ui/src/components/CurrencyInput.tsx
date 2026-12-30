'use client';

import React from 'react';
import { Input } from './Input';
import { useOptionalI18n } from '../lib/i18n/client';
import { LOCALE_CONFIG } from '../lib/i18n/config';
import { currencyFractionDigits, minorUnitsToDecimalText } from '@alga-psa/core/formatters';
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

/**
 * Parse user input under the given locale's number conventions. Keeps digits,
 * sign, and the locale's decimal separator (normalized to '.'); drops
 * everything else, which covers group separators including the plain-space,
 * NBSP, and narrow-NBSP variants.
 */
export function parseCurrencyValue(raw: string, locale: string): number {
  const { decimal } = getNumberSeparators(locale);
  let normalized = '';
  for (const ch of raw) {
    if ((ch >= '0' && ch <= '9') || ch === '-') {
      normalized += ch;
    } else if (ch === decimal) {
      normalized += '.';
    }
  }
  return parseFloat(normalized);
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
  const { symbol, currencyCode: tenantCurrency } = useCurrencyFormat();
  const currencyCode = currencyOverride || tenantCurrency;
  const { text, edit, commit } = useNumberText({
    value,
    onChange,
    parse: (raw) => parseCurrencyValue(raw, locale),
    // Some screens store every currency in hundredths: show ¥12.50 as it is, not as ¥13.
    format: (amount) => formatCurrencyValue(amount, locale, currencyCode, 2),
    sanitize: min !== undefined && min >= 0 ? (raw) => raw.replace(/-/g, '') : undefined,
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

type CurrencyTextInputProps = Omit<CurrencyInputProps, 'onChange' | 'value' | 'min' | 'max'> & {
  value: string;
  onChange: (text: string) => void;
};

/** A currency field for forms that must validate the exact text before converting to minor units. */
export function CurrencyTextInput({ currencyCode: currencyOverride, value, onChange, placeholder, ...props }: CurrencyTextInputProps) {
  const locale = useOptionalI18n()?.locale ?? LOCALE_CONFIG.defaultLocale;
  const { symbol, currencyCode: tenantCurrency } = useCurrencyFormat();
  const currency = currencyOverride || tenantCurrency;
  return (
    <Input
      {...props}
      data-number-field=""
      type="text"
      inputMode="decimal"
      value={value}
      onChange={event => onChange(event.target.value)}
      placeholder={placeholder ?? minorUnitsToDecimalText(0, currency, locale)}
      leadingAdornment={symbol(currency)}
    />
  );
}
