/**
 * Enterprise marketplace spreadsheet import preview & apply service
 * (plan pl-1c2265e9, slice S17, features F033, T017).
 *
 * Bridges CSV/XLSX price-book spreadsheets containing wholesale/buy cost,
 * suggested retail (MSRP reference-only), and MSP sell price columns into:
 *   - S4 supplier offer & dated cost evidence (`upsertSupplierOffer`,
 *     `mapSupplierOfferToProduct`, `setSupplierOfferCostAuthorityPolicy`,
 *     `recordSupplierOfferCost` with `sourceKind: 'csv_import'`)
 *   - Existing catalogue price writer (`writeServiceCatalogPricing`) for
 *     explicit MSP sell prices when requested (never publishing MSRP/retail
 *     as MSP sell price).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { currencyFractionDigits } from '@alga-psa/core';
import {
  writeServiceCatalogPricing,
  todayCalendarDate,
} from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { lockTenantBilling } from '@alga-psa/billing/lib/billing/billingMutationLock';
import {
  MarketplaceMappingError,
  assertCostSourceKind,
  assertIsoCurrencyCode,
  normalizeNumeric20_6,
  resolveCostCandidatesPure,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import {
  listOfferCostEntries,
  mapSupplierOfferToProduct,
  recordSupplierOfferCost,
  setSupplierOfferCostAuthorityPolicy,
  upsertSupplierOffer,
  type MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';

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
  /** Absent in jobs saved when `sourceRow` still counted the rows with data. */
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
  /** Explicit product overrides by sourceRow string when admin manually maps an offer row. */
  rowProductOverrides?: Record<string, string>;
}

export type MarketplaceSpreadsheetMatchStatus = 'matched' | 'unmatched' | 'ambiguous';

/** An amount as typed that is not imported, so that the browser can say so in the user's language. */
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
  /** Set when this is what `validationError` says. */
  refusedWholesaleCost?: MarketplaceRefusedAmount;
  /** Only for reference, so the row is imported without it. */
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
  /** Also publish valid MSP sell price columns to `service_prices` via `writeServiceCatalogPricing`. */
  publishCatalogSellPrices?: boolean;
  /** Default today date override for `writeServiceCatalogPricing` mirroring. */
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

