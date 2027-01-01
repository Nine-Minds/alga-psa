/**
 * A vendor's price list currency. `vendors` has no currency column, so it is read
 * off the vendor's own priced entries. Pure and free of database imports: the
 * upsert core and the price list dialog share it.
 */

export interface VendorCurrencyEntry {
  cost_currency?: string | null;
  unit_cost?: number | string | null; // pg returns bigint as a string
  updated_at?: string | Date;
}

/**
 * The currency most of the priced entries use; a tie goes to the most recently
 * updated entry. Unpriced entries don't count. `null` when nothing is priced.
 */
export function pickVendorCurrency(entries: readonly VendorCurrencyEntry[]): string | null {
  const totals = new Map<string, { count: number; latest: number }>();
  for (const entry of entries) {
    const currency = entry.cost_currency?.trim();
    if (!currency || entry.unit_cost == null) continue;
    const total = totals.get(currency) ?? { count: 0, latest: 0 };
    total.count += 1;
    total.latest = Math.max(total.latest, entry.updated_at ? new Date(entry.updated_at).getTime() : 0);
    totals.set(currency, total);
  }
  const [best] = [...totals].sort(
    ([codeA, a], [codeB, b]) => b.count - a.count || b.latest - a.latest || codeA.localeCompare(codeB),
  );
  return best?.[0] ?? null;
}
