/**
 * `migration_prepare` has to stay loadable by the Temporal worker.
 *
 * The worker runs this handler natively, on plain Node ESM, and must never
 * import the Next server tree — `server/src`, the server-local `@/` alias or
 * `@enterprise` (which the worker tsconfig maps to ../server/src). That is why
 * the handler and its conversion helpers live here rather than in
 * `server/src/lib`, and it is a boundary a single convenient import can undo:
 * the handler compiled cleanly, every test passed, and the worker's dist
 * quietly carried OSS server source.
 *
 * So assert the shape rather than trust it: nothing in the prepare graph names
 * the server tree, and everything it reaches for outside the package is a
 * workspace package or a Node builtin.
 *
 * The mirror of this claim — that the worker's own source is free of server
 * imports — is server/src/test/unit/packaging/eePackagesRelocationAudit.contract.test.ts.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(__dirname, '../../..');

function migrationFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? migrationFiles(path) : entry.name.endsWith('.ts') && !entry.name.includes('.test.') ? [relative(packageRoot, path)] : [];
  });
}
const graph = [
  'src/lib/handlers/migrationPrepareHandler.ts',
  'src/lib/handlers/migrationApplyHandler.ts',
  ...migrationFiles(resolve(packageRoot, 'src/lib/migrations')),
];

const SPECIFIER = /\b(?:from\s+|import\s*\()\s*['"]([^'"]+)['"]/g;

function specifiers(relativePath: string): string[] {
  const source = readFileSync(resolve(packageRoot, relativePath), 'utf8');
  return [...source.matchAll(SPECIFIER)].map((match) => match[1]);
}

describe('migration_prepare portability', () => {
  it('names the whole prepare graph, handler included', () => {
    expect(graph).toContain('src/lib/handlers/migrationPrepareHandler.ts');
    expect(graph).toContain('src/lib/migrations/conversionWorker.ts');
    expect(graph.length).toBeGreaterThan(5);
  });

  it('includes native staging and the asset creation library without server actions', () => {
    expect(graph).toContain('src/lib/migrations/MigrationStager.ts');
    const core = readFileSync(resolve(packageRoot, '../assets/src/lib/assetCreateCore.ts'), 'utf8');
    expect(core).not.toMatch(/['"]use server['"]/);
    expect(core).not.toMatch(/from ['"](?:next\/|.*\/actions)/);
    expect(core).toContain('export async function createAssetInTransaction');
  });

  it('never imports the Next server tree', () => {
    for (const file of graph) {
      for (const specifier of specifiers(file)) {
        expect(specifier, `${file} imports ${specifier}`).not.toMatch(/^(?:@\/|@ee\/|@enterprise|server\/)/);
        expect(specifier, `${file} imports ${specifier}`).not.toContain('server/src');
      }
    }
  });

  it('reaches outside the package only for workspace packages and Node builtins', () => {
    for (const file of graph) {
      for (const specifier of specifiers(file)) {
        if (specifier.startsWith('.')) continue;
        expect(specifier, `${file} imports ${specifier}`).toMatch(/^(?:node:|knex$|pg$|pg-boss$|uuid$|@alga-psa\/)/);
      }
    }
  });
});
