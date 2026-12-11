/**
 * A `'use server'` module may export nothing but async functions.
 *
 * Next/Turbopack enforces that at compile time, and the failure is total: one
 * `export const HUDU_CONTACT_MAPPING_PAGE_SIZE = 50` in
 * huduContactSyncActions.ts cost the module every one of its exports
 * ("Export getHuduContactSync doesn't exist in target module") and left
 * /msp/settings/integrations returning HTTP 500 for everyone. Neither
 * `tsc --noEmit` nor any unit suite noticed, because both read the file as
 * ordinary TypeScript. So the rule is pinned here instead: a static scan of
 * every Hudu action module that carries the directive. Types and interfaces
 * are erased before the bundler sees them and stay legal.
 *
 * Static source scan — no imports of the modules themselves, no DB, no
 * network (importing a `'use server'` action file pulls in `server-only`).
 */

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const actionsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../lib/actions/integrations'
);

const USE_SERVER_DIRECTIVE = /^['"]use server['"];?[ \t]*$/m;
/** `async function f`, `async (…) =>`, `async <T,>(…) =>`. */
const ASYNC_FUNCTION_RHS = /^async\s*(\(|function\b|<)/;
/**
 * `withHuduSettingsAccess(…)`, `withAuth<Args>(…)` — an authorization wrapper,
 * which returns the action function.
 *
 * Deliberately restricted to the `with*` naming every action wrapper in the
 * repo follows (withAuth, withHuduAccess, withHuduSettingsAccess,
 * withHuduAssetAccess, withHuduAssetCreateAccess, withHuduClientReadAccess)
 * rather than "any call". `export const SIZES = buildSizes();` is a call too,
 * and it is exactly the non-function value the bundler rejects — a blanket
 * identifier-call rule let that straight through. A new wrapper under a
 * different name fails this test loudly, which is the safe direction.
 */
const WRAPPER_CALL_RHS = /^with[A-Z][\w$]*\s*[(<]/;

/**
 * First `=` that assigns, skipping `=>`, `==` and compound operators, so a
 * type annotation containing an arrow (`: Record<string, () => void> =`)
 * does not hide the initializer.
 */
function splitAssignment(declaration: string): { name: string; rhs: string } | null {
  for (let index = 0; index < declaration.length; index += 1) {
    if (declaration[index] !== '=') continue;
    if (declaration[index + 1] === '=' || declaration[index + 1] === '>') {
      index += 1;
      continue;
    }
    if ('=!<>+-*/&|%'.includes(declaration[index - 1] ?? '')) continue;
    const name = declaration.slice(0, index).match(/^([A-Za-z_$][\w$]*)/)?.[1];
    return name ? { name, rhs: declaration.slice(index + 1).trim() } : null;
  }
  return null;
}

interface ExportScan {
  /** Exports the bundler would reject, as `line: source`. */
  offenders: string[];
  /** Names of the async-function exports found. */
  functions: string[];
}

function scanExports(source: string): ExportScan {
  const lines = source.split('\n');
  const offenders: string[] = [];
  const functions: string[] = [];

  lines.forEach((line, index) => {
    // Column 0 only: a nested `export` cannot exist, and this keeps indented
    // doc-comment and template-literal text out of the scan.
    if (!/^export[\s{*]/.test(line)) return;
    const report = `${index + 1}: ${line.trim()}`;
    // A declaration may wrap after the `=`; peek at the next two lines so the
    // initializer is visible.
    const body = [line, lines[index + 1] ?? '', lines[index + 2] ?? '']
      .join('\n')
      .replace(/^export\s+/, '');

    if (/^(type|interface)\b/.test(body)) return;
    if (/^async\s+function\b/.test(body)) {
      functions.push(report);
      return;
    }
    if (/^const\b/.test(body)) {
      const assignment = splitAssignment(body.replace(/^const\s+/, ''));
      if (
        assignment &&
        (ASYNC_FUNCTION_RHS.test(assignment.rhs) || WRAPPER_CALL_RHS.test(assignment.rhs))
      ) {
        functions.push(report);
        return;
      }
    }
    // `export const PAGE_SIZE = 50`, `export let`, `export class`,
    // `export function` (not async), `export default`, `export { … }`.
    offenders.push(report);
  });

  return { offenders, functions };
}

const huduActionModules = fs
  .readdirSync(actionsDir)
  .filter((entry) => /^hudu.*\.ts$/.test(entry))
  .map((entry) => ({ file: entry, source: fs.readFileSync(path.join(actionsDir, entry), 'utf8') }))
  .filter(({ source }) => USE_SERVER_DIRECTIVE.test(source));

describe('Hudu `use server` action modules export only async functions', () => {
  it('finds the Hudu action modules to check', () => {
    expect(huduActionModules.length).toBeGreaterThan(0);
    expect(huduActionModules.map(({ file }) => file)).toContain('huduContactSyncActions.ts');
    expect(huduActionModules.map(({ file }) => file)).toContain('huduKbSyncActions.ts');
  });

  it.each(huduActionModules.map(({ file, source }) => [file, source] as const))(
    '%s exports no runtime value that is not a function',
    (_file, source) => {
      const { offenders, functions } = scanExports(source);
      // An empty action module would pass the offender check vacuously.
      expect(functions.length).toBeGreaterThan(0);
      expect(offenders).toEqual([]);
    }
  );

  describe('the scanner itself', () => {
    it('rejects a non-function value export', () => {
      expect(scanExports("'use server';\nexport const PAGE_SIZE = 50;\n").offenders).toEqual([
        '2: export const PAGE_SIZE = 50;',
      ]);
      expect(scanExports('export let cache = {};\n').offenders).toHaveLength(1);
      expect(scanExports('export class Thing {}\n').offenders).toHaveLength(1);
      expect(scanExports('export function plain() {}\n').offenders).toHaveLength(1);
      expect(scanExports('export default 7;\n').offenders).toHaveLength(1);
      expect(scanExports('export const widen = (value: string) => value;\n').offenders).toHaveLength(
        1
      );
    });

    it('rejects a non-function value that comes back from a CALL', () => {
      // The call shape is not a free pass: these all export data, which is
      // what Next refuses in a `'use server'` module.
      const rejected = [
        'export const PAGE_SIZES = buildSizes();',
        'export const lookup: Record<string, () => void> = buildLookup();',
        'export const schema = z.object({});',
        'export const DEFAULTS = Object.freeze({ size: 50 });',
      ];
      for (const source of rejected) {
        expect(scanExports(`${source}\n`).offenders, source).toHaveLength(1);
      }
    });

    it('accepts async functions, authorization wrappers and erased types', () => {
      const accepted = [
        'export async function run(): Promise<void> {}',
        'export const run = async (): Promise<void> => {};',
        'export const run = withHuduSettingsAccess(',
        'export const run =\n  withHuduSettingsAccess(',
        'export const run = withAuth<Args>(',
        "export type Result = { ok: true } | { ok: false; error: string };",
        'export interface View {',
      ];
      for (const source of accepted) {
        expect(scanExports(`${source}\n`).offenders, source).toEqual([]);
      }
    });
  });
});
