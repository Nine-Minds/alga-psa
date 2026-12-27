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

function groupsOf(file: string) {
  const path = resolve(ROOT, file);
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Array<{ at: string; described: boolean }> = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && GROUPS.has(node.tagName.getText())) {
      found.push({
        at: `${relative(ROOT, path)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
        described: node.attributes.properties.some(
          (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'description',
        ),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('integration setting groups', () => {
  it('gives every group a description', () => {
    const groups = [...FOLDERS.flatMap(components), ...FILES].flatMap(groupsOf);
    expect(groups.length).toBeGreaterThan(80);
    expect(groups.filter((group) => !group.described).map((group) => group.at)).toEqual([]);
  });
});
