/**
 * `tax_provider_operations`: the outbound queue. Rows carry their own provider
 * and document code and have no foreign key to the invoice, so a queued void
 * survives the invoice being deleted. Operations for one invoice are ordered by
 * `sequenceNumber`.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

const TABLE = 'tax_provider_operations';

/** Fixed by the table's check constraint. */
export type TaxProviderOperationType = 'calculate' | 'commit' | 'reopen' | 'void' | 'refund';

/** The database has no check on status; this is the vocabulary. */
export const TAX_PROVIDER_OPERATION_STATUS = {
  /** Waiting to run, including waiting for `nextAttemptAt` after a failure. */
  pending: 'pending',
  /** Claimed by a worker. */
  running: 'running',
  /** Finished. Final. */
  succeeded: 'succeeded',
  /** Stopped until a person acts. */
  needsAttention: 'needs_attention',
  /** Will never run. Final. */
  cancelled: 'cancelled',
} as const;

export type TaxProviderOperationStatus =
  (typeof TAX_PROVIDER_OPERATION_STATUS)[keyof typeof TAX_PROVIDER_OPERATION_STATUS];

export const TAX_PROVIDER_OPERATION_TRANSITIONS: Readonly<
  Record<TaxProviderOperationStatus, readonly TaxProviderOperationStatus[]>
> = {
  pending: ['running', 'cancelled'],
  // Back to pending to retry, or to reclaim from a worker that died.
  running: ['succeeded', 'pending', 'needs_attention'],
  needs_attention: ['pending', 'cancelled'],
  succeeded: [],
  cancelled: [],
};

export interface TaxProviderOperation {
  tenant: string;
  operationId: string;
  invoiceId: string;
  provider: string;
  documentCode: string;
  operation: TaxProviderOperationType;
  sequenceNumber: number;
  status: TaxProviderOperationStatus;
  /** Counts claims. */
  attempts: number;
  nextAttemptAt: Date;
  lastError: string | null;
  payload: unknown;
  createdAt: Date;
  updatedAt: Date;
}

function toOperation(row: any): TaxProviderOperation {
  return {
    tenant: row.tenant,
    operationId: row.operation_id,
    invoiceId: row.invoice_id,
    provider: row.provider,
    documentCode: row.document_code,
    operation: row.operation,
    sequenceNumber: row.sequence_number,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    payload: row.payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Queues an operation as the next one for its invoice, inside the caller's
 * transaction so it commits or rolls back with the invoice change.
 *
 * A transaction-level advisory lock serializes enqueues for one invoice until
 * the caller commits, so numbers never collide (a unique violation would abort
 * the caller's transaction). This relies on READ COMMITTED, the default: the
 * read after the lock must see what the previous holder committed. A caller
 * queuing for several invoices should take them in a stable order.
 */
export async function enqueueTaxProviderOperation(
  trx: Knex.Transaction,
  tenant: string,
  input: {
    invoiceId: string;
    provider: string;
    documentCode: string;
    operation: TaxProviderOperationType;
    payload?: Record<string, unknown> | null;
  },
): Promise<TaxProviderOperation> {
  if (!trx.isTransaction) throw new Error('enqueueTaxProviderOperation requires a transaction');
  const db = tenantDb(trx, tenant);

  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `${TABLE}:${tenant}:${input.invoiceId}`,
  ]);
  const last = await db.table(TABLE)
    .where({ invoice_id: input.invoiceId })
    .max('sequence_number as sequence_number')
    .first();

  const [row] = await db.table(TABLE)
    .insert({
      tenant,
      invoice_id: input.invoiceId,
      provider: input.provider,
      document_code: input.documentCode,
      operation: input.operation,
      sequence_number: Number(last?.sequence_number ?? 0) + 1,
      status: TAX_PROVIDER_OPERATION_STATUS.pending,
      payload: input.payload == null ? null : JSON.stringify(input.payload),
    })
    .returning('*');
  return toOperation(row);
}

export async function getTaxProviderOperation(
  knex: Knex | Knex.Transaction,
  tenant: string,
  operationId: string,
): Promise<TaxProviderOperation | null> {
  const row = await tenantDb(knex, tenant).table(TABLE).where({ operation_id: operationId }).first();
  return row ? toOperation(row) : null;
}

/** An invoice's operations in the order they must run. */
export async function listTaxProviderOperationsForInvoice(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<TaxProviderOperation[]> {
  const rows = await tenantDb(knex, tenant)
    .table(TABLE)
    .where({ invoice_id: invoiceId })
    .orderBy('sequence_number', 'asc');
  return rows.map(toOperation);
}

export type TaxProviderOperationTransition = {
  lastError?: string | null;
  nextAttemptAt?: Date;
} & (
  | { from: 'pending'; to: 'running' | 'cancelled' }
  // `attempts` is the value returned by the claim. It stops a worker whose
  // operation was reclaimed from finishing someone else's run.
  | { from: 'running'; to: 'succeeded' | 'pending' | 'needs_attention'; attempts: number }
  | { from: 'needs_attention'; to: 'pending' | 'cancelled' }
);

/**
 * Changes status only if the operation is still in `from`. Returns the updated
 * row, or null when the change did not apply. Claiming (`pending` to `running`)
 * counts an attempt, and only one of two concurrent claims gets the row.
 */
export async function transitionTaxProviderOperation(
  knex: Knex | Knex.Transaction,
  tenant: string,
  operationId: string,
  change: TaxProviderOperationTransition,
): Promise<TaxProviderOperation | null> {
  if (!TAX_PROVIDER_OPERATION_TRANSITIONS[change.from].includes(change.to)) {
    throw new Error(`Tax provider operations cannot go from ${change.from} to ${change.to}`);
  }
  const query = tenantDb(knex, tenant)
    .table(TABLE)
    .where({ operation_id: operationId, status: change.from });
  if (change.from === 'running') query.where({ attempts: change.attempts });

  const values: Record<string, unknown> = { status: change.to, updated_at: knex.fn.now() };
  if (change.to === 'running') values.attempts = knex.raw('attempts + 1');
  if (change.lastError !== undefined) values.last_error = change.lastError;
  if (change.nextAttemptAt !== undefined) values.next_attempt_at = change.nextAttemptAt;

  const [row] = await query.update(values).returning('*');
  return row ? toOperation(row) : null;
}

/**
 * Cancels an invoice's operations that are not running or finished (waiting or
 * stopped for a person), and returns them. A running one is left alone because
 * the provider may already have done its work.
 */
export async function cancelTaxProviderOperationsForInvoice(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<TaxProviderOperation[]> {
  const rows = await tenantDb(knex, tenant)
    .table(TABLE)
    .where({ invoice_id: invoiceId })
    .whereIn('status', [TAX_PROVIDER_OPERATION_STATUS.pending, TAX_PROVIDER_OPERATION_STATUS.needsAttention])
    .update({ status: TAX_PROVIDER_OPERATION_STATUS.cancelled, updated_at: knex.fn.now() })
    .returning('*');
  return rows.map(toOperation).sort((a, b) => a.sequenceNumber - b.sequenceNumber);
}
