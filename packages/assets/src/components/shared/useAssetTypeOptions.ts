'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AssetTypeRegistryEntry } from '@alga-psa/types';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isBuiltinAssetTypeSlug } from '../../lib/assetTypeAttributes';
import { fallbackAssetTypeLabel, resolveAssetTypeLabel } from '../../lib/assetTypeDisplay';
import { getAssetTypes } from '../../actions/assetTypeRegistryActions';
import {
  getErrorMessage,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const BUILTIN_TYPE_SLUGS = [
  'workstation',
  'network_device',
  'server',
  'mobile_device',
  'printer',
  'unknown',
] as const;

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

export function builtinAssetTypeLabel(t: TranslateFn, slug: string): string {
  return t(`quickAddAsset.assetTypes.${slug}`, { defaultValue: fallbackAssetTypeLabel(slug) });
}

/** Built-in types read from the translations, custom types by their registry name. */
export function assetTypeLabel(
  t: TranslateFn,
  slug: string,
  entries: readonly AssetTypeRegistryEntry[] | null | undefined
): string {
  return isBuiltinAssetTypeSlug(slug) ? builtinAssetTypeLabel(t, slug) : resolveAssetTypeLabel(entries, slug);
}

/** F308: fetches the tenant asset-type registry once per mount (when enabled). */
export function useAssetTypeRegistry(enabled = true): AssetTypeRegistryEntry[] | null {
  const [entries, setEntries] = useState<AssetTypeRegistryEntry[] | null>(null);

  useEffect(() => {
    if (!enabled || entries) return;
    let mounted = true;
    getAssetTypes()
      .then((types) => {
        if (!mounted) return;
        if (isActionPermissionError(types)) {
          console.warn('Unable to load asset types:', getErrorMessage(types));
          setEntries([]);
          return;
        }
        setEntries(types);
      })
      .catch((error) => {
        console.error('Error loading asset types:', error);
        if (mounted) setEntries([]);
      });
    return () => {
      mounted = false;
    };
  }, [enabled, entries]);

  return entries;
}

/** Labels the given types; the registry is only read when one of them is custom. */
export function useAssetTypeLabel(
  slugs: ReadonlyArray<string | null | undefined>
): (slug: string | null | undefined) => string {
  const { t } = useTranslation('msp/assets');
  const entries = useAssetTypeRegistry(slugs.some((slug) => !!slug && !isBuiltinAssetTypeSlug(slug)));
  return useCallback((slug) => (slug ? assetTypeLabel(t, slug, entries) : ''), [entries, t]);
}

/**
 * F308: type-select options — built-ins first (existing i18n labels), then
 * custom types (registry display name, in registry order). Falls back to the
 * hardcoded built-ins while the registry is loading or unavailable so the
 * form stays usable.
 */
export function buildAssetTypeOptions(
  entries: AssetTypeRegistryEntry[] | null,
  t: TranslateFn,
  opts: { includeUnknown?: boolean } = {}
): SelectOption[] {
  const includeUnknown = opts.includeUnknown ?? false;
  const builtinOptions = BUILTIN_TYPE_SLUGS
    .filter((slug) => includeUnknown || slug !== 'unknown')
    .map((slug) => ({ value: slug as string, label: builtinAssetTypeLabel(t, slug) }));

  const customOptions = (entries ?? [])
    .filter((entry) => !entry.is_builtin)
    .map((entry) => ({ value: entry.slug, label: entry.name }));

  return [...builtinOptions, ...customOptions];
}

/** Registry entry for a selected slug, but only when it is a custom type. */
export function findCustomAssetType(
  entries: AssetTypeRegistryEntry[] | null,
  slug: string | undefined | null
): AssetTypeRegistryEntry | null {
  if (!entries || !slug) return null;
  const entry = entries.find((candidate) => candidate.slug === slug);
  return entry && !entry.is_builtin ? entry : null;
}
