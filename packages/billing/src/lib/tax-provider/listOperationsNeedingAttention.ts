/**
 * The failed tax provider operations a person should look at, for one tenant.
 * A plain server function: callers do their own permission checks.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import {
  TAX_PROVIDER_OPERATION_STATUS,
  type TaxProviderOperationType,
} from '../../repositories/taxProviderOperationRepository';

/** Failed tries after which an operation that is still retrying is listed too: about 30 minutes. */
export const TAX_PROVIDER_STALLED_AFTER_ATTEMPTS = 8;

export interface TaxProviderOperationNeedingAttention {
  operationId: string;
  operation: TaxProviderOperationType;
  /** `stopped` waits for a person; `retrying` keeps failing but will still be tried. */
  state: 'stopped' | 'retrying';
  provider: string;
  documentCode: string;
  invoiceId: string;
  /** Null when the invoice has been deleted. */
  invoiceNumber: string | null;
  clientId: string | null;
  clientName: string | null;
  attempts: number;
  lastError: string | null;
  /** When the next try is due; null when stopped. */
  nextAttemptAt: Date | null;
  /** Later operations of the same invoice waiting behind this one. */
  waitingBehind: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Oldest first. */
export async function listTaxProviderOperationsNeedingAttention(
  knex: Knex | Knex.Transaction,
  tenant: string,
  options: { limit?: number; offset?: number } = {},
): Promise<TaxProviderOperationNeedingAttention[]> {
  const db = tenantDb(knex, tenant);
  const query = db.table('tax_provider_operations as op');
  db.tenantJoin(query, 'invoices as i', 'op.invoice_id', 'i.invoice_id', { type: 'left' });
  db.tenantJoin(query, 'clients as c', 'i.client_id', 'c.client_id', { type: 'left', rootTenantColumn: 'i.tenant' });

  const rows = await query
    .select(
      'op.operation_id', 'op.operation', 'op.status', 'op.provider', 'op.document_code', 'op.invoice_id',
      'op.sequence_number', 'op.attempts', 'op.last_error', 'op.next_attempt_at', 'op.created_at', 'op.updated_at',
      'i.invoice_number', 'c.client_id', 'c.client_name',
    )
    .where((where) => where
      .where('op.status', TAX_PROVIDER_OPERATION_STATUS.needsAttention)
      // A retry in progress is `running`, and must not drop out of the list meanwhile.
      .orWhere((stalled) => stalled
        .whereIn('op.status', [TAX_PROVIDER_OPERATION_STATUS.pending, TAX_PROVIDER_OPERATION_STATUS.running])
        .where('op.attempts', '>=', TAX_PROVIDER_STALLED_AFTER_ATTEMPTS)
        .whereNotNull('op.last_error')))
    .orderBy([{ column: 'op.created_at' }, { column: 'op.operation_id' }])
    .limit(options.limit ?? 100)
    .offset(options.offset ?? 0);
  if (!rows.length) return [];

  const queued: Array<{ invoice_id: string; sequence_number: number }> = await db.table('tax_provider_operations')
    .whereIn('invoice_id', rows.map((row) => row.invoice_id))
    .whereNotIn('status', [TAX_PROVIDER_OPERATION_STATUS.succeeded, TAX_PROVIDER_OPERATION_STATUS.cancelled])
    .select('invoice_id', 'sequence_number');

  return rows.map((row) => {
    const stopped = row.status === TAX_PROVIDER_OPERATION_STATUS.needsAttention;
    return {
      operationId: row.operation_id,
      operation: row.operation,
      state: stopped ? 'stopped' : 'retrying',
      provider: row.provider,
      documentCode: row.document_code,
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number ?? null,
      clientId: row.client_id ?? null,
      clientName: row.client_name ?? null,
      attempts: row.attempts,
      lastError: row.last_error,
      nextAttemptAt: stopped ? null : row.next_attempt_at,
      waitingBehind: queued.filter((other) =>
        other.invoice_id === row.invoice_id && other.sequence_number > row.sequence_number).length,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}
