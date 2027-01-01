import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { writeInvoiceAudit } from '@alga-psa/db';

/** What may never be in a package or a CSV bundle: one text per place a secret can sit in. */
export const AUDIT_SECRETS = {
  credential: 'router-admin-login-4be1', reset: 'reset-digest-9c02', token: 'scim-bearer-77af', signIn: 'someone.tried@example.invalid', address: '203.0.113.77',
  insideCarried: 'nested-access-value-51d3', heldWorkflow: 'ticket-opened-by-workflow-8e6f', unreviewed: 'provider-answer-2a90',
} as const;

export type AuditLogIds = Record<'client' | 'contract' | 'assignment' | 'invoice' | 'deletedInvoice' | 'deletedUser' | 'deletedClient' | 'run' | 'quote', string>;

/**
 * An audit log with an entry of each kind that matters to a transfer: records and people that are there and that
 * are gone, changes a workflow made, and what has to stay. `withheld` is what an export has to say it held back.
 */
export async function seedAuditLog(db: Knex, { tenant, user }: { tenant: string; user: string }) {
  const id: AuditLogIds = { client: randomUUID(), contract: randomUUID(), assignment: randomUUID(), invoice: randomUUID(), deletedInvoice: randomUUID(),
    deletedUser: randomUUID(), deletedClient: randomUUID(), run: randomUUID(), quote: randomUUID() };
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  await put('clients', { client_id: id.client, client_name: 'Harbor Dental', default_currency_code: 'USD' });
  await put('contracts', { contract_id: id.contract, contract_name: 'Care', currency_code: 'USD', owner_client_id: id.client });
  await put('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: id.client, start_date: '2026-01-01', is_active: true });
  await put('invoices', { invoice_id: id.invoice, invoice_number: 'INV-1', client_id: id.client, client_contract_id: id.assignment, invoice_date: '2026-10-01', due_date: '2026-11-01',
    subtotal: 100, tax: 0, total_amount: 100, status: 'sent', currency_code: 'USD', finalized_at: '2026-10-01T09:00:00Z' });

  let minute = 0;
  const log = (table_name: string, operation: string, record_id: string, changed_data: object, details: object, user_id: string | null = user) => put('audit_logs', { audit_id: randomUUID(),
    // Microseconds, which a JavaScript date would lose.
    timestamp: `2026-10-02T09:${String(minute++).padStart(2, '0')}:00.123456Z`, table_name, operation, record_id, user_id, changed_data: JSON.stringify(changed_data), details: JSON.stringify(details) });

  const draft = { status: 'draft', finalized_at: null }, sent = { status: 'sent', finalized_at: '2026-10-01T09:00:00.000Z' };
  // As the product writes them.
  await db.transaction(async trx => {
    await writeInvoiceAudit(trx, tenant, 'invoice_finalized', { invoiceId: id.invoice, userId: user, invoiceNumber: 'INV-1', before: draft, after: sent });
    await writeInvoiceAudit(trx, tenant, 'invoice_deleted', { invoiceId: id.deletedInvoice, userId: user, invoiceNumber: 'INV-0', before: draft, after: { status: null, finalized_at: null } });
  });
  await log('invoices', 'invoice_unfinalized', id.invoice, draft, { tenant, invoiceNumber: 'INV-1', before: { ...sent, access_token: AUDIT_SECRETS.insideCarried }, after: draft }, id.deletedUser);
  await log('client_contracts', 'contract_auto_renewal_extension', id.assignment, { end_date: '2027-12-31' }, { actor: 'system', client_contract_id: id.assignment, term_months: 12 }, null);
  await log('clients', 'UPDATE', id.client, { is_tax_exempt: true }, { action: 'TAX_EXEMPT_STATUS_CHANGE', client_id: id.client, previous_status: false, new_status: true });
  await log('workflow_runs', 'workflow_action:clients.delete', id.run, { client_id: id.deletedClient, deleted: true }, { action_id: 'clients.delete', client_id: id.deletedClient }, null);
  await log('workflow_runs', 'workflow_action:crm.convert_quote', id.run, { quote_id: id.quote, target: 'contract', contract_id: id.contract, invoice_id: null }, { action_id: 'crm.convert_quote', quote_id: id.quote }, null);
  await log('accounting_integrations', 'accounting_export_executed', 'xero', {}, { integration: 'xero', deliveredLines: 3, failedDocuments: 1, error: AUDIT_SECRETS.unreviewed });

  await log('credentials', 'credential_reveal', randomUUID(), {}, { username: AUDIT_SECRETS.credential });
  await log('credentials', 'credential_updated', randomUUID(), { username: AUDIT_SECRETS.credential }, {});
  await log('users', 'PASSWORD_RESET', user, { reset: AUDIT_SECRETS.reset }, {});
  await log('scim_connections', 'scim_token_rotated', randomUUID(), {}, { hint: AUDIT_SECRETS.token });
  await log('audit_log', 'auth_failed', 'unknown', {}, { email: AUDIT_SECRETS.signIn, ip: AUDIT_SECRETS.address }, null);
  await log('workflow_runs', 'workflow_action:tickets.create', id.run, { title: AUDIT_SECRETS.heldWorkflow }, { action_id: 'tickets.create' }, null);
  await log('invoices', 'an_operation_nobody_reviewed', id.invoice, { note: AUDIT_SECRETS.unreviewed }, {});
  return { id, carried: 8, withheld: {
    security: { count: 5, fields: 'credential_vault:2,sign_in:2,connection_secrets:1' }, other: { count: 2, fields: 'other:1,workflow_log:1' }, details: { count: 2 },
  } };
}
