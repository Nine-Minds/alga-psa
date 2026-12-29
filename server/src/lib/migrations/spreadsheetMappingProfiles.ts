import { createHash } from 'node:crypto';
import { spreadsheetMappingTargets, validateSpreadsheetMapping } from '@alga-psa/migration-connectors/spreadsheetMapping';
import type { MigrationMappingProfile } from './migrationActions';
import type { SpreadsheetEntityType } from './spreadsheetInspection';

export const AUTOMATIC_SPREADSHEET_PROFILE_NAME = 'Automatic spreadsheet mapping';

const normalizeHeader = (header: string) => header.trim().toLowerCase();

export function spreadsheetHeaderSignature(headers: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(headers.map(normalizeHeader))).digest('hex');
}

function profileKeys(headers: readonly string[]): string[] {
  const normalized = headers.map(normalizeHeader);
  // Different physical columns can normalize to the same name. In that case
  // keep their positions so changing the spelling cannot swap their mappings.
  return new Set(normalized).size === headers.length
    ? normalized
    : normalized.map((header, index) => JSON.stringify([index, header]));
}

export function mappingForSpreadsheetProfile(headers: readonly string[], mapping: Record<string, string>): Record<string, string> {
  const keys = profileKeys(headers);
  return Object.fromEntries(headers.flatMap((header, index) =>
    Object.hasOwn(mapping, header) ? [[keys[index], mapping[header]]] : []));
}

export function findSavedSpreadsheetMapping(
  entityType: SpreadsheetEntityType,
  headers: readonly string[],
  inferred: Record<string, string>,
  profiles: readonly MigrationMappingProfile[],
): Record<string, string> | undefined {
  const visibleLinks = new Set([
    ...Object.values(inferred),
    ...validateSpreadsheetMapping(entityType, {}).missingRequired.allOf,
  ]);
  const allowed = new Set(spreadsheetMappingTargets(entityType)
    .filter(({ link, value }) => !link || visibleLinks.has(value))
    .map(({ value }) => value));
  const keys = profileKeys(headers);
  const normalized = headers.map(normalizeHeader);
  const counts = new Map<string, number>();
  for (const key of normalized) counts.set(key, (counts.get(key) ?? 0) + 1);

  for (const { name, mapping } of profiles) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) continue;
    const stored = new Map(Object.entries(mapping));
    const byNormalizedHeader = new Map(Array.from(stored, ([header, value]) => [normalizeHeader(header), value]));
    const entries = headers.flatMap((header, index) => {
      const key = normalized[index];
      const value = name === AUTOMATIC_SPREADSHEET_PROFILE_NAME
        ? stored.get(keys[index])
        : stored.get(header) ?? (counts.get(key) === 1 ? byNormalizedHeader.get(key) : undefined);
      return value !== undefined && allowed.has(value) ? [[header, value]] : [];
    });
    if (entries.length) return Object.fromEntries(entries);
  }
  return undefined;
}
