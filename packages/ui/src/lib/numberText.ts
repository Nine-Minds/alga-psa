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
