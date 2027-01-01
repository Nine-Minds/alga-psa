/* eslint-disable custom-rules/no-feature-to-feature-imports -- QBO item import resolves QBO Items (integrations) against the billing catalog */
import type { QboItem } from '@alga-psa/integrations/lib/qbo/types';
import { toMinorUnits } from '@alga-psa/core';

/**
 * Pure matching/diffing for the QBO Products & Services import. No I/O:
 * the import service fetches QBO items, existing catalog rows, ledger
 * mappings, and the tax-code map, then asks this module what to do with
 * each item. The same resolutions later feed Item CDC one change at a time.
 */

/** Fields the import (and future Item CDC) is allowed to overwrite. */
export const QBO_AUTHORITATIVE_FIELDS = [
  'service_name',
  'default_rate',
  'sku',
  'description',
  'cost',
  'is_active'
] as const;

/** Fields owned by Alga — never touched by import or CDC once set. */
export const ALGA_AUTHORITATIVE_FIELDS = [
  'billing_method',
  'unit_of_measure',
  'custom_service_type_id',
  'category_id'
] as const;

export type QboAuthoritativeField = (typeof QBO_AUTHORITATIVE_FIELDS)[number];

export interface QboItemImportDefaults {
  /** Applied to every created row; existing rows keep theirs. */
  serviceTypeId: string;
  serviceBillingMethod: 'fixed' | 'hourly' | 'usage';
  productBillingMethod: 'fixed' | 'hourly' | 'usage';
  unitOfMeasure: string;
  /** Tenant home currency (from QBO Preferences), for cost_currency. */
  currencyCode: string;
}

/** The slice of a service_catalog row the resolver needs. */
export interface ExistingServiceRow {
  service_id: string;
  service_name: string;
  item_kind: 'service' | 'product' | null;
  sku: string | null;
  description: string | null;
  default_rate: number | string | null;
  cost?: number | string | null;
  is_active: boolean | null;
}

/** The slice of a ledger row the resolver needs. */
export interface ExistingItemMappingRow {
  id: string;
  alga_entity_id: string;
  external_entity_id: string;
}

export type ItemResolutionFlag =
  | 'inactive'
  | 'unmapped_tax'
  | 'sku_conflict'
  | 'name_collision'
  | 'category_skipped'
  | 'shared_item_mapping';

export interface ItemFieldChange {
  field: QboAuthoritativeField;
  from: unknown;
  to: unknown;
}

export interface ResolvedItemFields {
  service_name: string;
  item_kind: 'service' | 'product';
  sku: string | null;
  description: string | null;
  /** Minor units (cents). */
  default_rate: number;
  /** Minor units (cents), null when QBO has no PurchaseCost. */
  cost: number | null;
  is_active: boolean;
  tax_rate_id: string | null;
}

export interface ItemResolution {
  qboItem: QboItem;
  action: 'create' | 'update' | 'link' | 'skip';
  /** Set for update/link, and for create when re-creating a mapped-but-deleted row. */
  matchedServiceId?: string;
  /** Existing ledger row id, when one already points at this QBO item. */
  existingMappingId?: string;
  /** Desired QBO-authoritative values (absent for skips). */
  fields?: ResolvedItemFields;
  /** Per-field diff backing an 'update' (QBO-authoritative fields only). */
  fieldChanges?: ItemFieldChange[];
  flags: ItemResolutionFlag[];
  reason?: string;
}

/**
 * QBO's US pseudo tax codes. Intuit prepopulates every US company file with
 * exactly TAX and NON and lets nobody create more, so neither can ever appear
 * in the tax-code mapping ledger as a jurisdiction with a rate:
 *
 * - NON is an explicit "not taxable", not a gap.
 * - TAX means "whoever computes tax decides the rate" — under Automated Sales
 *   Tax that is Intuit's engine, from the transaction's addresses. There is no
 *   single Alga tax rate it could correspond to.
 *
 * Neither is a mapping gap, so neither raises 'unmapped_tax'. This is
 * deliberately unconditional rather than AST-gated: the two pseudo codes exist
 * on non-AST US company files too, and this resolver is a pure function with no
 * access to realm settings — gating it would mean threading the AST flag
 * through the import pipeline to reach the same answer.
 */
const PSEUDO_TAX_CODES = new Set(['TAX', 'NON']);

