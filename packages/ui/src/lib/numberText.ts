/**
 * For a form that keeps its numbers as text and parses them when it saves:
 * the text of a shared number field's value, and back. '' is no value.
 */
export function numberToText(value: number | null | undefined): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '';
  // Not String(): it writes small numbers as "1e-7".
  return value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

export function textToNumber(text: string | null | undefined): number | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isNaN(value) ? undefined : value;
}

const GROUPED = /^-?[1-9]\d{0,2}(?:[.,]\d{3})+$/;

export function getNumberSeparators(locale: string): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
  return {
    group: parts.find((p) => p.type === 'group')?.value ?? ',',
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
  };
}

/**
 * Typed or pasted text as a plain decimal string. With both separators the last
 * one is the decimal sign. A single separator that is not the locale's decimal
 * sign is still read as one ("1,5" in English is 1.5), unless it groups
 * thousands ("1,500" is 1500).
 */
export function normalizeNumberText(raw: string, locale: string): string {
  const kept = raw.replace(/\u2212/g, '-').replace(/[^\d.,-]/g, '');
  const separators: string[] = kept.match(/[.,]/g) ?? [];
  const last = separators[separators.length - 1];
  let decimal: string | undefined = last;
  if (separators.includes('.') && separators.includes(',')) {
    if (separators.filter((separator) => separator === last).length > 1) decimal = last === '.' ? ',' : '.';
  } else if (GROUPED.test(kept) && (separators.length > 1 || last !== getNumberSeparators(locale).decimal)) {
    decimal = undefined;
  }
  const point = decimal === undefined ? -1 : kept.lastIndexOf(decimal);
  return Array.from(kept, (character, index) => {
    if (character === '-') return index === 0 ? character : '';
    if (character === '.' || character === ',') return index === point ? '.' : '';
    return character;
  }).join('');
}
