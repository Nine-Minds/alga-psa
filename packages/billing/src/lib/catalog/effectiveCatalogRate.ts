import {
  latestEffectivePriceRowsIncludingRetiredByCurrency,
  primaryCurrencyFromEffectiveRows,
  type EffectivePriceRow,
} from './publishedPriceBookRows';

export interface EffectiveCatalogRateInput<T extends EffectivePriceRow & { rate?: unknown }> {
  serviceId: string;
  /** Published `service_prices` rows; rows of other items and future rows are ignored. */
  priceRows: ReadonlyArray<T>;
  /** Currency the rate is wanted in. */
  currencyCode: string | null | undefined;
  tenantCurrency: string;
  /** `service_catalog.default_rate`, the untagged legacy mirror of the primary price. */
  defaultRate: unknown;
  /** The item was introduced by a price-book import, whose mirror is provisional. */
  createdByPriceBook: boolean;
  /** Calendar date (YYYY-MM-DD) the rate applies on. */
  today: string;
}

/**
 * The catalog rate in one currency on one date, in minor units, or null when
 * none applies.
 *
 * A retired exact row is an explicit "no rate". The untagged legacy mirror is
 * safe only while no effective primary row assigns it to a different currency.
 * A legacy zero can represent an unset price. An applicable price row can
 * explicitly set the rate to zero.
 */
export function selectEffectiveCatalogRate<T extends EffectivePriceRow & { rate?: unknown }>(
  input: EffectiveCatalogRateInput<T>,
): number | null {
  const { serviceId, currencyCode, tenantCurrency, defaultRate, createdByPriceBook, today } = input;
  const latest = latestEffectivePriceRowsIncludingRetiredByCurrency<T>(
    input.priceRows.filter((row) => row.service_id === serviceId),
    today,
  );
  const exact = latest.get(`${serviceId}|${currencyCode}`);
  if (exact) return exact.is_retired ? null : Number(exact.rate);
  const primary = primaryCurrencyFromEffectiveRows(latest.values(), serviceId);
  if (
    currencyCode && currencyCode === tenantCurrency
    && (!primary || primary === currencyCode)
    && !createdByPriceBook
    && defaultRate != null
  ) {
    const legacyRate = Number(defaultRate);
    return legacyRate === 0 ? null : legacyRate;
  }
  return null;
}
