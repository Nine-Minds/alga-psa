import type { AccountingMappingEntityOption } from '../accounting-mappings/types';

export interface UnmappedTaxRegion {
  regionCode: string;
  regionName: string;
}

export type TaxRegionMappingLike = {
  alga_entity_id: string;
  external_entity_id?: string | null;
  deleted_at?: string | Date | null;
};

/**
 * Format an Alga tax region for operator-facing warnings and sync errors.
 * Returns "{regionName} ({regionCode})" when the display name differs from
 * the code, otherwise returns the trimmed regionCode.
 */
export function formatTaxRegionDisplayLabel(
  regionCode: string,
  regionName?: string | null
): string {
  const code = regionCode.trim();
  const name = regionName?.trim() ?? '';
  if (name && name !== code) {
    return `${name} (${code})`;
  }
  return code;
}

/**
 * Detect active Alga tax regions that do not have a live (non-deleted) mapping
 * with a non-empty external target id.
 */
export function findUnmappedActiveTaxRegions(
  algaEntities: ReadonlyArray<Pick<AccountingMappingEntityOption, 'id' | 'name' | 'active' | 'baseName'>>,
  mappings: ReadonlyArray<TaxRegionMappingLike>
): UnmappedTaxRegion[] {
  const mappedRegionCodes = new Set<string>();
  for (const mapping of mappings) {
    if (mapping.deleted_at) continue;
    if (!mapping.external_entity_id?.trim()) continue;
    mappedRegionCodes.add(mapping.alga_entity_id);
  }

  return algaEntities
    .filter((entity) => entity.active === true && !mappedRegionCodes.has(entity.id))
    .map((entity) => ({
      regionCode: entity.id,
      regionName: entity.baseName ?? entity.name
    }))
    .sort(
      (left, right) =>
        left.regionName.localeCompare(right.regionName) ||
        left.regionCode.localeCompare(right.regionCode)
    );
}
