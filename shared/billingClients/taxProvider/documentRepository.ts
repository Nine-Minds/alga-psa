/**
 * `tax_provider_documents`: one row per invoice, the state of its document at
 * the provider. Rows go with the invoice (ON DELETE CASCADE), so anything that
 * must outlive it belongs on the queued operation instead.
 *
 * `inputVersion` counts the invoice's inputs. Every write of an outcome names
 * the version it was computed from and is dropped if the invoice has moved on.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

const TABLE = 'tax_provider_documents';

/** Fixed by the table's check constraints. */
export type TaxProviderDocumentStatus = 'pending' | 'calculated' | 'failed' | 'committed' | 'voided';
export type TaxProviderTaxDateSource = 'original_invoice' | 'credit_note';

export interface TaxProviderDocument {
  tenant: string;
  invoiceId: string;
  provider: string;
  documentCode: string;
  status: TaxProviderDocumentStatus;
  inputVersion: number;
  lastError: string | null;
  totalAmount: number | null;
  taxableAmount: number | null;
  taxAmount: number | null;
  taxDate: string | null;
  taxDateSource: TaxProviderTaxDateSource | null;
  originalDocumentCode: string | null;
  calculatedAt: Date | null;
  committedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** bigint columns arrive as strings. */
function minorUnits(value: string | number | null): number | null {
  if (value === null) return null;
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) throw new Error(`Tax provider amount out of range: ${value}`);
  return amount;
}

