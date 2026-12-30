import { createHash } from 'node:crypto';
import { spreadsheetMappingTargets, validateSpreadsheetMapping } from '@alga-psa/migration-connectors/spreadsheetMapping';
import type { MigrationMappingProfile } from './migrationActions';
import type { SpreadsheetEntityType } from './spreadsheetInspection';

export const AUTOMATIC_SPREADSHEET_PROFILE_NAME = 'Automatic spreadsheet mapping';

const normalizeHeader = (header: string) => header.trim().toLowerCase();

export interface SpreadsheetProfileHeaders {
  headers: readonly string[];
  sourceHeaders: readonly string[];
}

export function spreadsheetHeaderSignature(sourceHeaders: readonly string[]): string {
  // Display-based signatures cannot distinguish genuine suffixes from generated
  // ones or account for skipped blank columns. Keep them outside this namespace.
  return createHash('sha256')
    .update(JSON.stringify(['source-headers-v1', sourceHeaders.map(normalizeHeader)]))
    .digest('hex');
}

function profileColumns({ headers, sourceHeaders }: SpreadsheetProfileHeaders) {
  let displayIndex = 0;
  return sourceHeaders.flatMap((label, position) =>
    label.trim() ? [{ header: headers[displayIndex++], key: String(position) }] : []);
}

export function mappingForSpreadsheetProfile(columns: SpreadsheetProfileHeaders, mapping: Record<string, string>): Record<string, string> {
  return Object.fromEntries(profileColumns(columns).flatMap(({ header, key }) =>
    Object.hasOwn(mapping, header) ? [[key, mapping[header]]] : []));
}

export function findSavedSpreadsheetMapping(
  entityType: SpreadsheetEntityType,
  columns: SpreadsheetProfileHeaders,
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
  const positioned = profileColumns(columns);
  const normalized = columns.headers.map(normalizeHeader);
  const counts = new Map<string, number>();
  for (const key of normalized) counts.set(key, (counts.get(key) ?? 0) + 1);

  for (const { name, mapping } of profiles) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) continue;
    const stored = new Map(Object.entries(mapping));
    const byNormalizedHeader = new Map(Array.from(stored, ([header, value]) => [normalizeHeader(header), value]));
    const entries = positioned.flatMap(({ header, key: position }, index) => {
      const key = normalized[index];
      const value = name === AUTOMATIC_SPREADSHEET_PROFILE_NAME
        ? stored.get(position)
        : stored.get(header) ?? (counts.get(key) === 1 ? byNormalizedHeader.get(key) : undefined);
      return value !== undefined && allowed.has(value) ? [[header, value]] : [];
    });
    if (entries.length) return Object.fromEntries(entries);
  }
  return undefined;
}
