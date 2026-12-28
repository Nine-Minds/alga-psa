'use client';

import React from 'react';
import { Input } from './Input';
import { useOptionalI18n } from '../lib/i18n/client';
import { LOCALE_CONFIG } from '../lib/i18n/config';
import { clampNumber, useNumberText } from '../lib/useNumberText';
import { getNumberSeparators } from './CurrencyInput';

const GROUPED = /^-?[1-9]\d{0,2}(?:[.,]\d{3})+$/;

/**
 * Typed or pasted text as a plain decimal string. With both separators the last
 * one is the decimal sign. A single separator that is not the locale's decimal
 * sign is still read as one ("1,5" in English is 1.5), unless it groups
 * thousands ("1,500" is 1500).
 */
function normalizeNumberText(raw: string, locale: string): string {
  const kept = raw.replace(/\u2212/g, '-').replace(/[^\d.,-]/g, '');
  const separators: string[] = kept.match(/[.,]/g) ?? [];
  const last = separators[separators.length - 1];
  let decimal: string | undefined = last;
  if (separators.includes('.') && separators.includes(',')) {
    if (separators.filter((separator) => separator === last).length > 1) decimal = last === '.' ? ',' : '.';
  } else if (GROUPED.test(kept) && (separators.length > 1 || last !== getNumberSeparators(locale).decimal)) {
    decimal = undefined;
  }
  const point = decimal === undefined ? -1 : kept.indexOf(decimal);
  return Array.from(kept, (character, index) => {
    if (character === '-') return index === 0 ? character : '';
    if (character === '.' || character === ',') return index === point ? '.' : '';
    return character;
  }).join('');
}

/** NaN while the text is empty or incomplete ("-", "."). */
export function parseNumericValue(raw: string, locale: string, maxDecimals?: number): number {
  const parsed = Number.parseFloat(normalizeNumberText(raw, locale));
  if (Number.isNaN(parsed) || maxDecimals === undefined) return parsed;
  // Rounded by Intl so the number always equals the text formatNumericValue shows.
  return Number(formatNumericValue(parsed, 'en', maxDecimals)) + 0;
}

/** No thousands separators: they would turn into decimal signs while the number is edited. */
export function formatNumericValue(value: number, locale: string, maxDecimals: number, minDecimals = 0): string {
  return new Intl.NumberFormat(locale, {
    useGrouping: false,
    minimumFractionDigits: minDecimals,
    maximumFractionDigits: maxDecimals,
  }).format(value).replace('\u2212', '-');
}

/** One arrow key press. An empty field (NaN) starts from `min`, else from 0. */
export function stepNumericValue(
  value: number,
  direction: 1 | -1,
  { step = 1, min, max, maxDecimals = 2 }: { step?: number; min?: number; max?: number; maxDecimals?: number } = {},
): number {
  const next = (Number.isNaN(value) ? min ?? 0 : value) + direction * step;
  return clampNumber(parseNumericValue(formatNumericValue(next, 'en', maxDecimals), 'en', maxDecimals), min, max);
}

function sanitizeNumberText(raw: string, previous: string, locale: string, maxDecimals: number, allowNegative: boolean): string {
  let kept = raw.replace(/\u2212/g, '-').replace(/[^\d.,-]/g, '');
  kept = (allowNegative && kept.startsWith('-') ? '-' : '') + kept.replace(/-/g, '');
  if (maxDecimals > 0 || !/[.,]/.test(kept)) return kept;
  // A typed separator is ignored; a pasted fraction is cut.
  if (kept.replace(/[.,]/g, '') === previous) return previous;
  return normalizeNumberText(kept, locale).split('.')[0];
}

type NumericInputProps = Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'type' | 'min' | 'max' | 'step'> & {
  value?: number | null;
  /** `undefined` while the field is empty or holds only a sign. */
  onChange?: (value: number | undefined) => void;
  /** Most decimals the field keeps; 0 makes it a whole-number field. */
  maxDecimals?: number;
  /** Decimals the field pads to when it is left. */
  minDecimals?: number;
  /** Shorthand for the same `maxDecimals` and `minDecimals`. */
  precision?: number;
  /** Applied when the field is left, not while typing. */
  min?: number;
  max?: number;
  /** What the up and down arrow keys add. */
  step?: number;
  /** Shown beside the field, translated by the caller. */
  unit?: string;
};

/**
 * The shared number field. Rules: docs/ui/design_guidelines.md#number-fields.
 * Money uses CurrencyInput.
 */
export function NumericInput({
  value,
  onChange,
  precision,
  maxDecimals = precision ?? 2,
  minDecimals = precision ?? 0,
  min,
  max,
  step = 1,
  unit,
  placeholder,
  onBlur,
  onKeyDown,
  ...props
}: NumericInputProps) {
  const i18n = useOptionalI18n();
  const locale = i18n?.locale ?? LOCALE_CONFIG.defaultLocale;
  const parse = (text: string) => parseNumericValue(text, locale, maxDecimals);
  const format = (number: number) => formatNumericValue(number, locale, maxDecimals, minDecimals);
  const { text, edit, enter, commit } = useNumberText({
    value,
    onChange,
    parse,
    format,
    sanitize: (raw, previous) => sanitizeNumberText(raw, previous, locale, maxDecimals, min === undefined || min < 0),
    min,
    max,
  });

  const input = (
    <Input
      {...props}
      containerClassName={props.containerClassName ?? (unit ? 'min-w-0 flex-1' : undefined)}
      type="text"
      inputMode={maxDecimals === 0 ? 'numeric' : 'decimal'}
      placeholder={placeholder ?? format(0)}
      value={text}
      onChange={(event) => edit(event.target.value)}
      onBlur={(event) => {
        commit();
        onBlur?.(event);
      }}
      onKeyDown={(event) => {
        const plainKey = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
        if (plainKey && !props.readOnly && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          event.preventDefault();
          enter(stepNumericValue(parse(text), event.key === 'ArrowUp' ? 1 : -1, { step, min, max, maxDecimals }));
        }
        // Enter submits a form without leaving the field.
        if (event.key === 'Enter') commit();
        onKeyDown?.(event);
      }}
    />
  );
  if (!unit) return input;
  return (
    <div className="flex items-center gap-2">
      {input}
      <span className="text-sm font-medium text-[rgb(var(--color-text-500))]">{unit}</span>
    </div>
  );
}
