import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { collectSourceFiles, Program, repositoryRoot } from '../product/support/sourceAnalysis';
import { analyzeFiles, permissionCoverageViolations } from '../product/support/coverageDefinitions';

/**
 * Next refuses any non-async-function runtime export from a 'use server' file
 * (it fails the build of every route importing it). This scans every such file
 * in the app action directory and workspace packages. Types are erased.
 * Permission coverage for tenant-data actions in both roots is enforced by
 * product/permissionCoverage.contract.test.ts.
 */
const ACTIONS_DIR = path.join(repositoryRoot, 'server/src/lib/actions');
const PACKAGES_DIR = path.join(repositoryRoot, 'packages');

function discoverServerActions(dir: string) {
  return collectSourceFiles(dir, []).flatMap((file) => {
    const source = fs.readFileSync(file, 'utf8');
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    return isUseServer(tree) ? [{ file, source }] : [];
  });
}

/** Exact diagnostics for pre-existing export shapes outside this change. */
const ALLOWLIST: Record<string, string[]> = {
  // Legacy class re-export for marketplace finalization callers. Moving those
  // callers to the error module is outside GH #4221.
  'packages/billing/src/actions/invoiceModification.ts': [
    "export { MarketplaceFinalizationVersionConflictError } is not a verifiable async function (type-only exports must use 'export type')",
  ],
};

const isAsyncFn = (n: ts.Node): boolean =>
  (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && !!n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);

function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

function isUseServer(sf: ts.SourceFile): boolean {
  for (const statement of sf.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === 'use server') return true;
  }
  return false;
}

const hasModifier = (n: ts.Node, kind: ts.SyntaxKind) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === kind);

/** Returns a description of each export that is not an async function. */
export function findUseServerViolations(source: string, fileName = 'file.ts'): string[] {
  const program = new Program({ [fileName]: source });
  const sf = program.source(fileName);
  if (!isUseServer(sf)) return [];
  const out: string[] = [];

  // Follow aliases and factories with a single, explicit return expression.
  // Track declarations on the current path so cycles cannot pass as async.
  function isAsyncDeclaration(decl: ts.Node | undefined, seen: Set<ts.Node>): boolean {
    if (!decl || seen.has(decl)) return false;
    if (ts.isFunctionDeclaration(decl)) return hasModifier(decl, ts.SyntaxKind.AsyncKeyword);
    return ts.isVariableDeclaration(decl) && !!decl.initializer
      && okInit(decl.initializer, new Set(seen).add(decl));
  }

  function okInit(init: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const e = unwrap(init);
    if (isAsyncFn(e)) return true;
    if (ts.isIdentifier(e)) return isAsyncDeclaration(program.declaration(e.text, e), seen);
    if (!ts.isCallExpression(e)) return false;
    if (e.arguments.some((arg) => isAsyncFn(unwrap(arg)))) return true;

    const callee = unwrap(e.expression);
    if (!ts.isIdentifier(callee)) return false;
    const factory = program.declaration(callee.text, callee);
    if (!factory || seen.has(factory) || !ts.isFunctionDeclaration(factory)
      || hasModifier(factory, ts.SyntaxKind.AsyncKeyword) || factory.asteriskToken) return false;
    const body = factory.body?.statements;
    if (body?.length !== 1 || !ts.isReturnStatement(body[0]) || !body[0].expression) return false;
    return okInit(body[0].expression, new Set(seen).add(factory));
  }

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && hasModifier(st, ts.SyntaxKind.ExportKeyword)) {
      if (hasModifier(st, ts.SyntaxKind.DefaultKeyword)) out.push(`export default ${st.name?.text ?? 'function'} (default exports are not allowed)`);
      else if (!hasModifier(st, ts.SyntaxKind.AsyncKeyword)) out.push(`export function ${st.name?.text} is not async`);
    } else if (ts.isVariableStatement(st) && hasModifier(st, ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) {
        const name = d.name.getText(sf);
        if (!d.initializer || !okInit(d.initializer)) out.push(`export ${st.declarationList.flags & ts.NodeFlags.Const ? 'const' : 'let'} ${name} is not an async function`);
      }
    } else if (ts.isClassDeclaration(st) && hasModifier(st, ts.SyntaxKind.ExportKeyword)) {
      out.push(`export class ${st.name?.text ?? ''} is not allowed`);
    } else if (ts.isExportAssignment(st)) {
      out.push('export default <expression> is not allowed');
    } else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      if (!st.exportClause) out.push('export * re-exports cannot be verified');
      else if (ts.isNamespaceExport(st.exportClause)) out.push(`export * as ${st.exportClause.name.text} is not allowed`);
      else for (const el of st.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const local = (el.propertyName ?? el.name).text;
        if (st.moduleSpecifier) out.push(`export { ${local} } from '...' re-export cannot be verified as async`);
        else if (!isAsyncDeclaration(program.declaration(local, el), new Set())) {
          out.push(`export { ${local} } is not a verifiable async function (type-only exports must use 'export type')`);
        }
      }
    }
  }
  return out;
}

