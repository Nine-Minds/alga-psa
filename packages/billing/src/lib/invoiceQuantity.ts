/**
 * Pure display rounding and formatting helpers for invoice quantities.
 *
 * Display-only: never use these to alter stored 6dp `invoice_charges.quantity`,
 * authoritative billed minutes, derived 6dp time-collection hours, or monetary
 * calculations (line totals, subtotals, tax, or invoice totals).
 */

/**
 * Rounds display quantities to 2 decimal places while leaving integers
 * untouched (e.g. `2.083333 -> 2.08`, `3 -> 3`, `2.5 -> 2.5`).
 * Normalizes `-0` to `0` and returns `0` for non-finite inputs.
 */
export function roundInvoiceQuantity(quantity: number): number {
  if (!Number.isFinite(quantity)) {
    return 0;
  }
  const rounded = Number.isInteger(quantity) ? quantity : Math.round(quantity * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Formats an invoice quantity for explanation strings: integers render without
 * decimals (`3 -> "3"`), while fractional values render with two decimal places
 * (`2.5 -> "2.50"`, `2.083333 -> "2.08"`).
 */
export function formatInvoiceQuantity(quantity: number): string {
  const rounded = roundInvoiceQuantity(quantity);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}
