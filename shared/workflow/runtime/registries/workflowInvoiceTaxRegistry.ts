/**
 * Lets a workflow action that saves a tax provider invoice ask for its tax once
 * the run's transaction commits. `shared` cannot import billing, so a process
 * that has it registers the calculator at startup. Elsewhere the queued
 * `calculate` operation does the work.
 */
import { registerAfterCommitWithConnection } from '@alga-psa/db';
import type { Knex } from 'knex';

export type WorkflowInvoiceTaxCalculator = (knex: Knex, tenant: string, invoiceId: string) => Promise<void>;

// On globalThis because a bundler may load this module more than once.
const KEY = Symbol.for('alga.workflow.invoiceTaxCalculator');
const holder = globalThis as typeof globalThis & { [KEY]?: WorkflowInvoiceTaxCalculator };

export function registerWorkflowInvoiceTaxCalculator(calculator: WorkflowInvoiceTaxCalculator | undefined): void {
  holder[KEY] = calculator;
}

/** `trx` must be owned by an `@alga-psa/db` frame, which `withTenantTransaction` is. */
export function calculateWorkflowInvoiceTaxAfterCommit(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
): void {
  registerAfterCommitWithConnection(trx, async (knex) => {
    await holder[KEY]?.(knex, tenant, invoiceId);
  }, `WORKFLOW_INVOICE_TAX invoice=${invoiceId}`);
}
