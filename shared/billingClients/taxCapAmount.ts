export function normalizeTaxCapAmount(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !/^\d+$/.test(value.trim()))) {
    throw new Error('Tax rate cap amount must be a non-negative whole number.');
  }
  const cap = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(cap) || cap < 0) {
    throw new Error('Tax rate cap amount must be a non-negative whole number.');
  }
  return cap;
}
