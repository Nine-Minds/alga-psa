import 'server-only';
import { readFile } from 'fs/promises';
import path from 'path';
import { headers } from 'next/headers';
import { getNamespacesForRoute, isDirectoryListRoute, LOCALE_CONFIG } from '@alga-psa/core/i18n/config';
import type { PreloadedNamespaceResources } from '@alga-psa/ui/lib/i18n/client';

/**
 * Read the JSON translation files for the current route's namespaces off disk
 * so they can be embedded in the initial HTML. This replaces N per-namespace
 * `/locales/{lng}/{ns}.json` HTTP fetches (i18next-http-backend) with zero
 * network round-trips — the client seeds i18next from these resources.
 *
 * Namespaces are resolved from the middleware-stamped `x-pathname` header, so
 * the shared MSP layout preloads exactly what the concrete page needs — unless
 * the caller names them, which a page outside the MSP shell does (the public
 * survey respond page mounts its own provider and wants its two namespaces,
 * not the shell's).
 */
export async function preloadLocaleResources(
  locale: string,
  namespaces: readonly string[],
): Promise<PreloadedNamespaceResources>;
export async function preloadLocaleResources(
  locale: string,
): Promise<{ resources: PreloadedNamespaceResources; fallbackResources?: PreloadedNamespaceResources }>;
export async function preloadLocaleResources(
  locale: string,
  namespaces?: readonly string[],
): Promise<PreloadedNamespaceResources | { resources: PreloadedNamespaceResources; fallbackResources?: PreloadedNamespaceResources }> {
  if (namespaces) {
    return readNamespaces(locale, Array.from(new Set(namespaces)));
  }

  let pathname = '/';
  try {
    const headerList = await headers();
    pathname = headerList.get('x-pathname') || headerList.get('x-invoke-path') || '/';
  } catch {
    // headers() unavailable (static context) — fall back to base namespaces.
  }

  // 'common' + the route's namespaces, plus cross-cutting namespaces that the
  // shared MSP shell (quick-create, drawers, pickers, shortcuts) pulls lazily
  // on essentially every page — preloading them here avoids a per-namespace
  // HTTP fetch after hydration.
  const SHELL_NAMESPACES = [
    'common',
    'msp/core',
    'msp/clients',
    'msp/assets',
    'msp/contacts',
    'msp/time-entry',
    'msp/keyboard-shortcuts',
    'msp/surveys',
    'features/projects',
    ...(!isDirectoryListRoute(pathname) ? ['features/documents'] : []),
  ];
  const resolvedNamespaces = Array.from(new Set([...SHELL_NAMESPACES, ...getNamespacesForRoute(pathname)]));
  const [resources, fallbackResources] = await Promise.all([
    readNamespaces(locale, resolvedNamespaces),
    locale === LOCALE_CONFIG.defaultLocale ? undefined : readNamespaces(LOCALE_CONFIG.defaultLocale, ['common']),
  ]);
  return { resources, fallbackResources };
}

// Production locale JSON files are immutable build artifacts; caching parsed
// bundles in memory avoids 10+ disk reads and JSON.parse calls on every SSR hit.
const prodNamespaceCache = new Map<string, Record<string, unknown> | null>();

async function readNamespace(localesDir: string, locale: string, namespace: string): Promise<Record<string, unknown> | null> {
  const useCache = process.env.NODE_ENV === 'production';
  const cacheKey = `${locale}:${namespace}`;
  if (useCache && prodNamespaceCache.has(cacheKey)) {
    return prodNamespaceCache.get(cacheKey) ?? null;
  }
  try {
    const file = path.join(localesDir, `${namespace}.json`);
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (useCache) prodNamespaceCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    // Missing/unreadable namespace file: let the client backend fetch it.
    if (useCache) prodNamespaceCache.set(cacheKey, null);
    return null;
  }
}

async function readNamespaces(locale: string, namespaces: string[]): Promise<PreloadedNamespaceResources> {
  const localesDir = path.join(process.cwd(), 'public', 'locales', locale);

  const entries = await Promise.all(
    namespaces.map(async (namespace) => {
      const parsed = await readNamespace(localesDir, locale, namespace);
      return parsed ? ([namespace, parsed] as const) : null;
    }),
  );

  const resources: PreloadedNamespaceResources = {};
  for (const entry of entries) {
    if (entry) resources[entry[0]] = entry[1];
  }
  return resources;
}