function toDocument(row: any): TaxProviderDocument {
  return {
    tenant: row.tenant,
    invoiceId: row.invoice_id,
    provider: row.provider,
    documentCode: row.document_code,
    status: row.status,
    inputVersion: row.input_version,
    lastError: row.last_error,
    totalAmount: minorUnits(row.total_amount),
    taxableAmount: minorUnits(row.taxable_amount),
    taxAmount: minorUnits(row.tax_amount),
    taxDate: row.tax_date ?? null,
    taxDateSource: row.tax_date_source ?? null,
    originalDocumentCode: row.original_document_code ?? null,
    calculatedAt: row.calculated_at,
    committedAt: row.committed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getTaxProviderDocument(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<TaxProviderDocument | null> {
  const row = await tenantDb(knex, tenant).table(TABLE).where({ invoice_id: invoiceId }).first();
  return row ? toDocument(row) : null;
}

/**
 * Records that the invoice's inputs changed: creates the document at version 1,
 * or bumps the version, and marks it pending. Totals from the previous version
 * are cleared so they cannot be read as this one's.
 */
export async function markTaxProviderDocumentPending(
  knex: Knex | Knex.Transaction,
  tenant: string,
  input: { invoiceId: string; provider: string; documentCode: string },
): Promise<TaxProviderDocument> {
  const reset = {
    provider: input.provider,
    document_code: input.documentCode,
    status: 'pending',
    last_error: null,
    total_amount: null,
    taxable_amount: null,
    tax_amount: null,
    tax_date: null,
    tax_date_source: null,
    original_document_code: null,
    calculated_at: null,
    // Bound, not now(): Citus rejects non-IMMUTABLE functions in DO UPDATE SET on distributed tables.
    updated_at: new Date(),
  };
  const [row] = await tenantDb(knex, tenant)
    .table(TABLE)
    .insert({ tenant, invoice_id: input.invoiceId, ...reset })
    .onConflict(['tenant', 'invoice_id'])
    .merge({ ...reset, input_version: knex.raw('??.input_version + 1', [TABLE]) })
    .returning('*');
  return toDocument(row);
}

/**
 * Records a credit note's refund document identity and tax-date provenance when
 * queueing `refund`. Preserves an existing row's `input_version` and `status`
 * (e.g. a calculated negative draft), or creates one at version 1 (`pending`)
 * for credit notes finalized without a prior draft calculation.
 */
export async function prepareTaxProviderRefundDocument(
  knex: Knex | Knex.Transaction,
  tenant: string,
  input: {
    invoiceId: string;
    provider: string;
    documentCode: string;
    taxDate: string;
    taxDateSource: TaxProviderTaxDateSource;
    originalDocumentCode: string | null;
  },
): Promise<TaxProviderDocument> {
  const refundFields = {
    provider: input.provider,
    document_code: input.documentCode,
    tax_date: input.taxDate,
    tax_date_source: input.taxDateSource,
    original_document_code: input.originalDocumentCode,
    // Bound, not now(): Citus rejects non-IMMUTABLE functions in DO UPDATE SET on distributed tables.
    updated_at: new Date(),
  };
  const [row] = await tenantDb(knex, tenant)
    .table(TABLE)
    .insert({
      tenant,
      invoice_id: input.invoiceId,
      status: 'pending',
      input_version: 1,
      ...refundFields,
    })
    .onConflict(['tenant', 'invoice_id'])
    .merge(refundFields)
    .returning('*');
  return toDocument(row);
}

/**
 * Applies a calculation to the version it was computed from. Returns false, and
 * changes nothing, when that version is stale or the document is already
 * committed or voided.
 */
export async function recordTaxProviderCalculation(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  inputVersion: number,
  totals: { totalAmount: number; taxableAmount: number; taxAmount: number },
): Promise<boolean> {
  const updated = await tenantDb(knex, tenant)
    .table(TABLE)
    .where({ invoice_id: invoiceId, input_version: inputVersion })
    .whereIn('status', ['pending', 'failed', 'calculated'])
    .update({
      status: 'calculated',
      total_amount: totals.totalAmount,
      taxable_amount: totals.taxableAmount,
      tax_amount: totals.taxAmount,
      last_error: null,
      calculated_at: knex.fn.now(),
      updated_at: knex.fn.now(),
    });
  return updated > 0;
}

/**
 * Moves a document from one of the `from` statuses to `to`. Returns false, and
 * changes nothing, when the document is in another status or, if given, at
 * another input version. `committed` stamps the committed time; `pending` and
 * `calculated` (a reopen) clear it, while `voided` keeps it as history.
 */
export async function transitionTaxProviderDocument(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  change: {
    from: readonly TaxProviderDocumentStatus[];
    to: TaxProviderDocumentStatus;
    inputVersion?: number;
    lastError?: string | null;
  },
): Promise<boolean> {
  const query = tenantDb(knex, tenant)
    .table(TABLE)
    .where({ invoice_id: invoiceId })
    .whereIn('status', [...change.from]);
  if (change.inputVersion !== undefined) query.where({ input_version: change.inputVersion });

  const values: Record<string, unknown> = {
    status: change.to,
    last_error: change.lastError ?? null,
    updated_at: knex.fn.now(),
  };
  if (change.to === 'committed') values.committed_at = knex.fn.now();
  if (change.to === 'pending' || change.to === 'calculated') values.committed_at = null;

  return (await query.update(values)) > 0;
}

/**
 * Records a committed refund outcome from the provider. Transitions only from
 * `pending`, `calculated`, or `failed` to `committed` (and only when
 * `inputVersion` matches, if supplied), so repeats and stale versions do not
 * overwrite a committed or newer document.
 */
export async function recordTaxProviderRefund(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  refund: {
    documentCode: string;
    inputVersion?: number;
    totalAmount: number;
    taxableAmount: number;
    taxAmount: number;
    taxDate: string;
    taxDateSource: TaxProviderTaxDateSource;
    originalDocumentCode: string | null;
  },
): Promise<boolean> {
  const query = tenantDb(knex, tenant)
    .table(TABLE)
    .where({ invoice_id: invoiceId })
    .whereIn('status', ['pending', 'calculated', 'failed']);
  if (refund.inputVersion !== undefined) query.where({ input_version: refund.inputVersion });

  const updated = await query.update({
    document_code: refund.documentCode,
    status: 'committed',
    total_amount: refund.totalAmount,
    taxable_amount: refund.taxableAmount,
    tax_amount: refund.taxAmount,
    tax_date: refund.taxDate,
    tax_date_source: refund.taxDateSource,
    original_document_code: refund.originalDocumentCode,
    last_error: null,
    committed_at: knex.fn.now(),
    updated_at: knex.fn.now(),
  });
  return updated > 0;
}
