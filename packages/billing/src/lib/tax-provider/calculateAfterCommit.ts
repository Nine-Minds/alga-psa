/**
 * The after-commit step of every save of a tax provider draft (PRD §3.4 step 2).
 * The queued `calculate` operation covers whatever this does not finish.
 *
 * Every caller of `calculateAndDistributeTax`, directly or through another
 * function, has to end up here: `taxAfterCommit.static.test.ts` checks it.
 */
import type { Knex } from 'knex';
import { registerAfterCommitWithConnection, tenantDb, withTransaction } from '@alga-psa/db';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import type { InvoiceTaxCalculationResult } from './calculateInvoiceTaxNow';

/**
 * How long a save waits for the provider. Month-end runs save invoices one after
 * another, so this is well under AvataxClient's 20 seconds. A later answer is
 * still written back if the draft has not changed.
 */
export const TAX_PROVIDER_IMMEDIATE_TIMEOUT_MS = 5_000;

export type TaxAfterCommitResult = InvoiceTaxCalculationResult | { status: 'timed_out' };

// Root transaction -> invoices its commit hooks have already attempted.
const attemptedByTransaction = new WeakMap<object, Set<string>>();

/**
 * With a root connection the save has committed: calculate now. With a
 * transaction, calculate when its owner commits; that owner must be an
 * `@alga-psa/db` frame (`withTransaction`), as a raw `knex.transaction` drops
 * the hook.
 *
 * Never throws: the save it follows has succeeded or is about to. Returns null
 * when nothing was attempted here (deferred, or not a provider invoice).
 */
export async function calculateTaxAfterCommit(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<TaxAfterCommitResult | null> {
  try {
    if ((knexOrTrx as Knex.Transaction).isTransaction) {
      deferUntilCommit(knexOrTrx as Knex.Transaction, tenant, invoiceId);
      return null;
    }
    return await withTimeLimit(attempt(knexOrTrx as Knex, tenant, invoiceId));
  } catch (error) {
    console.warn(`[calculateTaxAfterCommit] Invoice ${invoiceId} is left to the queue`, error);
    return {
      status: 'failed',
      kind: 'retryable',
      reason: 'unavailable',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The caller's result as it stands after an attempt; unchanged when there was none. */
export async function rereadAfterTaxAttempt<T>(
  attempted: TaxAfterCommitResult | null,
  current: T,
  read: () => Promise<T>,
): Promise<T> {
  if (!attempted) return current;
  try {
    return await read();
  } catch (error) {
    console.warn('[calculateTaxAfterCommit] Could not re-read the saved invoice', error);
    return current;
  }
}

/**
 * For a caller whose inner transaction frame already deferred the attempt and
 * flushed it, and so has no result to go by.
 */
export async function rereadProviderInvoice<T>(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  current: T,
  read: () => Promise<T>,
): Promise<T> {
  try {
    const invoice = await tenantDb(knex, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .first('tax_provider', 'tax_source');
    return isTaxProviderInvoice(invoice) ? await read() : current;
  } catch (error) {
    console.warn('[calculateTaxAfterCommit] Could not re-read the saved invoice', error);
    return current;
  }
}

/** One attempt per invoice per commit, however often the transaction recalculated it. */
function deferUntilCommit(trx: Knex.Transaction, tenant: string, invoiceId: string): void {
  let root: any = trx;
  while (root.parentTransaction) root = root.parentTransaction;
  // Registered every time, deduplicated when run: a rolled-back savepoint drops
  // its own hooks and must not take a later registration with it.
  registerAfterCommitWithConnection(trx, async (knex) => {
    const attempted = attemptedByTransaction.get(root) ?? new Set<string>();
    attemptedByTransaction.set(root, attempted);
    if (attempted.has(invoiceId)) return;
    attempted.add(invoiceId);
    await calculateTaxAfterCommit(knex, tenant, invoiceId);
  }, `TAX_PROVIDER_CALCULATE invoice=${invoiceId}`);
}

async function attempt(
  knex: Knex,
  tenant: string,
  invoiceId: string,
): Promise<InvoiceTaxCalculationResult | null> {
  const invoice = await tenantDb(knex, tenant).table('invoices')
    .where({ invoice_id: invoiceId })
    .first('tax_provider', 'tax_source');
  if (!isTaxProviderInvoice(invoice)) return null;
  // Loaded on demand: most installations never have a provider invoice.
  const { calculateInvoiceTaxNow } = await import('./calculateInvoiceTaxNow');
  return calculateInvoiceTaxNow(knex, tenant, invoiceId);
}

async function withTimeLimit<T>(work: Promise<T>): Promise<T | { status: 'timed_out' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<{ status: 'timed_out' }>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timed_out' }), TAX_PROVIDER_IMMEDIATE_TIMEOUT_MS);
  });
  // The abandoned attempt may still finish, or fail, after the caller has gone on.
  work.catch((error) => console.warn('[calculateTaxAfterCommit] Late calculation failed', error));
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A transaction whose commit hooks run, for a save that asks for tax from one.
 * Given a transaction it opens a savepoint, as `knex.transaction` does, so a
 * failure still undoes only this save (`withTransaction` would join instead).
 */
export function inCommitHookTransaction<T>(
  knexOrTrx: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  return (knexOrTrx as { isTransaction?: boolean }).isTransaction
    ? knexOrTrx.transaction(work)
    : withTransaction(knexOrTrx, work);
}
