import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CARRIED_AUDIT_OPERATIONS, isCarriedAuditOperation, withheldAuditGroup } from '@alga-psa/jobs/lib/migrations/auditEntryPolicy';

const root = resolve(__dirname, '../../../../..');

/** Functions that write to the audit log for their callers, and the table their entries are about when they fix it themselves. */
const WRITERS: Readonly<Record<string, string | undefined>> = {
  auditLog: undefined, auditWorkflowEvent: undefined, writeInvoiceAudit: 'invoices', writeAccountingAudit: 'accounting_integrations',
  writeCredentialAudit: 'credentials', writeScimAudit: 'scim_connections', writeRunAudit: 'workflow_runs', writeMappingAudit: 'tenant_external_entity_mappings',
  recordServiceRequestSubmissionAudit: 'service_request_submissions', writeDisconnectAudit: 'provider_disconnect_records',
  writeDisconnectAuditInTransaction: 'provider_disconnect_records', safeAuditLog: 'mobile_auth', recordCoManagedWorkAudit: 'tickets',
};
/** Writers with a name too common to follow everywhere. */
const LOCAL_WRITERS: Readonly<Record<string, readonly [writer: string, table: string | undefined]>> = {
  'packages/auth/src/lib/authPolicyStore.ts': ['writeAudit', 'tenant_settings'],
  'ee/packages/workflows/src/actions/workflow-event-catalog-v2-actions.ts': ['audit', undefined],
};
/** The table is chosen among two, both of the group named here. */
const COMPUTED_TABLE: Readonly<Record<string, string>> = { 'packages/co-managed/src/timeBillingProfile.ts': 'co_managed_ticket_references' };
/** Where the operation is a parameter: the writers themselves, whose callers are read instead. */
const TAKES_OPERATION = new Set([
  'ee/packages/workflows/src/actions/workflow-event-catalog-v2-actions.ts', 'ee/packages/workflows/src/actions/workflow-runtime-v2-actions.ts',
  'ee/server/src/lib/credentials/audit.ts', 'ee/server/src/lib/scim/audit.ts', 'packages/auth/src/lib/authPolicyStore.ts',
  'packages/auth/src/lib/security/rateLimiting.ts', 'server/src/lib/security/rateLimiting.ts',
  'packages/co-managed/src/projectTaskAudit.ts', 'packages/co-managed/src/sharedWorkAudit.ts',
  'packages/db/src/lib/accountingAudit.ts', 'packages/db/src/lib/auditLog.ts', 'packages/db/src/lib/invoiceAudit.ts',
  'packages/integrations/src/actions/externalMappingActions.ts', 'packages/integrations/src/lib/providerDisconnect/audit.ts',
  'server/src/lib/api/services/documents/fetchHostSettings.ts', 'server/src/lib/mobileAuth/mobileAuthService.ts',
  'shared/lib/serviceRequests/submissionAudit.ts', 'shared/lib/serviceRequests/transitionSubmission.ts',
  'shared/workflow/runtime/actions/businessOperations/shared.ts',
]);

interface Write { at: string; table?: string; operation?: string; action?: string }

