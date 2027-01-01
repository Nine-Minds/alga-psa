import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../../../..');
const FOLDERS = [
  'packages/integrations/src/components/settings/integrations',
  'ee/server/src/components/settings/integrations',
  'packages/billing/src/components/accounting',
  'ee/packages/calendar/src/components/calendar',
];
const FILES = ['ee/server/src/components/settings/billing/StripeCustomerImport.tsx'];

const GROUPS = new Set(['SettingsSection', 'EntraSection']);

const components = (folder: string): string[] =>
  readdirSync(resolve(ROOT, folder), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.tsx') && !/\.test\.tsx$/.test(name))
    .map((name) => `${folder}/${name}`);

/** `description={loaded ? text : undefined}` leaves the group empty in one state, so it does not count as a description. */
const canBeMissing = (node: ts.Node): boolean =>
  (ts.isIdentifier(node) && node.text === 'undefined') ||
  node.kind === ts.SyntaxKind.NullKeyword ||
  (ts.isConditionalExpression(node) && (canBeMissing(node.whenTrue) || canBeMissing(node.whenFalse))) ||
  (ts.isParenthesizedExpression(node) && canBeMissing(node.expression)) ||
  (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken);

const isDescription = (attribute: ts.JsxAttributeLike): boolean => {
  if (!ts.isJsxAttribute(attribute) || attribute.name.getText() !== 'description') return false;
  const value = attribute.initializer;
  return !(value && ts.isJsxExpression(value) && value.expression && canBeMissing(value.expression));
};

function groupsOf(file: string) {
  const path = resolve(ROOT, file);
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Array<{ at: string; described: boolean }> = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && GROUPS.has(node.tagName.getText())) {
      found.push({
        at: `${relative(ROOT, path)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
        described: node.attributes.properties.some(isDescription),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('integration setting groups', () => {
  it('gives every group a description in every state', () => {
    const groups = [...FOLDERS.flatMap(components), ...FILES].flatMap(groupsOf);
    expect(groups.length).toBeGreaterThan(80);
    expect(groups.filter((group) => !group.described).map((group) => group.at)).toEqual([]);
  });
});
