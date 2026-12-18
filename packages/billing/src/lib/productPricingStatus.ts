import type { ProductCatalogRates } from '../hooks/useProductCatalogRates';

export type ProductPricingStatus =
  | 'unselected'
  | 'override'
  | 'catalog'
  | 'unknown'
  | 'missing';

export interface ProductPricingLine {
  service_id?: string | null;
  service_name?: string | null;
  custom_rate?: number | null;
}

/**
 * Classifies how a wizard product line is priced in the contract currency so
 * ProductsStep hints/alerts and ContractWizard step/review validation cannot drift.
 *
 * - `unselected`: no product chosen yet (handled by the product-selection check).
 * - `override`: an explicit unit price override is set (`0` is a valid `$0.00` override).
 * - `unknown`: catalog lookup is still in flight or failed (`lookup === undefined`) with no override.
 * - `catalog`: catalog has a positive price in the contract currency.
 * - `missing`: lookup resolved without a positive price in the contract currency and no override.
 */
export function getProductPricingStatus(
  line: ProductPricingLine,
  lookup: ProductCatalogRates | undefined,
): ProductPricingStatus {
  if (!line.service_id) {
    return 'unselected';
  }
  if (line.custom_rate != null) {
    return 'override';
  }
  if (lookup === undefined) {
    return 'unknown';
  }
  if (lookup.currency_rate != null && lookup.currency_rate > 0) {
    return 'catalog';
  }
  return 'missing';
}

export function isProductMissingPrice(
  line: ProductPricingLine,
  lookup: ProductCatalogRates | undefined,
): boolean {
  return getProductPricingStatus(line, lookup) === 'missing';
}

export interface EvaluatedProductPricingLines<
  T extends ProductPricingLine = ProductPricingLine,
> {
  unselected: T[];
  missing: T[];
  unknown: T[];
}

export function evaluateProductPricingLines<T extends ProductPricingLine>(
  lines: ReadonlyArray<T>,
  catalogRates: Record<string, ProductCatalogRates | undefined>,
): EvaluatedProductPricingLines<T> {
  const unselected: T[] = [];
  const missing: T[] = [];
  const unknown: T[] = [];

  for (const line of lines) {
    const lookup = line?.service_id ? catalogRates[line.service_id] : undefined;
    const status = getProductPricingStatus(line ?? {}, lookup);
    if (status === 'unselected') {
      unselected.push(line);
    } else if (status === 'missing') {
      missing.push(line);
    } else if (status === 'unknown') {
      unknown.push(line);
    }
  }

  return { unselected, missing, unknown };
}

export function hasBlockingProductLineIssues(
  lines: ReadonlyArray<ProductPricingLine>,
  catalogRates: Record<string, ProductCatalogRates | undefined>,
): boolean {
  const { unselected, missing, unknown } = evaluateProductPricingLines(
    lines,
    catalogRates,
  );
  return unselected.length > 0 || missing.length > 0 || unknown.length > 0;
}
