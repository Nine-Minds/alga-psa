'use client';

import React from 'react';
import { Input } from './Input';
import { useOptionalI18n } from '../lib/i18n/client';
import { LOCALE_CONFIG } from '../lib/i18n/config';
import { currencyFractionDigits, minorUnitsToDecimalText } from '@alga-psa/core/formatters';
import { useCurrencyFormat } from '../lib/currency/useCurrencyFormat';
import { useNumberText } from '../lib/useNumberText';
import { normalizeNumberText } from '../lib/numberText';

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

export function formatCurrencyValue(
  value: number,
  locale: string,
  currencyCode: string = 'USD',
  maxDecimals = 0,
  useGrouping = true,
): string {
  const fractionDigits = currencyFractionDigits(currencyCode, locale);
  return new Intl.NumberFormat(locale, {
    // `true` would group four digits in languages that do not, such as Spanish.
    ...(useGrouping ? {} : { useGrouping: false }),
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: Math.max(fractionDigits, maxDecimals),
  }).format(value);
}

/**
 * Typed or pasted text as a number, NaN if it holds none. A dot and a comma are
 * both read in every locale, see `normalizeNumberText`. Nothing is rounded.
 */
export function parseCurrencyValue(raw: string, locale: string): number {
  return Number.parseFloat(normalizeNumberText(raw, locale));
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
  onFocus,
  onBlur,
  onKeyDown,
  ...props
}: CurrencyInputProps) {
  const i18n = useOptionalI18n();
  const locale = i18n?.locale ?? LOCALE_CONFIG.defaultLocale;
  const { symbol, currencyCode: tenantCurrency } = useCurrencyFormat();
  const currencyCode = currencyOverride || tenantCurrency;
  const { text, edit, commit, focus, blur } = useNumberText({
    value,
    onChange,
    parse: (raw) => parseCurrencyValue(raw, locale),
    // Some screens store every currency in hundredths: show ¥12.50 as it is, not as ¥13.
    format: (amount) => formatCurrencyValue(amount, locale, currencyCode, 2),
    // No group signs while focused: a comma or dot group would turn into a decimal sign
    // when a digit is deleted ("1,23").
    formatFocused: (amount) => formatCurrencyValue(amount, locale, currencyCode, 2, false).replace('\u2212', '-'),
    sanitize: min !== undefined && min >= 0 ? (raw) => raw.replace(/[-\u2212]/g, '') : undefined,
    min,
    max,
  });

  return (
    <Input
      {...props}
      // It restores the caret of the last edit whenever the text changes, which after
      // a Tab back into the field would undo the selection.
      preserveCursor={false}
      data-number-field=""
      type="text"
      inputMode="decimal"
      className={className}
      placeholder={placeholder ?? formatCurrencyValue(0, locale, currencyCode)}
      value={text}
      onChange={(event) => edit(event.target.value)}
      onFocus={(event) => {
        if (!props.readOnly) focus(event.currentTarget);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        blur();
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
