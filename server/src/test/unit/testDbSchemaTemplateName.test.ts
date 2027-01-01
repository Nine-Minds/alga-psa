import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDbConnection, schemaTemplateName } from '../../../test-utils/dbConfig';

// Template databases are keyed by the content of the migration and seed
// sources, so an edited or added file must yield a new template name.
describe('schemaTemplateName', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-'));
  const migrations = path.join(tmp, 'migrations');
  const seeds = path.join(tmp, 'seeds');
  fs.mkdirSync(migrations);
  fs.mkdirSync(seeds);
  fs.writeFileSync(path.join(migrations, '001_a.cjs'), 'a');
  fs.writeFileSync(path.join(seeds, '01_s.cjs'), 's');

  it('is stable for identical sources and prefixed as a test-only database', () => {
    const name = schemaTemplateName(migrations, seeds, true);
    expect(name).toBe(schemaTemplateName(migrations, seeds, true));
    expect(name).toMatch(/^test_schema_tpl_[0-9a-f]{16}$/);
  });

  it('changes when a migration is edited, added, or a seed changes', () => {
    const base = schemaTemplateName(migrations, seeds, true);
    fs.writeFileSync(path.join(migrations, '001_a.cjs'), 'a-edited');
    const edited = schemaTemplateName(migrations, seeds, true);
    fs.writeFileSync(path.join(migrations, '002_b.cjs'), 'b');
    const added = schemaTemplateName(migrations, seeds, true);
    fs.writeFileSync(path.join(seeds, '01_s.cjs'), 's2');
    const seeded = schemaTemplateName(migrations, seeds, true);
    expect(new Set([base, edited, added, seeded]).size).toBe(4);
  });

  it('ignores seeds when they are not run, and ignores __tests__ folders', () => {
    const withoutSeeds = schemaTemplateName(migrations, seeds, false);
    fs.writeFileSync(path.join(seeds, '01_s.cjs'), 's3');
    expect(schemaTemplateName(migrations, seeds, false)).toBe(withoutSeeds);
    expect(schemaTemplateName(migrations, seeds, true)).not.toBe(withoutSeeds);
    const before = schemaTemplateName(migrations, seeds, true);
    fs.mkdirSync(path.join(migrations, '__tests__'));
    fs.writeFileSync(path.join(migrations, '__tests__', 'x.test.ts'), 'x');
    expect(schemaTemplateName(migrations, seeds, true)).toBe(before);
  });

  it('hashes symlinked migration files and directories by target content so distinct subsets do not collide', () => {
    const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-sym-'));
    try {
      const targetA = path.join(linkRoot, 'target-a');
      const targetSub = path.join(targetA, 'nested');
      const subsetOne = path.join(linkRoot, 'subset-one');
      const subsetTwo = path.join(linkRoot, 'subset-two');
      const copiedTwo = path.join(linkRoot, 'copied-two');
      const linkSeeds = path.join(linkRoot, 'seeds');

      fs.mkdirSync(targetSub, { recursive: true });
      fs.mkdirSync(subsetOne);
      fs.mkdirSync(subsetTwo);
      fs.mkdirSync(copiedTwo);
      fs.mkdirSync(linkSeeds);

      fs.writeFileSync(path.join(targetA, '001_ce.cjs'), 'ce-migration');
      fs.writeFileSync(path.join(targetA, '002_ee.cjs'), 'ee-migration');
      fs.writeFileSync(path.join(targetSub, '003_nested.cjs'), 'nested-migration');

      fs.symlinkSync(path.join(targetA, '001_ce.cjs'), path.join(subsetOne, '001_ce.cjs'), 'file');

      fs.symlinkSync(path.join(targetA, '001_ce.cjs'), path.join(subsetTwo, '001_ce.cjs'), 'file');
      fs.symlinkSync(path.join(targetA, '002_ee.cjs'), path.join(subsetTwo, '002_ee.cjs'), 'file');
      fs.symlinkSync(targetSub, path.join(subsetTwo, 'nested'), 'dir');

      fs.writeFileSync(path.join(copiedTwo, '001_ce.cjs'), 'ce-migration');
      fs.writeFileSync(path.join(copiedTwo, '002_ee.cjs'), 'ee-migration');
      fs.mkdirSync(path.join(copiedTwo, 'nested'));
      fs.writeFileSync(path.join(copiedTwo, 'nested', '003_nested.cjs'), 'nested-migration');

      const hashOne = schemaTemplateName(subsetOne, linkSeeds, false);
      const hashTwo = schemaTemplateName(subsetTwo, linkSeeds, false);
      const hashCopiedTwo = schemaTemplateName(copiedTwo, linkSeeds, false);

      expect(hashOne).not.toBe(hashTwo);
      expect(hashTwo).toBe(hashCopiedTwo);
    } finally {
      fs.rmSync(linkRoot, { recursive: true, force: true });
    }
  });

  it('rejects custom migrationsDir without an isolated databaseName so shared test_database stays uncorrupted', async () => {
    await expect(
      createTestDbConnection({ migrationsDir: migrations })
    ).rejects.toThrow(/isolated databaseName/i);

    await expect(
      createTestDbConnection({
        databaseName: process.env.TEST_DB_NAME || 'test_database',
        migrationsDir: migrations,
      })
    ).rejects.toThrow(/isolated databaseName/i);
  });
});
