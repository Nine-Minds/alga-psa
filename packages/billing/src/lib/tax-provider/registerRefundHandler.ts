/**
 * The queued `refund` operation for finalized credit notes. Nothing registers
 * on import: the worker calls `registerTaxProviderRefundHandler()` when it starts.
 */
import { tenantDb, withTransaction } from '@alga-psa/db';
import { recordTaxProviderRefund } from '../../repositories/taxProviderDocumentRepository';
import {
  assertTaxProviderAnswerMatches,
  buildTaxProviderLineResultRows,
} from './calculationValidation';
import { TaxProviderError } from './errors';
import { registerTaxProviderOperationHandler, type TaxProviderOperationHandler } from './operationHandlers';
import type { TaxProviderRefundPayload } from './queueRefund';
import { getTaxProvider } from './registry';
import type { TaxProviderRefundInput } from './types';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRefundPayload(
  payload: unknown,
  expectedDocumentCode: string,
): { inputVersion?: number; refundInput: TaxProviderRefundInput } {
  const invalid = (detail: string) =>
    new TaxProviderError(`Queued refund operation payload is invalid: ${detail}.`, {
      reason: 'rejected',
    });

  if (!isObject(payload)) throw invalid('payload is missing');
  const { inputVersion, refundInput } = payload;
  let parsedInputVersion: number | undefined;
  if (inputVersion !== undefined) {
    if (typeof inputVersion !== 'number' || !Number.isSafeInteger(inputVersion)) {
      throw invalid('inputVersion is not an integer');
    }
    parsedInputVersion = inputVersion;
  }
  if (!isObject(refundInput)) throw invalid('refundInput is missing');

  const candidate = refundInput;
  if (typeof candidate.documentCode !== 'string' || !candidate.documentCode) {
    throw invalid('documentCode is missing');
  }
  if (candidate.documentCode !== expectedDocumentCode) {
    throw invalid('documentCode does not match the queued operation');
  }
  if (typeof candidate.currencyCode !== 'string' || !candidate.currencyCode) {
    throw invalid('currencyCode is missing');
  }
  if (typeof candidate.documentDate !== 'string' || !ISO_DAY.test(candidate.documentDate)) {
    throw invalid('documentDate is invalid');
  }
  if (typeof candidate.taxDate !== 'string' || !ISO_DAY.test(candidate.taxDate)) {
    throw invalid('taxDate is invalid');
  }
  if (candidate.taxDateSource !== 'original_invoice' && candidate.taxDateSource !== 'credit_note') {
    throw invalid('taxDateSource is invalid');
  }
  if (candidate.originalDocumentCode !== null && typeof candidate.originalDocumentCode !== 'string') {
    throw invalid('originalDocumentCode is invalid');
  }
  if (!isObject(candidate.customer) || typeof candidate.customer.clientId !== 'string' || typeof candidate.customer.name !== 'string') {
    throw invalid('customer is invalid');
  }
  if (!isObject(candidate.exemption) || typeof candidate.exemption.isExempt !== 'boolean') {
    throw invalid('exemption is invalid');
  }
  if (!Array.isArray(candidate.lines)) {
    throw invalid('lines is missing');
  }

  return {
    inputVersion: parsedInputVersion,
    refundInput: refundInput as unknown as TaxProviderRefundInput,
  };
}

/**
 * Safe to repeat: the provider's `refund` is idempotent, runs outside any DB
 * transaction or lock, and records the committed return outcome on
 * `tax_provider_documents` (plus `tax_provider_line_results` when the credit
 * note and its charges still exist) without touching finalized invoice totals
 * or ledger rows.
 */
export const refundTaxOperationHandler: TaxProviderOperationHandler = async ({ knex, tenant, operation }) => {
  const { inputVersion, refundInput } = parseRefundPayload(operation.payload, operation.documentCode);

  const provider = await getTaxProvider(operation.provider, tenant);
  const calculation = await provider.refund(refundInput);
  assertTaxProviderAnswerMatches(refundInput, calculation);

  await withTransaction(knex, async (trx) => {
    const applied = await recordTaxProviderRefund(trx, tenant, operation.invoiceId, {
      documentCode: refundInput.documentCode,
      ...(inputVersion === undefined ? {} : { inputVersion }),
      totalAmount: calculation.totalAmount,
      taxableAmount: calculation.taxableAmount,
      taxAmount: calculation.taxAmount,
      taxDate: refundInput.taxDate,
      taxDateSource: refundInput.taxDateSource,
      originalDocumentCode: refundInput.originalDocumentCode,
    });
    if (!applied) return;

    const db = tenantDb(trx, tenant);
    const existingCharges: Array<{ item_id: string }> = await db.table('invoice_charges')
      .where({ invoice_id: operation.invoiceId })
      .select('item_id');
    const existingItemIds = new Set(existingCharges.map((row) => row.item_id));

    await db.table('tax_provider_line_results').where({ invoice_id: operation.invoiceId }).del();
    const survivingLines = refundInput.lines.filter((line) => existingItemIds.has(line.itemId));
    const rows = buildTaxProviderLineResultRows(tenant, operation.invoiceId, survivingLines, calculation);
    if (rows.length) {
      await db.table('tax_provider_line_results').insert(rows);
    }
  });
};

/** Returns a function that removes the handler. */
export function registerTaxProviderRefundHandler(): () => void {
  return registerTaxProviderOperationHandler('refund', refundTaxOperationHandler);
}
