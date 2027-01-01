import { describe, expect, it } from 'vitest';
import {
  CARRIED_AUDIT_OPERATIONS, WITHHELD_AUDIT_GROUPS, decideAuditEntry, parseWithheldGroups, withheldAuditGroup, withheldGroupList,
} from '@alga-psa/jobs/lib/migrations/auditEntryPolicy';
import { exportExclusionDetailMessage } from '@/components/settings/migrations/migrationUi';

const entry = (table: string, operation: string, changes: unknown = {}, details: unknown = {}) => ({ table, operation, changes, details });

describe('what of an audit entry leaves with an export', () => {
  it('carries the reviewed fields of an invoice change and says when others stayed', () => {
    const details = { action: 'invoice_deleted', tenant: 'here', invoiceNumber: 'INV-7', before: { status: 'draft' }, after: null };
    expect(decideAuditEntry(entry('invoices', 'invoice_deleted', { status: 'draft' }, details)))
      .toEqual({ carried: true, changes: { status: 'draft' }, details: { action: 'invoice_deleted', invoiceNumber: 'INV-7', before: { status: 'draft' }, after: null }, partial: false });
    expect(decideAuditEntry(entry('invoices', 'invoice_deleted', { status: 'draft', added_later: 1 }, details))).toMatchObject({ changes: { status: 'draft' }, partial: true });
  });

  it('drops a field named like a secret at any depth', () => {
    const decision = decideAuditEntry(entry('invoices', 'invoice_finalized', {}, {
      before: { status: 'draft', access_token: 'marker', nested: [{ apiKey: 'marker', kept: 1 }] }, after: { Password: 'marker', client_secret: 'marker', totp_seed: 'marker', 'private-key': 1 },
    }));
    expect(decision).toMatchObject({ carried: true, partial: true });
    expect(JSON.stringify(decision)).not.toContain('marker');
    expect(decision).toMatchObject({ details: { before: { status: 'draft', nested: [{ kept: 1 }] } } });
  });

  it('decides by the action when one operation covers several', () => {
    expect(decideAuditEntry(entry('clients', 'UPDATE', { is_tax_exempt: true }, { action: 'TAX_EXEMPT_STATUS_CHANGE' }))).toMatchObject({ carried: true, partial: false });
    for (const details of [{ action: 'SOMETHING_NEW' }, { action: 'constructor' }, {}, null, 'text']) {
      expect(decideAuditEntry(entry('clients', 'UPDATE', { is_tax_exempt: true }, details))).toEqual({ carried: false, group: 'other' });
    }
  });

  it('carries no document it cannot name the fields of', () => {
    for (const changes of ['a text', ['a', 'list'], 7]) {
      expect(decideAuditEntry(entry('invoices', 'invoice_finalized', changes))).toEqual({ carried: true, changes: {}, details: {}, partial: true });
    }
  });

  it.each([
    ['workflow_runs', 'workflow_action:clients.create', { client_id: 'c', client_name: 'Harbor Dental' }],
    ['workflow_runs', 'workflow_action:clients.update', { client_id: 'c', changed_fields: ['client_name'] }],
    ['workflow_runs', 'workflow_action:clients.archive', { client_id: 'c', previous_is_inactive: false, current_is_inactive: true }],
    ['workflow_runs', 'workflow_action:clients.delete', { client_id: 'c', deleted: true }],
    ['workflow_runs', 'workflow_action:clients.duplicate', { source_client_id: 'c', duplicate_client_id: 'd' }],
    ['workflow_runs', 'workflow_action:crm.convert_quote', { quote_id: 'q', target: 'contract', contract_id: 'k', invoice_id: null }],
  ])('carries %s %s with the records it names', (table, operation, changes) => {
    expect(decideAuditEntry(entry(table, operation, changes))).toEqual({ carried: true, changes, details: {}, partial: false });
  });

  it.each([
    ['credentials', 'credential_reveal', 'credential_vault'],
    ['clients', 'hudu_password_reveal', 'credential_vault'],
    ['users', 'PASSWORD_RESET', 'sign_in'],
    ['audit_log', 'auth_failed', 'sign_in'],
    ['mobile_auth', 'MOBILE_AUTH_REFRESH', 'sign_in'],
    ['tenant_settings', 'LOGIN_POLICY_REFUSED', 'sign_in'],
    ['scim_connections', 'scim_token_rotated', 'connection_secrets'],
    ['accounting_integrations', 'accounting_credentials_saved', 'connection_secrets'],
    ['tenant_settings', 'mcp_events.switch_changed', 'agent_subscriptions'],
    ['payment_methods', 'payment_method_created', 'payment_accounts'],
    ['workflow_runs', 'workflow_action:tickets.create', 'workflow_log'],
    ['workflow_runs', 'workflow_run_start', 'workflow_log'],
    ['project_tasks', 'co_managed_task_assignment', 'shared_work'],
  ])('holds back %s %s', (table, operation, group) => {
    expect(decideAuditEntry(entry(table, operation, { a: 1 }, { b: 2 }))).toEqual({ carried: false, group });
    expect(withheldAuditGroup(table, operation)).toEqual({ group, known: true });
  });

  it('holds back what nobody decided about', () => {
    expect(decideAuditEntry(entry('invoices', 'invoice_shredded', { status: 'x' }))).toEqual({ carried: false, group: 'other' });
    expect(withheldAuditGroup('invoices', 'invoice_shredded')).toEqual({ group: 'other', known: false });
  });

  it('lists no operation twice and no field named like a secret', () => {
    const pairs = CARRIED_AUDIT_OPERATIONS.map(({ table, operation }) => `${table} ${operation}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    const fields = CARRIED_AUDIT_OPERATIONS.flatMap(({ changes = [], details = [], actions = {} }) =>
      [...changes, ...details, ...Object.values(actions).flatMap(action => [...action.changes ?? [], ...action.details ?? []])]);
    expect(fields.filter(field => /password|secret|token|api_?key|authorization|private_?key|otp|seed/i.test(field))).toEqual([]);
  });
});

describe('what an export says about the entries it held back', () => {
  const translate = ((_key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name]))) as never;

  it('names each group in words, with its number, largest first', () => {
    const counts = new Map([['credential_vault', 2], ['sign_in', 5], ['workflow_log', 9], ['other', 0]] as const);
    const secret = withheldGroupList(counts as never, 'secret');
    expect(secret).toMatchObject({ count: 7, fields: 'sign_in:5,credential_vault:2' });
    expect(parseWithheldGroups(secret.fields)).toEqual([{ group: 'sign_in', count: 5 }, { group: 'credential_vault', count: 2 }]);
    expect(withheldGroupList(counts as never, 'deferred')).toMatchObject({ count: 9, fields: 'workflow_log:9' });
    expect(exportExclusionDetailMessage({ reason: 'secret', detail: 'server prose', code: 'AUDIT_SECURITY_WITHHELD', entity: 'audit_entries', count: secret.count, fields: secret.fields }, translate))
      .toBe('Audit log entries left out for security, which are never exported (7): passwords, sign-in and mobile devices (5); credential vault access and changes (2).');
  });

  it('keeps the producer\'s sentence when it names no group this version knows', () => {
    expect(exportExclusionDetailMessage({ reason: 'secret', detail: 'server prose', code: 'AUDIT_SECURITY_WITHHELD', entity: 'audit_entries', count: 3, fields: 'later:3' }, translate)).toContain('server prose');
    expect(parseWithheldGroups(undefined)).toEqual([]);
    expect(Object.keys(WITHHELD_AUDIT_GROUPS)).toContain('other');
  });
});
