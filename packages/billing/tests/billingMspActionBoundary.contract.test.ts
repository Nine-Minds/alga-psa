import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repo = resolve(import.meta.dirname, '../../..');

const families = [
  'billingCycleActions', 'bucketOverlayActions', 'bucketPoolActions', 'contractLineAction',
  'contractLineMappingActions', 'contractLinePresetActions', 'contractLineSaveAction', 'contractLineSemanticsActions',
  'contractLineServiceActions', 'contractLineServiceConfigurationActions', 'contractLineUnitPricingActions',
  'contractPricingScheduleActions', 'contractReportActions', 'contractTemplatePriceSetActions',
  'contractWizardActions', 'costRateActions', 'documentTemplateActions', 'hourBlockActions',
  'prepaidBlockActions', 'rateReviewActions', 'serviceRateTierActions',
];

const guards = new Set([
  'hasMspBillingPermission', 'mspBillingPermissionError',
  'assertMspContractBillingPermission', 'assertContractLineMutationAuthorized',
  'assertContractLineMutationById', 'authorizeConfigurationUpsert', 'contractAuthoringRefusal',
  'addServiceToContractLineInTransaction', 'applyContractLineServiceMembershipChangesInTransaction',
  'upsertBucketOverlayInTransaction',
]);

function actionDeclarations(family: string) {
  const file = resolve(repo, 'packages/billing/src/actions', family + '.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const locals = new Map<string, ts.Node>();
  const exports = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) && !ts.isFunctionDeclaration(statement)) continue;
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
    for (const declaration of declarations) {
      if (!declaration.name || !ts.isIdentifier(declaration.name)) continue;
      const name = declaration.name.text;
      locals.set(name, declaration);
      if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        exports.set(name, declaration);
      }
    }
  }
  return { locals, exports };
}

function reachesGuard(node: ts.Node, locals: Map<string, ts.Node>, visited = new Set<ts.Node>()): boolean {
  if (visited.has(node)) return false;
  visited.add(node);
  const target = ts.isCallExpression(node) ? node.expression
    : ts.isVariableDeclaration(node) ? node.initializer : undefined;
  if (target && ts.isIdentifier(target)) {
    if (ts.isCallExpression(node) && guards.has(target.text)) return true;
    const local = locals.get(target.text);
    if (local && reachesGuard(local, locals, visited)) return true;
  }
  return node.forEachChild((child) => reachesGuard(child, locals, visited) || undefined) === true;
}

describe('billing configuration action coverage', () => {
  it.each(families)('%s routes every export through an MSP authorization helper', (file) => {
    const { locals, exports } = actionDeclarations(file);
    expect(exports.size).toBeGreaterThan(0);
    for (const [name, action] of exports) expect(reachesGuard(action, locals), name).toBe(true);
  });

  it('keeps the guarded actions out of client portal entry points', () => {
    const symbols = families.flatMap((file) => [...actionDeclarations(file).exports.keys()]);
    const protectedImport = new RegExp(`\\b(?:${[...families, ...symbols].join('|')})\\b`);
    for (const directory of ['packages/client-portal/src', 'server/src/app/client-portal', 'ee/server/src/app/client-portal']) {
      const root = resolve(repo, directory);
      for (const file of readdirSync(root, { recursive: true }).map(String).filter((file) => /\.[jt]sx?$/.test(file))) {
        const source = readFileSync(resolve(root, file), 'utf8');
        expect(source, directory + '/' + file).not.toMatch(protectedImport);
      }
    }
  });
});
