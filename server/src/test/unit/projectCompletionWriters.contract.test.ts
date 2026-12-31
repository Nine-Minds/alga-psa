import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Project completion dates are recorded by the application (shared/lib/projects/projectCompletion.ts),
 * not by a trigger. Any write to `projects` that may set `status` or `completion_timestamps` must build
 * its values through projectInsertWithCompletion / projectUpdateWithCompletion. A write whose values are
 * a literal object without `status`, `completion_timestamps` or a spread needs nothing.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SKIP = new Set(['node_modules', 'dist', '.next', 'test', 'tests', '__tests__', 'test-utils', 'e2e', 'migrations', 'seeds']);
const HELPER = /project(Insert|Update)WithCompletion\(/;

function sourceFiles(dir: string, files: string[] = []): string[] {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) sourceFiles(path.join(dir, entry.name), files);
    } else if (/\.(ts|tsx|js|cjs|mjs)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function roots(): string[] {
  const result = [path.join(REPO_ROOT, 'server/src'), path.join(REPO_ROOT, 'shared'), path.join(REPO_ROOT, 'ee/server/src')];
  for (const parent of ['packages', 'ee/packages']) {
    const dir = path.join(REPO_ROOT, parent);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) result.push(path.join(dir, entry.name, 'src'));
    }
  }
  return result;
}

function balancedArgument(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '(') depth += 1;
    else if (source[index] === ')' && --depth === 0) return source.slice(open + 1, index);
  }
  return source.slice(open + 1);
}

const PROJECTS_TABLE = /(?:\b(?:table|tenantScopedTable|scopedTable|tenantScopedRoot|unscoped)\s*(?:<[^>]*>)?\(\s*(?:[^,()'"`]*,\s*)?|\b(?:trx|knex|tx|db|knexOrTrx|conn)\(\s*)['"`]projects['"`]/g;
const WRITE = /\.(insert|update|upsert|merge)\(/g;

function unsafeWrites(source: string): string[] {
  const problems: string[] = [];
  for (const match of source.matchAll(PROJECTS_TABLE)) {
    const end = source.indexOf(';', match.index);
    const statement = source.slice(match.index, end < 0 ? undefined : end);
    for (const write of statement.matchAll(WRITE)) {
      const argument = balancedArgument(statement, write.index! + write[0].length - 1).trim();
      if (HELPER.test(argument)) continue;
      const literal = argument.startsWith('{') && !/\.\.\.|\bstatus\b|completion_timestamps/.test(argument);
      if (!literal) problems.push(`${write[1]}(${argument.slice(0, 80)})`);
    }
  }
  for (const raw of source.matchAll(/\bUPDATE\s+projects\s+(?:(?:AS\s+)?\w+\s+)?SET\b|\bINSERT\s+INTO\s+projects\b/gi)) problems.push(raw[0]);
  return problems;
}

describe('projects.status writers record completions', () => {
  it('every write to projects that may set status goes through the completion helper', () => {
    const offenders = roots().flatMap((root) => sourceFiles(root)).flatMap((file) =>
      unsafeWrites(fs.readFileSync(file, 'utf8')).map((problem) => `${path.relative(REPO_ROOT, file)}: ${problem}`));
    expect(offenders).toEqual([]);
  });

  it('writers that name the table indirectly use the helper', () => {
    for (const file of ['server/src/lib/api/services/ProjectService.ts', 'packages/jobs/src/lib/migrations/apply/workspaceAppliers.ts']) {
      expect(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'), file).toMatch(HELPER);
    }
  });

  it('flags a status write that bypasses the helper', () => {
    expect(unsafeWrites("await tenantScopedTable(trx, 'projects', tenant).where({ project_id }).update({ status: closedId });")).toHaveLength(1);
    expect(unsafeWrites("await db.table('projects').where({ project_id }).update(patch);")).toHaveLength(1);
    expect(unsafeWrites("await knex.raw('UPDATE projects SET status = ? WHERE tenant = ?', [s, t]);")).toHaveLength(1);
    expect(unsafeWrites("await knex.raw('update projects p set status = ?', [s]);")).toHaveLength(1);
    expect(unsafeWrites("summary: 'Bulk update projects'")).toEqual([]);
    expect(unsafeWrites("await db.table('projects').where({ service_id }).update({ service_id: null });")).toEqual([]);
    expect(unsafeWrites("await db.table('projects').update(await projectUpdateWithCompletion(trx, tenant, id, data));")).toEqual([]);
  });
});
