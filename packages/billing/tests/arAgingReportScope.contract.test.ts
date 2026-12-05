import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../src/actions/arAgingReportActions.ts'), 'utf8');

/**
 * The AR aging report's access and scope contract.
 *
 * Asserted in source because both properties are cheap to lose and dear to
 * discover: a receivables report that stops narrowing shows one client's
 * ledger to a reader restricted to another, and a report that drops the
 * finalized / non-prepayment / net-of-payments definition starts chasing money
 * that was already paid.
 */
describe('AR aging report access and scope contract', () => {
  it('gates on an internal user holding reports:read and billing:read, plus the tier floor', () => {
    expect(source).toContain("if (user.user_type !== 'internal')");
    expect(source).toContain("hasPermission(user, 'reports', 'read', knex)");
    expect(source).toContain("hasPermission(user, 'billing', 'read', knex)");
    expect(source).toContain("tierAtLeast(await resolveTenantTier(tenant), 'pro')");
    expect(source).toContain('await assertCanReadArAgingReport(user, tenant, knex)');
  });

  it('narrows the invoice query to the reader\'s clients', () => {
    expect(source).toContain('clientScopedTenantDb(knex, tenant, user, {');
    expect(source).toContain("reportId: 'billing.ar_aging'");
    expect(source).toContain("scopedDb.table('invoices as i')");
    // Payments are read keyed by the invoice ids the narrowed query admitted.
    expect(source).toContain("whereIn('invoice_id', invoiceIds.slice(index, index + CHUNK))");
  });

  it('reads the canonical definition of an outstanding receivable', () => {
    expect(source).toContain("whereNotNull('i.finalized_at')");
    expect(source).toContain("this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false)");
    // A voided invoice keeps finalized_at and its gross total, so the net-of-
    // payments formula alone would dun the customer for it.
    expect(source).toContain("whereInvoiceIsReceivable(query, 'i')");
    // Payments are summed with NO status filter. A refund or a reversal is a
    // negative row stamped 'refunded' / 'reversed' beside the original
    // 'completed' one, so filtering to 'completed' keeps refunded money as paid
    // and drops the invoice off the report the refund put back on it.
    expect(source).not.toMatch(/where\(\s*'status'/);
    expect(source).toContain('i.finalized_at < ((?::date + 1)::timestamp AT TIME ZONE ?)');
    expect(source).toContain('payment_date < ((?::date + 1)::timestamp AT TIME ZONE ?)');
    // The due date is read as the calendar day it is, not as a driver-parsed Date.
    expect(source).toContain("to_char(i.due_date, 'YYYY-MM-DD') as due_date");
    // Buckets and per-currency sections come from the one shared pure ager.
    expect(source).toContain('buildArAgingSections(invoices, Date.parse(`${asOf}T00:00:00Z`))');
  });

  it('never reports on a future as-of date', () => {
    expect(source).toContain('parsed.data.asOf && parsed.data.asOf <= today ? parsed.data.asOf : today');
  });
});