describe("'use server' files export only async functions", () => {
  const serverActions = discoverServerActions(ACTIONS_DIR);
  const packageActions = discoverServerActions(PACKAGES_DIR);
  const files = [...serverActions, ...packageActions];

  it('discovers app and package action modules', () => {
    expect(serverActions.length).toBeGreaterThan(10);
    expect(packageActions.map(({ file }) => path.relative(repositoryRoot, file))).toContain(
      'packages/auth/src/actions/auth-actions/passwordResetActions.ts',
    );
  });

  it('exports only async functions, except for documented legacy export shapes', () => {
    const problems = files.flatMap(({ file, source }) => {
      const rel = path.relative(repositoryRoot, file);
      return findUseServerViolations(source, file)
        .filter((violation) => !ALLOWLIST[rel]?.includes(violation))
        .map((violation) => `${rel}: ${violation}`);
    });
    expect(problems).toEqual([]);
  });

  it('the allowlist has no stale entries', () => {
    for (const [rel, expected] of Object.entries(ALLOWLIST)) {
      const found = findUseServerViolations(fs.readFileSync(path.join(repositoryRoot, rel), 'utf8'), rel);
      for (const violation of expected) expect(found, rel).toContain(violation);
    }
  });

  it('keeps billing helpers outside the server action surface', () => {
    const billingActions = packageActions.filter(({ file }) => file.startsWith(path.join(PACKAGES_DIR, 'billing') + path.sep));
    const exportNames = billingActions.flatMap(({ file, source }) => {
      const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      return tree.statements.flatMap((statement) => {
        if (ts.isFunctionDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
          return statement.name ? [statement.name.text] : [];
        }
        if (ts.isVariableStatement(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
          return statement.declarationList.declarations.map((declaration) => declaration.name.getText(tree));
        }
        if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          return statement.exportClause.elements.filter((element) => !element.isTypeOnly).map((element) => element.name.text);
        }
        return [];
      });
    });
    expect(exportNames).toContain('updateInvoiceManualItems');
    for (const helper of [
      'calculateBillingForSelectionInput',
      'calculateBillingForSelectionInputs',
      'createHourBlockPurchaseInvoiceInternal',
      'settlePrepaidReplenishmentInvoice',
    ]) {
      expect(exportNames).not.toContain(helper);
    }
  });

  it.each([ACTIONS_DIR, PACKAGES_DIR])('applies tenant-data permission coverage to actions in %s', (dir) => {
    const file = path.join(dir, 'contract-fixture.ts');
    const src = `
      'use server';
      export async function unchecked(knex) {
        return knex('invoices').select();
      }
      export const checked = withAuth(async (user, { tenant }, knex) => {
        if (!await hasPermission(user, 'billing', 'read', knex)) throw new Error('Permission denied');
        return knex('invoices').where({ tenant }).select();
      });
      const editWithAuth = withAuth(async (user, { tenant }, knex) => {
        if (!await hasPermission(user, 'billing', 'update', knex)) throw new Error('Permission denied');
        return knex('invoices').where({ tenant }).update({ status: 'draft' });
      });
      export async function adapter(knex) {
        try {
          return await editWithAuth(knex);
        } catch (error) {
          if (!(error instanceof AuthenticationError)) throw error;
          return { permissionError: 'Authentication required' };
        }
      }
    `;
    expect(findUseServerViolations(src, file)).toEqual([]);
    const { analyzed } = analyzeFiles(new Program({ [file]: src }), [file]);
    expect(permissionCoverageViolations(analyzed).map(({ entry }) => entry.export)).toEqual(['unchecked']);
  });

  describe('detector', () => {
    const wrap = (body: string) => `'use server';\n${body}`;
    it.each([
      ['export const N = 50;', 1],
      ['export const O = { a: 1 };', 1],
      ['export let L = 1;', 1],
      ['export const f = () => 1;', 1],
      ['export function g() {}', 1],
      ['export class C {}', 1],
      ['const v = 1; export { v };', 1],
      ['export default async function h() {}', 1],
      ['export const s = makeSchema();', 1],
      ['export * from "./x";', 1],
      ['export async function ok() {}', 0],
      ['export const ok2 = async () => 1;', 0],
      ['export const ok3 = withAuth(async (u) => 1);', 0],
      ['export type T = string; export interface I { a: 1 }', 0],
      ['async function a() {} export { a };', 0],
      ['async function a() {} export const alias = a;', 0],
      ['const a = 1; export const alias = a;', 1],
      ['function factory() { return async () => 1; } export const action = factory();', 0],
      ['function factory() { return () => 1; } export const action = factory();', 1],
      ['async function factory() { return async () => 1; } export const action = factory();', 1],
      ['export type { X } from "./x";', 0],
    ])('%s -> %i violation(s)', (src, count) => {
      expect(findUseServerViolations(wrap(src))).toHaveLength(count);
    });
    it('checks use server after another directive', () => {
      expect(findUseServerViolations("'use strict'; " + wrap('export const N = 50;'))).toHaveLength(1);
    });

    it('ignores files that are not use server', () => {
      expect(findUseServerViolations('export const N = 50;')).toEqual([]);
    });
  });
});
