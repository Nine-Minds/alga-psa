/**
 * F005 — the package has to load in the Temporal worker and in the CLI, which
 * means its import graph may not reach the server tree, the database or the job
 * runner (FR7). Checked as a property of the source rather than trusted to
 * review, because a single convenient import would make the worker's build fail
 * at deploy time instead of here.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = join(__dirname, '..', 'src');

/** Imports a module that runs in the worker and the CLI may not have. */
const FORBIDDEN = [
  '@alga-psa/jobs',
  '@alga-psa/db',
  '@alga-psa/storage',
  '@alga-psa/ui',
  'knex',
  'pg-boss',
  'next/',
  '@/',
];

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
  return files;
}

describe('migration-sources package boundary', () => {
  it('imports neither the server tree, the database nor the job runner', async () => {
    const files = await sourceFiles(SOURCE_ROOT);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const contents = await readFile(file, 'utf8');
      const specifiers = [...contents.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
      for (const specifier of specifiers) {
        const offender = FORBIDDEN.find((forbidden) => specifier === forbidden || specifier.startsWith(forbidden));
        expect(offender, `${file} imports ${specifier}`).toBeUndefined();
      }
    }
  });

  it('depends on the connector package only, so feed names cannot drift', async () => {
    const manifest = JSON.parse(await readFile(join(__dirname, '..', 'package.json'), 'utf8'));
    expect(Object.keys(manifest.dependencies).filter((name) => name.startsWith('@alga-psa/')).sort())
      .toEqual(['@alga-psa/core', '@alga-psa/migration-connectors']);
  });
});