function slugifyKeySegment(value: string | null | undefined, fallback: string): string {
  const cleaned = (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function deriveCsvOfferKey(row: MarketplaceSpreadsheetRowInput, matchedSku: string | null): string {
  const vendorPart = slugifyKeySegment(row.vendorName, 'default-vendor');
  const codePart = slugifyKeySegment(row.offerCode ?? row.sku ?? matchedSku ?? row.name, `row-${row.dataRow ?? row.sourceRow}`);
  const termPart = slugifyKeySegment(
    [row.commitmentTerm, row.billingTerm].filter(Boolean).join('_'),
    'standard'
  );
  return `csv:${vendorPart}:${codePart}:${termPart}`;
}

function parseSellMinorUnits(amountText: string, currency: string | null): number | null {
  if (!currency) return null;
  const trimmed = amountText.trim().replace(/^(?:[$€£¥]|US\$|CA\$|A\$)\s*/i, '').replace(/,/g, '');
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const digits = currencyFractionDigits(currency);
  const frac = match[2] ?? '';
  if (frac.length > digits) return null;
  const padded = frac.padEnd(digits, '0');
  const minor = Number(BigInt(match[1]) * 10n ** BigInt(digits) + (digits > 0 ? BigInt(padded) : 0n));
  return Number.isSafeInteger(minor) ? minor : null;
}

interface CatalogProductRow {
  service_id: string;
  service_name: string;
  sku: string | null;
  unit_of_measure: string | null;
}

interface VendorLookupRow {
  vendor_id: string;
  vendor_name: string;
}

async function loadTenantProductsAndVendors(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<{
  products: CatalogProductRow[];
  vendors: VendorLookupRow[];
  offers: MarketplaceSupplierOfferRow[];
}> {
  const db = tenantDb(conn, tenant);
  const [products, vendors, offers] = await Promise.all([
    db
      .table('service_catalog')
      .where({ item_kind: 'product' })
      .select<CatalogProductRow[]>('service_id', 'service_name', 'sku', 'unit_of_measure'),
    db
      .table('vendors')
      .select<VendorLookupRow[]>('vendor_id', 'vendor_name'),
    db
      .table('marketplace_supplier_offers')
      .whereNot({ mapping_status: 'archived' })
      .select<MarketplaceSupplierOfferRow[]>('*'),
  ]);
  return { products, vendors, offers };
}

function matchProductForRow(
  row: MarketplaceSpreadsheetRowInput,
  products: readonly CatalogProductRow[],
  overrideServiceId: string | undefined
): { status: MarketplaceSpreadsheetMatchStatus; product: CatalogProductRow | null } {
  if (overrideServiceId) {
    const exact = products.find((p) => p.service_id === overrideServiceId) ?? null;
    if (exact) return { status: 'matched', product: exact };
  }
  if (row.itemRef) {
    const byId = products.find((p) => p.service_id === row.itemRef) ?? null;
    if (byId) return { status: 'matched', product: byId };
  }
  if (row.sku) {
    const normSku = row.sku.trim().toLowerCase();
    const matches = products.filter((p) => (p.sku ?? '').trim().toLowerCase() === normSku);
    if (matches.length === 1) return { status: 'matched', product: matches[0] };
    if (matches.length > 1) return { status: 'ambiguous', product: null };
  }
  if (row.name) {
    const normName = row.name.trim().toLowerCase();
    const matches = products.filter((p) => p.service_name.trim().toLowerCase() === normName);
    if (matches.length === 1) return { status: 'matched', product: matches[0] };
    if (matches.length > 1) return { status: 'ambiguous', product: null };
  }
  return { status: 'unmatched', product: null };
}

function matchExistingOfferForRow(
  row: MarketplaceSpreadsheetRowInput,
  offerKey: string,
  matchedProduct: CatalogProductRow | null,
  matchedVendor: VendorLookupRow | null,
  offers: readonly MarketplaceSupplierOfferRow[]
): MarketplaceSupplierOfferRow | null {
  const byKey = offers.find((o) => o.offer_key === offerKey);
  if (byKey) return byKey;

  const code = (row.offerCode ?? row.sku ?? '').trim().toLowerCase();
  if (!code) return null;

  const candidates = offers.filter((o) => {
    const offerCodeMatch =
      (o.vendor_sku ?? '').trim().toLowerCase() === code ||
      o.offer_key.trim().toLowerCase() === code;
    if (!offerCodeMatch) return false;
    if (matchedVendor && o.vendor_id && o.vendor_id !== matchedVendor.vendor_id) return false;
    if (matchedProduct && o.service_id && o.service_id !== matchedProduct.service_id) return false;
    if (row.commitmentTerm && o.commitment_term && o.commitment_term.toLowerCase() !== row.commitmentTerm.toLowerCase()) {
      return false;
    }
    if (row.billingTerm && o.billing_term && o.billing_term.toLowerCase() !== row.billingTerm.toLowerCase()) {
      return false;
    }
    return true;
  });

  if (candidates.length === 1) return candidates[0];
  return null;
}

export async function previewMarketplaceSpreadsheetImport(
  conn: Knex | Knex.Transaction,
  tenant: string,
  config: MarketplaceSpreadsheetJobConfig
): Promise<MarketplaceSpreadsheetPreviewResult> {
  const { products, vendors, offers } = await loadTenantProductsAndVendors(conn, tenant);
  const vendorByLowerName = new Map(
    vendors.map((v) => [v.vendor_name.trim().toLowerCase(), v])
  );

  const previewRows: MarketplaceSpreadsheetPreviewRow[] = [];
  let wholesaleRows = 0;
  let matchedProducts = 0;
  let unmatchedProducts = 0;
  let ambiguousProducts = 0;
  let authorityConflicts = 0;
  let invalidRows = 0;

  for (const row of config.rows) {
    const overrideServiceId = config.rowProductOverrides?.[String(row.sourceRow)];
    const { status: matchStatus, product } = matchProductForRow(row, products, overrideServiceId);
    if (matchStatus === 'matched') matchedProducts += 1;
    else if (matchStatus === 'ambiguous') ambiguousProducts += 1;
    else unmatchedProducts += 1;

    const matchedVendor = row.vendorName
      ? vendorByLowerName.get(row.vendorName.trim().toLowerCase()) ?? null
      : null;

    const offerKey = deriveCsvOfferKey(row, product?.sku ?? null);
    const existingOffer = matchExistingOfferForRow(row, offerKey, product, matchedVendor, offers);
    const effectiveDate = row.effectiveDate ?? config.defaultEffectiveDate;
    const unitOfMeasure = row.unitOfMeasure?.trim() || product?.unit_of_measure?.trim() || 'unit';

    const hasWholesale = row.wholesaleCostRaw !== null || row.wholesaleCost !== null;
    if (hasWholesale) wholesaleRows += 1;

    let validationError: string | null = null;
    let refusedWholesaleCost: MarketplaceRefusedAmount | undefined;
    if (row.effectiveDateError) {
      validationError = `Invalid effective date (${row.effectiveDateError}).`;
    } else if (row.wholesaleCostError) {
      validationError = `Invalid wholesale cost "${row.wholesaleCostRaw ?? ''}" (${row.wholesaleCostError}).`;
      refusedWholesaleCost = { text: row.wholesaleCostRaw ?? '', reason: row.wholesaleCostError };
    } else if (row.wholesaleCurrencyError) {
      validationError = `Invalid or missing wholesale currency (${row.wholesaleCurrencyError}).`;
    } else if (matchStatus === 'ambiguous') {
      validationError = 'Multiple catalogue products match this row; specify an explicit product or SKU.';
    } else if (matchStatus === 'unmatched' && hasWholesale) {
      validationError = 'No existing catalogue product matched this wholesale row; map it to a product before applying.';
    }

    if (validationError) invalidRows += 1;

    const rowAuthorityChoice =
      config.rowAuthorityPolicies?.[String(row.sourceRow)] ??
      config.defaultCostAuthorityPolicy ??
      null;
    const existingOfferAuthorityPolicy = existingOffer?.cost_authority_policy ?? null;
    const effectiveAuthorityPolicy = rowAuthorityChoice ?? existingOfferAuthorityPolicy;

    let competingSources: MarketplaceCostSourceKind[] = [];
    let requiresAuthorityChoice = false;

    if (hasWholesale && !validationError && existingOffer && row.wholesaleCurrency) {
      const existingEntries = await listOfferCostEntries(conn, tenant, {
        supplierOfferId: existingOffer.supplier_offer_id,
        currencyCode: row.wholesaleCurrency,
        includeSuperseded: false,
      });
      const asOfIso = `${effectiveDate}T00:00:00.000Z`;
      const syntheticCsvCandidate = {
        cost_entry_id: '00000000-0000-0000-0000-000000000000',
        supplier_offer_id: existingOffer.supplier_offer_id,
        source_kind: 'csv_import' as const,
        finality: 'estimated' as const,
        entry_kind: 'unit_cost' as const,
        unit: unitOfMeasure,
        currency_code: row.wholesaleCurrency,
        unit_cost: row.wholesaleCost,
        quantity: null,
        total_amount: null,
        effective_start: asOfIso,
        effective_end: null,
        effective_date_basis: 'source_effective' as const,
        observed_at: asOfIso,
        statement_period_start: null,
        statement_period_end: null,
        obligation_key: null,
        source_evidence_ref: `csv_import:${config.sourceDigest}:${row.sourceRow}`,
        source_revision: null,
        content_fingerprint: 'preview',
        attributed_by: null,
        attribution_note: null,
        status: 'active' as const,
        created_at: asOfIso,
      };
      const resolution = resolveCostCandidatesPure(
        [...existingEntries, syntheticCsvCandidate],
        {
          asOf: asOfIso,
          currencyCode: row.wholesaleCurrency,
          costAuthorityPolicy: effectiveAuthorityPolicy,
        }
      );
      const otherSources = Array.from(
        new Set(
          existingEntries
            .filter((entry) => {
              if (entry.source_kind === 'csv_import') return false;
              const startMs = new Date(entry.effective_start).getTime();
              const asOfMs = new Date(asOfIso).getTime();
              if (asOfMs < startMs) return false;
              if (entry.effective_end !== null && asOfMs >= new Date(entry.effective_end).getTime()) {
                return false;
              }
              return true;
            })
            .map((entry) => entry.source_kind)
        )
      ).sort() as MarketplaceCostSourceKind[];

      if (otherSources.length > 0) {
        competingSources = Array.from(new Set([...otherSources, 'csv_import'])).sort() as MarketplaceCostSourceKind[];
        if (resolution.status === 'authority_conflict' || effectiveAuthorityPolicy === null) {
          requiresAuthorityChoice = true;
          authorityConflicts += 1;
        }
      }
    }

    previewRows.push({
      sourceRow: row.sourceRow,
      matchStatus,
      productName: product?.service_name ?? row.name ?? null,
      productSku: product?.sku ?? row.sku ?? null,
      matchedServiceId: product?.service_id ?? null,
      vendorName: matchedVendor?.vendor_name ?? row.vendorName ?? null,
      offerCode: row.offerCode ?? existingOffer?.vendor_sku ?? row.sku ?? null,
      offerName: row.offerName ?? existingOffer?.offer_name ?? product?.service_name ?? row.name ?? null,
      offerKey: existingOffer?.offer_key ?? offerKey,
      existingOfferId: existingOffer?.supplier_offer_id ?? null,
      billingTerm: row.billingTerm ?? existingOffer?.billing_term ?? null,
      commitmentTerm: row.commitmentTerm ?? existingOffer?.commitment_term ?? null,
      unitOfMeasure,
      effectiveDate,
      wholesaleCost: row.wholesaleCost,
      wholesaleCurrency: row.wholesaleCurrency,
      suggestedRetail: row.suggestedRetail,
      suggestedRetailCurrency: row.suggestedRetailCurrency,
      sellPrices: row.sellPrices.map((cell) => ({
        header: cell.header,
        currency: cell.currency,
        amountText: cell.amountText,
        minorUnits: cell.error ? null : parseSellMinorUnits(cell.amountText, cell.currency),
        error: cell.error,
      })),
      existingOfferAuthorityPolicy,
      selectedAuthorityPolicy: effectiveAuthorityPolicy,
      competingSources,
      requiresAuthorityChoice,
      validationError,
      ...(refusedWholesaleCost ? { refusedWholesaleCost } : {}),
      ...(row.suggestedRetailError
        ? { refusedSuggestedRetail: { text: row.suggestedRetailRaw ?? '', reason: row.suggestedRetailError } }
        : {}),
    });
  }

  const previewToken = `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        sourceDigest: config.sourceDigest,
        defaultEffectiveDate: config.defaultEffectiveDate,
        defaultCostAuthorityPolicy: config.defaultCostAuthorityPolicy ?? null,
        rowAuthorityPolicies: config.rowAuthorityPolicies ?? {},
        rowProductOverrides: config.rowProductOverrides ?? {},
        rows: previewRows.map((r) => ({
          sourceRow: r.sourceRow,
          matchedServiceId: r.matchedServiceId,
          offerKey: r.offerKey,
          wholesaleCost: r.wholesaleCost,
          wholesaleCurrency: r.wholesaleCurrency,
          selectedAuthorityPolicy: r.selectedAuthorityPolicy,
          sellPrices: r.sellPrices,
        })),
      })
    )
    .digest('hex')}`;

  return {
    monetaryDestinations: config.monetaryDestinations,
    rows: previewRows,
    summary: {
      totalRows: config.rows.length,
      wholesaleRows,
      matchedProducts,
      unmatchedProducts,
      ambiguousProducts,
      authorityConflicts,
      invalidRows,
    },
    hasUnresolvedAuthorityConflicts: authorityConflicts > 0,
    previewToken,
  };
}

async function resolveOrCreateVendorInTx(
  trx: Knex.Transaction,
  tenant: string,
  vendorName: string | null
): Promise<string | null> {
  const trimmed = vendorName?.trim();
  if (!trimmed) return null;
  const db = tenantDb(trx, tenant);
  const existing = await db
    .table('vendors')
    .whereRaw('lower(trim(vendor_name)) = ?', [trimmed.toLowerCase()])
    .first<{ vendor_id: string }>('vendor_id');
  if (existing) return existing.vendor_id;

  const vendorId = randomUUID();
  await db.table('vendors').insert({
    tenant,
    vendor_id: vendorId,
    vendor_name: trimmed,
    is_active: true,
    created_at: trx.fn.now(),
    updated_at: trx.fn.now(),
  });
  return vendorId;
}

/**
 * Applies marketplace spreadsheet wholesale costs into S4 (`upsertSupplierOffer`
 * + `recordSupplierOfferCost` with `sourceKind: 'csv_import'`) and optionally
 * publishes explicit MSP sell prices through `writeServiceCatalogPricing`.
 *
 * Suggested retail (MSRP) values are stored strictly as reference metadata and
 * are NEVER written as MSP sell prices.
 *
 * Applying the same import twice is strictly idempotent: zero duplicate
 * `marketplace_supplier_offers`, `marketplace_offer_costs`, or `service_prices`
 * rows are created.
 */
export async function applyMarketplaceSpreadsheetImport(
  conn: Knex | Knex.Transaction,
  tenant: string,
  actorUserId: string,
  config: MarketplaceSpreadsheetJobConfig,
  options: ApplyMarketplaceSpreadsheetOptions = {}
): Promise<ApplyMarketplaceSpreadsheetResult> {
  const runInTx = async (trx: Knex.Transaction): Promise<ApplyMarketplaceSpreadsheetResult> => {
    await lockTenantBilling(trx, tenant);

    const preview = await previewMarketplaceSpreadsheetImport(trx, tenant, config);
    if (preview.hasUnresolvedAuthorityConflicts) {
      const conflictRows = preview.rows
        .filter((r) => r.requiresAuthorityChoice)
        .map((r) => r.sourceRow)
        .join(', ');
      throw new MarketplaceMappingError(
        'authority_policy_required',
        `Competing cost sources exist on row(s) ${conflictRows}. Select an explicit source-of-authority policy before applying; all competing observations will be preserved for reconciliation.`
      );
    }

    let appliedWholesaleCount = 0;
    let reusedWholesaleCount = 0;
    let publishedSellPriceCount = 0;
    let skippedCount = 0;
    const outcomes: ApplyMarketplaceSpreadsheetRowOutcome[] = [];

    for (const row of preview.rows) {
      if (row.validationError || !row.matchedServiceId) {
        skippedCount += 1;
        outcomes.push({
          sourceRow: row.sourceRow,
          serviceId: row.matchedServiceId,
          supplierOfferId: null,
          costEntryId: null,
          costCreated: false,
          authorityPolicyApplied: null,
          publishedSellCurrencies: [],
          skippedReason: row.validationError ?? 'Product not matched.',
        });
        continue;
      }

      let supplierOfferId: string | null = row.existingOfferId;
      let costEntryId: string | null = null;
      let costCreated = false;
      let authorityPolicyApplied: MarketplaceCostSourceKind | null = null;

      if (row.wholesaleCost !== null && row.wholesaleCurrency !== null) {
        const validCurrency = assertIsoCurrencyCode(row.wholesaleCurrency, 'wholesaleCurrency');
        const normalizedCost = normalizeNumeric20_6(row.wholesaleCost, 'wholesaleCost');
        const vendorId = await resolveOrCreateVendorInTx(trx, tenant, row.vendorName);

        const suggestedRetailRef =
          row.suggestedRetail !== null
            ? {
                amount: row.suggestedRetail,
                currencyCode: row.suggestedRetailCurrency ?? validCurrency,
                referenceOnly: true,
              }
            : null;

        if (supplierOfferId) {
          // Existing offer (e.g. from provider_api): ensure mapped to the product without overwriting API identity
          await mapSupplierOfferToProduct(trx, tenant, {
            supplierOfferId,
            serviceId: row.matchedServiceId,
            resolvedBy: actorUserId,
          });
          if (row.selectedAuthorityPolicy) {
            const validPolicy = assertCostSourceKind(row.selectedAuthorityPolicy);
            await setSupplierOfferCostAuthorityPolicy(trx, tenant, {
              supplierOfferId,
              costAuthorityPolicy: validPolicy,
            });
            authorityPolicyApplied = validPolicy;
          }
        } else {
          const upserted = await upsertSupplierOffer(trx, tenant, {
            offerKey: row.offerKey,
            serviceId: row.matchedServiceId,
            vendorId,
            vendorSku: row.offerCode,
            offerName: row.offerName ?? row.productName ?? row.offerKey,
            billingTerm: row.billingTerm,
            commitmentTerm: row.commitmentTerm,
            unitOfMeasure: row.unitOfMeasure,
            currencyCode: validCurrency,
            costAuthorityPolicy: row.selectedAuthorityPolicy,
            resolvedBy: actorUserId,
            metadata: {
              importSource: 'csv_import',
              ...(suggestedRetailRef ? { suggestedRetailReference: suggestedRetailRef } : {}),
            },
          });
          supplierOfferId = upserted.supplier_offer_id;
          authorityPolicyApplied = upserted.cost_authority_policy;
        }

        const effectiveStartIso = `${row.effectiveDate}T00:00:00.000Z`;
        const contentFingerprint = [
          'csv_import',
          supplierOfferId,
          validCurrency,
          row.unitOfMeasure,
          normalizedCost,
          effectiveStartIso,
        ].join(':');
        const recorded = await recordSupplierOfferCost(trx, tenant, {
          supplierOfferId,
          sourceKind: 'csv_import',
          finality: 'estimated',
          entryKind: 'unit_cost',
          unit: row.unitOfMeasure,
          currencyCode: validCurrency,
          unitCost: normalizedCost,
          effectiveStart: effectiveStartIso,
          effectiveDateBasis: 'source_effective',
          observedAt: effectiveStartIso,
          sourceEvidenceRef: `csv_import:${config.sourceDigest}:row-${row.sourceRow}`,
          contentFingerprint,
          metadata: {
            sourceDigest: config.sourceDigest,
            sourceRow: row.sourceRow,
            fileName: config.fileName ?? null,
            ...(suggestedRetailRef ? { suggestedRetailReference: suggestedRetailRef } : {}),
          },
        });
        costEntryId = recorded.entry.cost_entry_id;
        costCreated = recorded.created;
        if (recorded.created) appliedWholesaleCount += 1;
        else reusedWholesaleCount += 1;
      }

      const publishedSellCurrencies: string[] = [];
      if (options.publishCatalogSellPrices) {
        const validSellCells = row.sellPrices.filter(
          (cell) => !cell.error && cell.currency && cell.minorUnits !== null
        );
        if (validSellCells.length > 0) {
          const sellByCurrency = new Map<string, number>();
          for (const cell of validSellCells) {
            sellByCurrency.set(cell.currency!, cell.minorUnits!);
          }
          const today = options.today ?? todayCalendarDate();
          const effectiveDate = row.effectiveDate;
          const db = tenantDb(trx, tenant);
          const existingAtDate = await db
            .table('service_prices')
            .where({ service_id: row.matchedServiceId, effective_date: effectiveDate })
            .whereNull('price_book_id')
            .select<Array<{ currency_code: string; rate: number }>>('currency_code', 'rate');
          const existingMap = new Map(
            existingAtDate.map((entry) => [entry.currency_code, Number(entry.rate)])
          );
          const toWrite: Array<{ currency_code: string; rate: number }> = [];
          for (const [currencyCode, rate] of sellByCurrency.entries()) {
            if (existingMap.get(currencyCode) !== rate) {
              toWrite.push({ currency_code: currencyCode, rate });
            }
            publishedSellCurrencies.push(currencyCode);
          }
          if (toWrite.length > 0) {
            await writeServiceCatalogPricing(trx, tenant, row.matchedServiceId, {
              appendAt: {
                effectiveDate,
                prices: toWrite,
                priceBookId: null,
              },
              actorUserId,
              today,
            });
            publishedSellPriceCount += toWrite.length;
          }
        }
      }

      outcomes.push({
        sourceRow: row.sourceRow,
        serviceId: row.matchedServiceId,
        supplierOfferId,
        costEntryId,
        costCreated,
        authorityPolicyApplied,
        publishedSellCurrencies,
        skippedReason: null,
      });
    }

    return {
      appliedWholesaleCount,
      reusedWholesaleCount,
      publishedSellPriceCount,
      skippedCount,
      rows: outcomes,
    };
  };

  if (typeof (conn as Knex.Transaction).isCompleted === 'function') {
    return runInTx(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, runInTx);
}