function toCents(amount: number | undefined | null, currency: string): number | null {
  if (amount === undefined || amount === null || Number.isNaN(Number(amount))) return null;
  return toMinorUnits(Number(amount), 'en-US', currency);
}

function normalizedName(name: string): string {
  return name.trim().toLowerCase();
}

function normalizedSku(sku: string | null | undefined): string | null {
  const trimmed = (sku ?? '').trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

function itemKindFor(item: QboItem): 'service' | 'product' {
  return item.Type === 'Service' ? 'service' : 'product';
}

function desiredFields(
  item: QboItem,
  taxRateByQboTaxCodeId: Map<string, string>,
  /** QBO item prices are quoted in the company file's home currency. */
  currencyCode: string
): { fields: ResolvedItemFields; flags: ItemResolutionFlag[] } {
  const flags: ItemResolutionFlag[] = [];

  const taxCodeId = item.SalesTaxCodeRef?.value?.trim();
  let taxRateId: string | null = null;
  if (taxCodeId && !PSEUDO_TAX_CODES.has(taxCodeId.toUpperCase())) {
    taxRateId = taxRateByQboTaxCodeId.get(taxCodeId) ?? null;
    if (!taxRateId) flags.push('unmapped_tax');
  }

  const isActive = item.Active ?? true;
  if (!isActive) flags.push('inactive');

  const sku = (item.Sku ?? '').trim();

  return {
    fields: {
      // QBO's Name is the leaf; FullyQualifiedName ("Parent:Child") goes to
      // mapping metadata only — no category tree is built.
      service_name: item.Name.trim(),
      item_kind: itemKindFor(item),
      sku: sku.length > 0 ? sku : null,
      description: item.Description?.trim() || null,
      default_rate: toCents(item.UnitPrice, currencyCode) ?? 0,
      cost: toCents(item.PurchaseCost, currencyCode),
      is_active: isActive,
      tax_rate_id: taxRateId
    },
    flags
  };
}

function diffAgainstExisting(
  fields: ResolvedItemFields,
  existing: ExistingServiceRow
): ItemFieldChange[] {
  const current: Record<QboAuthoritativeField, unknown> = {
    service_name: existing.service_name,
    default_rate: existing.default_rate === null ? 0 : Math.round(Number(existing.default_rate)),
    sku: existing.sku ?? null,
    description: existing.description ?? null,
    cost: existing.cost === null || existing.cost === undefined ? null : Math.round(Number(existing.cost)),
    is_active: existing.is_active ?? true
  };

  const changes: ItemFieldChange[] = [];
  for (const field of QBO_AUTHORITATIVE_FIELDS) {
    if (field === 'cost' && !('cost' in existing)) continue;
    const to = fields[field];
    const from = current[field];
    if (from !== to) {
      changes.push({ field, from, to });
    }
  }
  return changes;
}

export function resolveQboItems(
  qboItems: QboItem[],
  existingServices: ExistingServiceRow[],
  existingMappings: ExistingItemMappingRow[],
  taxRateByQboTaxCodeId: Map<string, string>,
  /** Company home currency: QBO item UnitPrice/PurchaseCost are quoted in it. */
  currencyCode: string
): ItemResolution[] {
  // Several services may share one QBO item, so group instead of letting the
  // last row win. Callers pass LIVE mappings only (tombstones are filtered at
  // the read), so a group of one is unambiguous.
  const mappingsByExternalId = new Map<string, ExistingItemMappingRow[]>();
  for (const m of existingMappings) {
    mappingsByExternalId.set(m.external_entity_id, [...(mappingsByExternalId.get(m.external_entity_id) ?? []), m]);
  }
  const mappedServiceToExternal = new Map(existingMappings.map((m) => [m.alga_entity_id, m.external_entity_id]));
  const serviceById = new Map(existingServices.map((s) => [s.service_id, s]));
  // LEVERAGE: pattern catalog-item-key — a Map keyed by name silently lets the last duplicate win; resolveCatalogItemKey (lib/catalog/catalogItemKey.ts) treats two matches as ambiguous. QBO can adopt it.
  const serviceByName = new Map(existingServices.map((s) => [normalizedName(s.service_name), s]));
  const productBySku = new Map(
    existingServices
      .filter((s) => s.item_kind === 'product' && normalizedSku(s.sku))
      .map((s) => [normalizedSku(s.sku) as string, s])
  );

  // SKUs/names claimed by earlier resolutions this run, so two QBO items
  // can't both create/update their way into the same unique SKU.
  const claimedSkus = new Set<string>();

  const resolutions: ItemResolution[] = [];

  for (const item of qboItems) {
    if (item.Type === 'Category') {
      resolutions.push({
        qboItem: item,
        action: 'skip',
        flags: ['category_skipped'],
        reason: 'QBO categories are not imported; item names are flattened to their leaf name.'
      });
      continue;
    }

    const { fields, flags } = desiredFields(item, taxRateByQboTaxCodeId, currencyCode);
    const skuKey = normalizedSku(fields.sku);

    // 1. Existing ledger mapping wins.
    const itemMappings = mappingsByExternalId.get(item.Id) ?? [];
    if (itemMappings.length > 1) {
      // An item shared by several services has no single catalog owner, so
      // QBO's (usually generic) name/price must not overwrite any of them. It
      // also must not fall through to SKU/name matching, which could attach it
      // to yet another service.
      resolutions.push({
        qboItem: item,
        action: 'skip',
        flags: [...flags, 'shared_item_mapping'],
        reason: `This QBO item is mapped to ${itemMappings.length} services, so it cannot be imported without overwriting one of them. Manage it in the mapping manager.`
      });
      if (skuKey) claimedSkus.add(skuKey);
      continue;
    }
    const mapping = itemMappings[0];
    if (mapping) {
      const existing = serviceById.get(mapping.alga_entity_id);
      if (!existing) {
        // Mapped catalog row no longer exists — recreate and re-point the ledger.
        resolutions.push({
          qboItem: item, action: 'create', existingMappingId: mapping.id, fields, flags,
          reason: 'Previously mapped catalog item no longer exists; it will be recreated.'
        });
      } else {
        const fieldChanges = diffAgainstExisting(fields, existing);
        resolutions.push({
          qboItem: item,
          action: fieldChanges.length > 0 ? 'update' : 'link',
          matchedServiceId: existing.service_id,
          existingMappingId: mapping.id,
          fields,
          fieldChanges,
          flags
        });
      }
      if (skuKey) claimedSkus.add(skuKey);
      continue;
    }

    // 2. SKU match (products, exact).
    let matched: ExistingServiceRow | undefined;
    if (fields.item_kind === 'product' && skuKey) {
      const bySku = productBySku.get(skuKey);
      if (bySku) {
        const mappedTo = mappedServiceToExternal.get(bySku.service_id);
        if (mappedTo && mappedTo !== item.Id) {
          resolutions.push({
            qboItem: item, action: 'skip', flags: [...flags, 'sku_conflict'],
            reason: `SKU "${fields.sku}" belongs to "${bySku.service_name}", which is already mapped to a different QBO item. Resolve in the mapping manager.`
          });
          continue;
        }
        matched = bySku;
      }
      if (!matched && claimedSkus.has(skuKey)) {
        resolutions.push({
          qboItem: item, action: 'skip', flags: [...flags, 'sku_conflict'],
          reason: `SKU "${fields.sku}" is claimed by another QBO item in this import.`
        });
        continue;
      }
    }

    // 3. Exact name match.
    if (!matched) {
      const byName = serviceByName.get(normalizedName(fields.service_name));
      if (byName) {
        const mappedTo = mappedServiceToExternal.get(byName.service_id);
        if (mappedTo && mappedTo !== item.Id) {
          resolutions.push({
            qboItem: item, action: 'skip', flags: [...flags, 'name_collision'],
            reason: `"${byName.service_name}" is already mapped to a different QBO item. Resolve in the mapping manager.`
          });
          continue;
        }
        matched = byName;
      }
    }

    if (matched) {
      const fieldChanges = diffAgainstExisting(fields, matched);
      resolutions.push({
        qboItem: item,
        action: fieldChanges.length > 0 ? 'update' : 'link',
        matchedServiceId: matched.service_id,
        fields,
        fieldChanges,
        flags
      });
    } else {
      resolutions.push({ qboItem: item, action: 'create', fields, flags });
    }
    if (skuKey) claimedSkus.add(skuKey);
  }

  return resolutions;
}
