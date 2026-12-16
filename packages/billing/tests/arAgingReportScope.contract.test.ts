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
  /**
   * One gate, the catalog's `ar-aging` entry: internal-only, the product, the plan floor and
   * `reports:read` + `billing:read` — the same entry the hub lists the report from, so a reader who
   * can see it in the list is exactly the reader the action will answer.
   */
  it('gates on its catalog entry rather than a guard of its own', () => {
    expect(source).toContain("assertReportAccess(user as IUserWithRoles, tenant, 'ar-aging', knex)");
    expect(source).not.toContain('assertCanReadArAgingReport');
    expect(source).not.toContain('resolveTenantTier');
  });

  it('narrows the invoice query to the reader\'s clients', () => {
    expect(source).toContain('clientScopedTenantDb(knex, tenant, user, {');
    expect(source).toContain("reportId: 'billing.ar_aging'");
    expect(source).toContain("scopedDb.table('invoices as i')");
    // Payments are read keyed by the invoice ids the narrowed query admitted.
    expect(source).toContain("whereIn('invoice_id', invoiceIds.slice(index, index + CHUNK))");
  });

  it('reads the canonical definition of an outstanding receivable', () => {
    // "Finalized" is stamped OR no longer a draft, through the one shared
    // helper. `finalized_at IS NOT NULL` on its own dropped every invoice
    // finalized by a path that never stamped the column, which is how this
    // report reported nothing owed for a client with three unpaid bills.
    expect(source).toContain("whereInvoiceIsFinalized(query, 'i')");
    expect(source).not.toContain("whereNotNull('i.finalized_at')");
    expect(source).toContain("this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false)");
    // A voided invoice keeps finalized_at and its gross total, so the net-of-
    // payments formula alone would dun the customer for it.
    expect(source).toContain("whereInvoiceIsReceivable(this, 'i').orWhereExists(laterVoid)");
    // Payments are summed with NO status filter. A refund or a reversal is a
    // negative row stamped 'refunded' / 'reversed' beside the original
    // 'completed' one, so filtering to 'completed' keeps refunded money as paid
    // and drops the invoice off the report the refund put back on it.
    expect(source).not.toMatch(/where\(\s*'status'/);
    // The as-of cut is on the day the invoice became a receivable: finalized
    // when stamped, invoice_date (NOT NULL) otherwise, so an unstamped
    // finalized invoice is aged rather than dropped by a NULL comparison.
    expect(source).toContain(
      '`${invoiceReceivableSinceSql(\'i\')} < ((?::date + 1)::timestamp AT TIME ZONE ?)`');
    expect(source).toContain('payment_date < ((?::date + 1)::timestamp AT TIME ZONE ?)');
    // The due date is read as the calendar day it is, not as a driver-parsed Date.
    expect(source).toContain("to_char(i.due_date AT TIME ZONE ?, 'YYYY-MM-DD') as due_date");
    // Buckets and per-currency sections come from the one shared pure ager.
    expect(source).toContain('buildArAgingSections(invoices, Date.parse(`${asOf}T00:00:00Z`))');
  });

  it('never reports on a future as-of date', () => {
    expect(source).toContain('parsed.data.asOf && parsed.data.asOf <= today ? parsed.data.asOf : today');
  });
});
