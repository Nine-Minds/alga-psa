import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The schedule dialog, the schedules list and the hub are 'use client'. What they
 * import has to stay client-safe.
 *
 * `index.ts` re-exports the store, the recipient rules and the access rule, all
 * of which import `@alga-psa/db` / `@alga-psa/auth` — and none of them is
 * 'use server', so nothing stops the graph at an RPC boundary. A client
 * component that value-imports the barrel therefore drags knex and pg into the
 * browser bundle and the reports page stops building with
 * "Module not found: Can't resolve 'fs'" — the same failure that once broke the
 * settings page.
 *
 * So: the client surfaces read `catalog` (the rows) and `types` (the shapes)
 * directly, and those two modules' own graphs stay free of the server packages.
 * Asserted on the sources, because a bundler is the only other thing that would
 * notice and this lane has none.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../../..');

/** Modules that pull a database driver, a session or a secret store with them. */
const SERVER_ONLY = [
  '@alga-psa/db',
  '@alga-psa/auth',
  '@alga-psa/authorization',
  '@alga-psa/tenancy',
  '@alga-psa/email',
  'knex',
  'pg',
  'next-auth',
];

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** True when every binding in the clause is `type`-only, so the import is erased. */
function isTypeOnlyClause(clause: string): boolean {
  if (/^\s*type\s/.test(clause)) return true;
  const braced = /^\s*\{([^}]*)\}\s*$/.exec(clause);
  if (!braced) return false;
  return braced[1]
    .split(',')
    .map((binding) => binding.trim())
    .every((binding) => binding === '' || binding.startsWith('type '));
}

/** Bare specifiers reachable from `entries` through value imports only. */
function reachableBareImports(entries: readonly string[]): Set<string> {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+([\s\S]*?)from\s+'([^']+)'/g)) {
      if (isTypeOnlyClause(match[1])) continue;
      const resolved = resolveRelative(file, match[2]);
      if (resolved) walk(resolved);
      else bare.add(match[2]);
    }
  };
  for (const entry of entries) walk(path.join(REPO_ROOT, entry));
  return bare;
}

const CLIENT_SURFACES = [
  'packages/msp-composition/src/reports/ReportsHub.tsx',
  'packages/msp-composition/src/reports/ScheduleReportDialog.tsx',
  'packages/msp-composition/src/reports/ScheduledReportsList.tsx',
];

describe('schedulable modules the client surfaces import', () => {
  it('keeps the catalog and the shapes free of server-only packages', () => {
    const bare = reachableBareImports([
      'packages/reporting/src/lib/schedulable/catalog.ts',
      'packages/reporting/src/lib/schedulable/types.ts',
      'packages/reporting/src/lib/schedulable/reportLinkContext.ts',
      'packages/reporting/src/actions/relativeRange.ts',
    ]);
    const offenders = [...bare].filter((specifier) =>
      SERVER_ONLY.some((banned) => specifier === banned || specifier.startsWith(`${banned}/`)),
    );
    expect(
      offenders,
      offenders.length === 0
        ? ''
        : `${offenders.join(', ')} is reachable from the schedulable catalog/types, which 'use client' ` +
          'components value-import. The reports page bundle would then need fs/net/tls.',
    ).toEqual([]);
  });

  it('proves the barrel is the thing being avoided', () => {
    // If the barrel ever became client-safe this test fails and the rule above
    // can be relaxed — until then it documents why the subpaths exist.
    const bare = reachableBareImports(['packages/reporting/src/lib/schedulable/index.ts']);
    expect([...bare]).toContain('@alga-psa/db');
  });

  it.each(CLIENT_SURFACES)('%s imports schedulable only through a client-safe subpath', (surface) => {
    const text = readFileSync(path.join(REPO_ROOT, surface), 'utf8');
    expect(text).toContain("'use client'");
    const specifiers = [...text.matchAll(/from '(@alga-psa\/reporting\/lib\/schedulable[^']*)'/g)].map(
      (match) => match[1],
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(
        specifier,
        `${surface} imports ${specifier}; use a client-safe schedulable subpath`,
      ).toMatch(/\/schedulable\/(catalog|types|messages|reportLinkContext)$/);
    }
  });
});
