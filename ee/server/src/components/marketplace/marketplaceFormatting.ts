import type { CurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';

/**
 * Formats an exact `numeric(20, 6)` decimal string with the configured
 * currency formatter (`useCurrencyFormat`), preserving sub-minor precision
 * if present without ever hardcoding a currency code.
 */
export function formatDecimalMoney(
  format: CurrencyFormat,
  decimalText: string | null | undefined,
  currencyCode: string | null | undefined
): string {
  if (!decimalText || !currencyCode) return '—';
  const trimmed = decimalText.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return `${trimmed} ${currencyCode}`;

  const negative = match[1] === '-';
  const intPart = match[2];
  const fracRaw = match[3] ?? '';
  const digits = format.fractionDigits(currencyCode);
  const trimmedFrac = fracRaw.replace(/0+$/, '');

  if (trimmedFrac.length > digits) {
    return `${negative ? '-' : ''}${format.symbol(currencyCode)}${intPart}.${trimmedFrac} (${currencyCode})`;
  }

  const padded = fracRaw.slice(0, digits).padEnd(digits, '0');
  const minor = Number(
    BigInt(intPart) * 10n ** BigInt(digits) + (digits > 0 ? BigInt(padded) : 0n)
  );
  if (!Number.isSafeInteger(minor)) {
    return `${negative ? '-' : ''}${format.symbol(currencyCode)}${intPart}${trimmedFrac ? `.${trimmedFrac}` : ''} (${currencyCode})`;
  }
  const formatted = format.money(minor, currencyCode);
  return negative && minor > 0 ? `-${formatted}` : formatted;
}

/** Formats a decimal fraction rate (e.g. "0.200000") as a readable percentage ("20%"). */
export function formatRatePercent(rateDecimal: string | null | undefined): string {
  if (!rateDecimal) return '—';
  const num = Number(rateDecimal);
  if (!Number.isFinite(num)) return rateDecimal;
  const pct = num * 100;
  return `${Number(pct.toFixed(4))}%`;
}

/** Converts a percentage string entered by an admin (e.g. "20") into a decimal string ("0.200000"). */
export function percentInputToRateDecimal(percentText: string): string | null {
  const trimmed = percentText.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return (num / 100).toFixed(6);
}

/** Formats a `numeric(20, 6)` quantity cleanly without trailing zeroes. */
export function formatQuantityDecimal(value: string | null | undefined): string {
  if (value == null || value === '') return '—';
  const trimmed = value.trim();
  if (!trimmed.includes('.')) return trimmed;
  return trimmed.replace(/\.?0+$/, '') || '0';
}

export function formatIsoDateShort(value: string | null | undefined): string {
  if (!value) return '—';
  return value.length >= 10 ? value.slice(0, 10) : value;
}
