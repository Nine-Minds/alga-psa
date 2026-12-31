import type { AssetImportSource } from '@alga-psa/types';

/**
 * Human-readable product names for known AMP migration `source_system` slugs.
 * Keys are normalized lowercase; unknown slugs fall back to their raw value.
 */
const KNOWN_IMPORT_SOURCE_LABELS: Readonly<Record<string, string>> = {
  'snipe-it': 'Snipe-IT',
  snipeit: 'Snipe-IT',
  'connectwise-psa': 'ConnectWise PSA',
  'nable-msp-manager': 'N-able MSP Manager',
  halopsa: 'HaloPSA',
  'generic-csv': 'CSV',
  csv: 'CSV',
  'generic-xlsx': 'XLSX',
  'alga-psa': 'Alga PSA',
};

/**
 * Resolve the raw source-system identifier for a `migration_identity_mappings` row.
 * Prefers `migration_jobs.source_system` when non-empty; otherwise falls back to
 * the `namespace` prefix before `:` (or the full `namespace` when there is no `:`).
 */
export function resolveImportSourceSystem(
  sourceSystem: string | null | undefined,
  namespace?: string | null
): string {
  const jobSource = (sourceSystem ?? '').trim();
  if (jobSource) {
    return jobSource;
  }

  const rawNamespace = (namespace ?? '').trim();
  if (!rawNamespace) {
    return '';
  }

  const colonIndex = rawNamespace.indexOf(':');
  if (colonIndex > 0) {
    const prefix = rawNamespace.slice(0, colonIndex).trim();
    if (prefix) {
      return prefix;
    }
  }

  return rawNamespace;
}

/**
 * Format a migration source system slug into a human-readable product label,
 * falling back to the raw value for unknown systems.
 */
export function formatImportSourceSystem(
  sourceSystem: string | null | undefined,
  namespace?: string | null
): string {
  const resolved = resolveImportSourceSystem(sourceSystem, namespace);
  if (!resolved) {
    return '';
  }

  return KNOWN_IMPORT_SOURCE_LABELS[resolved.toLowerCase()] ?? resolved;
}

/**
 * Format a single import provenance record as plain text (e.g. `Snipe-IT · SNIPE-42`).
 */
export function formatAssetImportSourceText(
  source: Pick<AssetImportSource, 'source_system' | 'source_system_label' | 'source_id' | 'namespace'>
): string {
  const label = source.source_system_label?.trim()
    || formatImportSourceSystem(source.source_system, source.namespace);
  return label ? `${label} · ${source.source_id}` : source.source_id;
}

/**
 * Format all import provenance records on an asset as a single plain-text string
 * suitable for print columns or accessible descriptions.
 */
export function formatAssetImportSourcesText(
  sources: readonly AssetImportSource[] | undefined
): string {
  if (!sources || sources.length === 0) {
    return '';
  }
  return sources.map((source) => formatAssetImportSourceText(source)).join(', ');
}
