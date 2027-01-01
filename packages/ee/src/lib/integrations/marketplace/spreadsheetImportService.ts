/**
 * Community Edition (CE) inert stub for the Enterprise marketplace spreadsheet
 * import preview & apply service. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceMappingError,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';

export type MarketplaceMonetaryDestinationKind =
  | 'wholesale_cost'
  | 'suggested_retail_reference'
  | 'catalog_sell_price';

export interface MarketplaceSpreadsheetMonetaryDestination {
  header: string;
  target: string;
  destinationKind: MarketplaceMonetaryDestinationKind;
  currencyCode: string | null;
  writesToCatalogSellPrice: boolean;
  writesToSupplierOfferCost: boolean;
}

export interface MarketplaceSpreadsheetSellPriceInput {
  header: string;
  currency: string | null;
  amountText: string;
  error: string | null;
}

export interface MarketplaceSpreadsheetRowInput {
  sourceRow: number;
  dataRow?: number;
  itemRef: string | null;
  sku: string | null;
  name: string | null;
  vendorName: string | null;
  offerCode: string | null;
  offerName: string | null;
  billingTerm: string | null;
  commitmentTerm: string | null;
  unitOfMeasure: string | null;
  effectiveDate: string | null;
  effectiveDateError: string | null;
  wholesaleCost: string | null;
  wholesaleCostRaw: string | null;
  wholesaleCostError: string | null;
  wholesaleCurrency: string | null;
  wholesaleCurrencyError: string | null;
  suggestedRetail: string | null;
  suggestedRetailRaw: string | null;
  suggestedRetailError?: string | null;
  suggestedRetailCurrency: string | null;
  sellPrices: MarketplaceSpreadsheetSellPriceInput[];
}

export interface MarketplaceSpreadsheetJobConfig {
  sourceDigest: string;
  fileName?: string | null;
  defaultEffectiveDate: string;
  defaultCurrency?: string | null;
  monetaryDestinations: MarketplaceSpreadsheetMonetaryDestination[];
  rows: MarketplaceSpreadsheetRowInput[];
  defaultCostAuthorityPolicy?: MarketplaceCostSourceKind | null;
  rowAuthorityPolicies?: Record<string, MarketplaceCostSourceKind>;
  rowProductOverrides?: Record<string, string>;
}

export type MarketplaceSpreadsheetMatchStatus = 'matched' | 'unmatched' | 'ambiguous';

export interface MarketplaceRefusedAmount {
  text: string;
  reason: string;
}

export interface MarketplaceSpreadsheetPreviewRow {
  sourceRow: number;
  matchStatus: MarketplaceSpreadsheetMatchStatus;
  productName: string | null;
  productSku: string | null;
  matchedServiceId: string | null;
  vendorName: string | null;
  offerCode: string | null;
  offerName: string | null;
  offerKey: string;
  existingOfferId: string | null;
  billingTerm: string | null;
  commitmentTerm: string | null;
  unitOfMeasure: string;
  effectiveDate: string;
  wholesaleCost: string | null;
  wholesaleCurrency: string | null;
  suggestedRetail: string | null;
  suggestedRetailCurrency: string | null;
  sellPrices: Array<{
    header: string;
    currency: string | null;
    amountText: string;
    minorUnits: number | null;
    error: string | null;
  }>;
  existingOfferAuthorityPolicy: MarketplaceCostSourceKind | null;
  selectedAuthorityPolicy: MarketplaceCostSourceKind | null;
  competingSources: MarketplaceCostSourceKind[];
  requiresAuthorityChoice: boolean;
  validationError: string | null;
  refusedWholesaleCost?: MarketplaceRefusedAmount;
  refusedSuggestedRetail?: MarketplaceRefusedAmount;
}

export interface MarketplaceSpreadsheetPreviewSummary {
  totalRows: number;
  wholesaleRows: number;
  matchedProducts: number;
  unmatchedProducts: number;
  ambiguousProducts: number;
  authorityConflicts: number;
  invalidRows: number;
}

export interface MarketplaceSpreadsheetPreviewResult {
  monetaryDestinations: MarketplaceSpreadsheetMonetaryDestination[];
  rows: MarketplaceSpreadsheetPreviewRow[];
  summary: MarketplaceSpreadsheetPreviewSummary;
  hasUnresolvedAuthorityConflicts: boolean;
  previewToken: string;
}

export interface ApplyMarketplaceSpreadsheetOptions {
  publishCatalogSellPrices?: boolean;
  today?: string;
}

export interface ApplyMarketplaceSpreadsheetRowOutcome {
  sourceRow: number;
  serviceId: string | null;
  supplierOfferId: string | null;
  costEntryId: string | null;
  costCreated: boolean;
  authorityPolicyApplied: MarketplaceCostSourceKind | null;
  publishedSellCurrencies: string[];
  skippedReason: string | null;
}

export interface ApplyMarketplaceSpreadsheetResult {
  appliedWholesaleCount: number;
  reusedWholesaleCount: number;
  publishedSellPriceCount: number;
  skippedCount: number;
  rows: ApplyMarketplaceSpreadsheetRowOutcome[];
}

export async function previewMarketplaceSpreadsheetImport(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _config: MarketplaceSpreadsheetJobConfig
): Promise<MarketplaceSpreadsheetPreviewResult> {
  throw new MarketplaceMappingError(
    'edition_unavailable',
    'Marketplace spreadsheet import requires Alga PSA Pro / Enterprise Edition.'
  );
}

export async function applyMarketplaceSpreadsheetImport(
  _conn: Knex | Knex.Transaction,
  _tenant: string,
  _actorUserId: string,
  _config: MarketplaceSpreadsheetJobConfig,
  _options?: ApplyMarketplaceSpreadsheetOptions
): Promise<ApplyMarketplaceSpreadsheetResult> {
  throw new MarketplaceMappingError(
    'edition_unavailable',
    'Marketplace spreadsheet import requires Alga PSA Pro / Enterprise Edition.'
  );
}
