import type { AssetTypeRegistryEntry } from '@alga-psa/types';

/**
 * F314: single source for resolving an asset_type slug to a display label on
 * read surfaces (list column, filter options/pills, dashboard breakdown,
 * print/export columns). Built-in slugs are usually short-circuited to their
 * i18n labels by callers; anything else resolves through the tenant registry
 * and falls back to the sentence-case slug.
 */

/** Display an unregistered slug in sentence case, e.g. 'door_access' → 'Door access'. */
export function fallbackAssetTypeLabel(slug: string): string {
  const label = slug.split('_').filter(Boolean).join(' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Registry display name for the slug, else the sentence-case fallback. */
export function resolveAssetTypeLabel(
  registry: readonly AssetTypeRegistryEntry[] | null | undefined,
  slug: string
): string {
  const entry = registry?.find((candidate) => candidate.slug === slug);
  if (entry && entry.name.trim().length > 0) {
    return entry.name;
  }
  return fallbackAssetTypeLabel(slug);
}