function writes(path: string): { found: Write[]; dynamic: string[] } {
  const source = ts.createSourceFile(path, readFileSync(resolve(root, path), 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const constants = new Map<string, string>();
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) for (const { name, initializer } of statement.declarationList.declarations) {
    const value = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer;
    if (value && ts.isStringLiteralLike(value)) constants.set(name.getText(), value.text);
  }
  /** Every value an expression can have, or none when it is not written out here. */
  const values = (node: ts.Node | undefined): string[] => {
    if (!node) return [];
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return [node.head.text];
    if (ts.isConditionalExpression(node)) return [...values(node.whenTrue), ...values(node.whenFalse)];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return values(node.expression);
    return ts.isIdentifier(node) && constants.has(node.text) ? [constants.get(node.text)!] : [];
  };
  const property = (node: ts.ObjectLiteralExpression | undefined, ...names: string[]) => node?.properties.find((entry): entry is ts.PropertyAssignment =>
    ts.isPropertyAssignment(entry) && names.includes(entry.name.getText()))?.initializer;
  const found: Write[] = [], dynamic: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression, name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
      const direct = name === 'insert' && /['"]audit_logs['"]/.test(callee.getText()), local = LOCAL_WRITERS[path]?.[0] === name;
      if (direct || local || Object.hasOwn(WRITERS, name)) {
        const entry = node.arguments.find(ts.isObjectLiteralExpression), at = `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        const operations = [...values(property(entry, 'operation')), ...(direct || property(entry, 'operation') ? [] : node.arguments.flatMap(values))];
        const details = property(entry, 'details'), [action] = values(property(details && ts.isObjectLiteralExpression(details) ? details : undefined, 'action'));
        // A table chosen by a condition is every table it can name; otherwise the first known one.
        const named = values(property(entry, 'tableName', 'table_name'));
        const [fallback] = [WRITERS[name], local ? LOCAL_WRITERS[path][1] : undefined, COMPUTED_TABLE[path]].filter(Boolean);
        const tables = named.length ? named : [fallback];
        if (!operations.length) dynamic.push(at);
        for (const operation of operations) for (const table of tables) found.push({ at, table, operation, action });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { found, dynamic };
}

const scanned = execFileSync('git', ['ls-files', ':(glob)packages/*/src/**', ':(glob)ee/packages/*/src/**', 'shared', 'server/src', 'ee/server/src', 'ee/temporal-workflows/src', 'services'],
  { cwd: root, encoding: 'utf8', maxBuffer: 64_000_000 }).split('\n')
  // An import writes history of another workspace, which `auditEntries.ts` unwraps.
  .filter(path => /\.tsx?$/.test(path) && !/\.d\.ts$|\.test\.|\/tests?\/|__tests__|packages\/jobs\/src\/lib\/migrations/.test(path))
  .filter(path => { try { return /audit_logs|\bauditLog\b|Audit\w*\(|\baudit\(/.test(readFileSync(resolve(root, path), 'utf8')); } catch { return false; } })
  .map(path => ({ path, ...writes(path) }));
const found = scanned.flatMap(file => file.found);

describe('writers of the audit log', () => {
  it('sees the ways the product writes an entry', () => {
    expect(found.map(({ table, operation }) => `${table} ${operation}`)).toEqual(expect.arrayContaining([
      'invoices invoice_deleted', 'scim_connections scim_disabled', 'credentials credential_reveal', 'client_contracts contract_auto_renewal_extension', 'users PASSWORD_RESET',
      'workflow_runs workflow_action:clients.delete', 'workflow_runs workflow_action:', 'webhooks mcp_events.', 'tenant_external_entity_mappings UNLINK', 'workflow_definitions workflow_event_detach',
    ]));
  });

  // A new entry fails here until someone reads what it stores: name the fields that may leave with an export
  // in `auditEntryPolicy.ts`, or the group it is held back with.
  it('has a decision for each operation', () => {
    const undecided = found.filter(({ table = '', operation = '', action }) => {
      const actions = CARRIED_AUDIT_OPERATIONS.find(entry => entry.table === table && entry.operation === operation)?.actions;
      if (actions) return !action || !Object.hasOwn(actions, action);
      return !isCarriedAuditOperation(table, operation) && !withheldAuditGroup(table, operation).known;
    });
    expect(undecided).toEqual([]);
  });

  it('can read the operation of each entry, or knows the function that takes it from its callers', () => {
    expect(scanned.flatMap(file => TAKES_OPERATION.has(file.path) ? [] : file.dynamic)).toEqual([]);
  });

  it('carries nothing that no code writes', () => {
    const written = new Set(found.map(({ table, operation }) => `${table} ${operation}`));
    expect(CARRIED_AUDIT_OPERATIONS.map(entry => `${entry.table} ${entry.operation}`).filter(pair => !written.has(pair))).toEqual([]);
  });
});
