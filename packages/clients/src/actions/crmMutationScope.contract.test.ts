import { readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const actionRoot = __dirname;
const gateNames = new Set([
  'authorizeRecordMutation',
  'assertRecordCreateAllowed',
  'authorizeRecordCreate',
  'authorizeBillingProfileWrite',
  'createContactAs',
  'findOrCreateContactAs',
  'updateContactAs',
  'deleteContactAs',
  'setClientContactsInactiveAs',
  'resolveContactAndVerifyPermission',
]);

// These files operate on independently permissioned resources. Their client
// IDs describe a relationship, rather than a write to a CRM record.
const otherResourceActions = new Map<string, ReadonlySet<string>>([
  ['clientContractActions.ts', new Set(['assignContractToClient', 'createClientContract', 'updateClientContract',
    'deactivateClientContract', 'applyContractToClient'])],
  ['clientContractLineActions.ts', new Set(['updateClientContractLine', 'addClientContractLine',
    'removeClientContractLine', 'editClientContractLine'])],
  ['interactionActions.ts', new Set(['addInteraction', 'updateInteraction', 'deleteInteraction'])],
  ['interactionCreateHelper.ts', new Set(['createInteractionRecord', 'createInteractionWithSideEffects',
    'createInteractionScheduleEntry', 'deleteInteractionScheduleEntries'])],
  ['interactionTypeActions.ts', new Set(['createInteractionType', 'updateInteractionType', 'deleteInteractionType'])],
]);

/** These exports delegate to the real portal action; verify both ends of the delegate. */
const portalDelegates = new Map([
  ['sendPortalInvitation', 'sendPortalInvitationForContact'],
  ['sendBulkPortalInvitations', 'sendPortalInvitationForContact'],
  ['revokePortalInvitation', 'authorizeRecordMutation'],
  ['updateClientUser', 'authorizeRecordMutation'],
]);

function hasCall(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text)) return true;
  return Boolean(ts.forEachChild(node, (child) => hasCall(child, names) || undefined));
}

function collectFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(root, entry.name);
    if (entry.isDirectory()) return collectFiles(fullPath);
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\./.test(entry.name)) return [];
    return [fullPath];
  });
}

function exportsOf(fileName: string) {
  const source = ts.createSourceFile(fileName, readFileSync(fileName, 'utf8'), ts.ScriptTarget.Latest, true);
  const result = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) result.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) result.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return result;
}

it('T005 routes exported CRM mutations through the transaction-bound record gate', () => {
  const ungated: string[] = [];
  const checked = new Set<string>();
  for (const fileName of collectFiles(actionRoot)) {
    for (const [name, node] of exportsOf(fileName)) {
      if (!/^(add|apply|archive|assign|create|deactivate|delete|edit|mark|merge|reactivate|recrop|remove|rename|revoke|save|send|set|start|unarchive|update|upload)/.test(name)) continue;
      if (otherResourceActions.get(basename(fileName))?.has(name)) continue;
      if (name === 'deleteOrphanedPhoneTypes' && fileName.endsWith('contactActions.tsx')) {
        expect(hasCall(node, new Set(['assertMspPermission']))).toBe(true);
        expect(node.getText()).toContain('ContactModel.findOrphanedPhoneTypeDefinitions(tenant, trx)');
        expect(node.getText()).toContain('ContactModel.deletePhoneTypeDefinitions(idsToDelete, tenant, trx)');
        continue;
      }
      const delegate = portalDelegates.get(name);
      if (delegate && fileName.endsWith('portalInvitationBridgeActions.ts')) {
        const portal = resolve(actionRoot, '../../../portal-shared/src/actions/portalInvitationActions.ts');
        const target = exportsOf(portal).get(name);
        if (!target || !hasCall(node, new Set([name + 'Action'])) || !hasCall(target, new Set([delegate]))) ungated.push(name);
      } else if (!hasCall(node, gateNames)) {
        ungated.push(name);
      }
      checked.add(name);
    }
  }
  expect(ungated).toEqual([]);
  for (const name of [
    'createClientLocation', 'updateClientLocation', 'deleteClientLocation', 'setDefaultClientLocation',
    'mergeClientIntoParent', 'applyClientMergeAccountingRemap',
  ]) expect(checked.has(name)).toBe(true);

  const importer = resolve(actionRoot, '../lib/recordsImport/clientRowImporter.ts');
  const importSource = ts.createSourceFile(importer, readFileSync(importer, 'utf8'), ts.ScriptTarget.Latest, true);
  expect(hasCall(importSource, new Set(['authorizeRecordCreate']))).toBe(true);
  expect(hasCall(importSource, new Set(['authorizeRecordMutation']))).toBe(true);
});
