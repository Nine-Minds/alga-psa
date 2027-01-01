/**
 * Gets a provider invoice's tax and writes it back, unless the draft has moved
 * on. Callers run it after the transaction that saved the draft has committed;
 * the queued `calculate` operation runs it again if they never get that far.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { isTaxProviderInvoice } from '@alga-psa/shared/billingClients/taxProvider/invoiceTaxPending';
import {
  getTaxProviderDocument,
  recordTaxProviderCalculation,
  transitionTaxProviderDocument,
} from '../../repositories/taxProviderDocumentRepository';
import {
  findInvoiceAccountingMapping,
  findInvoiceExportInProgress,
} from '../../services/accountingSync/invoiceExportGuards';
import { captureDraftInvoiceMarketplaceEvidenceSnapshotBridge } from '../../services/enterpriseMarketplaceBridge';
import { reconcileInvoiceAdjustmentTransaction, recomputeInvoiceHeaderTotals } from '../../services/invoiceService';
import { buildTaxableDocument } from './buildTaxableDocument';
import {
  isTaxProviderError,
  TaxProviderError,
  type TaxProviderFailureKind,
  type TaxProviderFailureReason,
} from './errors';
import { getTaxProvider } from './registry';
import type { TaxProviderCalculation, TaxProviderDocumentInput, TaxProviderLineResult } from './types';

export type InvoiceTaxCalculationResult =
  /** This call wrote the tax. */
  | { status: 'calculated' }
  /** The tax was already current; the provider was not called. */
  | { status: 'current' }
  /** The draft changed, or is gone or no longer calculable, so the answer was dropped. */
  | { status: 'superseded' }
  /** Nothing to calculate: not a provider draft. */
  | { status: 'not_applicable' }
  | {
    status: 'failed';
    kind: TaxProviderFailureKind;
    reason: TaxProviderFailureReason;
    message: string;
    retryAfterMs?: number;
  };

type WriteBackStatus = 'calculated' | 'current' | 'superseded';

/**
 * Provider and calculation failures are returned, never thrown: the caller's
 * invoice is already saved. There is no fallback to Alga's own calculation.
 * Must not run inside a transaction, so no lock is held during the provider call.
 */
export async function calculateInvoiceTaxNow(
  knex: Knex,
  tenant: string,
  invoiceId: string,
): Promise<InvoiceTaxCalculationResult> {
  if ((knex as Knex.Transaction).isTransaction) {
    throw new Error('calculateInvoiceTaxNow must run after the save has committed, not inside a transaction');
  }

  let version: number | undefined;
  try {
    const invoice = await tenantDb(knex, tenant).table('invoices')
      .where({ invoice_id: invoiceId })
      .first('tax_provider', 'tax_source', 'status', 'finalized_at');
    if (!isCalculableDraft(invoice)) return { status: 'not_applicable' };

    // The version is read before the inputs: in the other order an edit between
    // the two reads could be written back as current.
    const document = await getTaxProviderDocument(knex, tenant, invoiceId);
    if (!document || document.provider !== invoice.tax_provider) return { status: 'not_applicable' };
    if (document.status === 'calculated') return { status: 'current' };
    if (document.status !== 'pending' && document.status !== 'failed') return { status: 'not_applicable' };
    version = document.inputVersion;

    const input = await buildTaxableDocument(knex, tenant, invoiceId);
    // The provider stamped on the invoice, whatever the settings say now.
    const provider = await getTaxProvider(invoice.tax_provider, tenant);
    const calculation = await provider.calculate(input).catch((error: unknown) => {
      if (isTaxProviderError(error)) throw error;
      throw new TaxProviderError(messageOf(error), { reason: 'unavailable', ambiguous: true, cause: error });
    });
    assertAnswerMatches(input, calculation);

    const status = await writeBack(knex, tenant, {
      invoiceId,
      provider: invoice.tax_provider,
      version,
      input,
      calculation,
    });
    return { status };
  } catch (error) {
    return recordFailure(knex, tenant, invoiceId, version, asTaxProviderError(error));
  }
}

function isCalculableDraft(invoice: any): boolean {
  return Boolean(invoice)
    && invoice.status === 'draft'
    && !invoice.finalized_at
    && isTaxProviderInvoice(invoice);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Errors from outside the provider. A database error (it carries a code) may
 * well not recur; anything else is bad data that someone has to fix.
 */
function asTaxProviderError(error: unknown): TaxProviderError {
  if (isTaxProviderError(error)) return error;
  const fromDatabase = typeof (error as { code?: unknown } | null)?.code === 'string';
  return new TaxProviderError(messageOf(error), {
    reason: fromDatabase ? 'unavailable' : 'rejected',
    retryable: fromDatabase,
    cause: error,
  });
}

/**
 * Records the failure against the version it belongs to: `failed` when a person
 * must act, otherwise still `pending`. If that version has moved on, the failure
 * is stale.
 */
async function recordFailure(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  version: number | undefined,
  error: TaxProviderError,
): Promise<InvoiceTaxCalculationResult> {
  console.warn(`[calculateInvoiceTaxNow] Invoice ${invoiceId}: ${error.message}`);
  if (version !== undefined) {
    try {
      const recorded = await transitionTaxProviderDocument(knex, tenant, invoiceId, {
        from: ['pending', 'failed'],
        to: error.kind === 'needs_attention' ? 'failed' : 'pending',
        inputVersion: version,
        lastError: error.message,
      });
      if (!recorded) return { status: 'superseded' };
    } catch (recordError) {
      console.error(`[calculateInvoiceTaxNow] Could not record the failure for invoice ${invoiceId}`, recordError);
    }
  }
  return {
    status: 'failed',
    kind: error.kind,
    reason: error.reason,
    message: error.message,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  };
}

/** A missing or extra line must never turn into zero tax. */
function assertAnswerMatches(input: TaxProviderDocumentInput, answer: TaxProviderCalculation): void {
  const reject = (problem: string): never => {
    throw new TaxProviderError(`The tax provider's answer does not match the invoice: ${problem}.`, {
      reason: 'rejected',
    });
  };
  const integer = (value: unknown, name: string) => {
    if (!Number.isSafeInteger(value)) reject(`${name} is not an integer amount`);
  };

  if (answer?.documentCode !== input.documentCode) reject('it is for another document');
  if (answer.currencyCode !== input.currencyCode) reject('it is in another currency');
  integer(answer.totalAmount, 'the total');
  integer(answer.taxableAmount, 'the taxable total');
  integer(answer.taxAmount, 'the tax total');
  if (!Array.isArray(answer.lines) || answer.lines.length !== input.lines.length) {
    reject('it has a different number of lines');
  }

  const unanswered = new Map(input.lines.map((line) => [line.lineId, line]));
  let taxSum = 0;
  for (const result of answer.lines) {
    const line = unanswered.get(result.lineId) ?? reject(`line ${result.lineId} is unknown or repeated`);
    unanswered.delete(result.lineId);
    integer(result.taxableAmount, 'a taxable amount');
    integer(result.taxAmount, 'a tax amount');
    if (result.taxAmount !== 0 && (line.isExempt || input.exemption.isExempt)) {
      reject(`exempt line ${line.lineId} has tax`);
    }
    if (!Array.isArray(result.jurisdictions)) reject('a line has no jurisdiction list');
    for (const jurisdiction of result.jurisdictions) {
      integer(jurisdiction.taxAmount, 'a jurisdiction tax amount');
      if (jurisdiction.taxableAmount !== null) integer(jurisdiction.taxableAmount, 'a jurisdiction taxable amount');
      const rate = jurisdiction.ratePercent;
      if (rate !== null && !(Number.isFinite(rate) && rate >= 0 && rate < 1000)) reject('a rate is out of range');
    }
    taxSum += result.taxAmount;
  }
  if (taxSum !== answer.taxAmount) reject('line tax does not add up to the total');
}

/** The percentage kept on a line, to the two decimals the columns hold. */
function ratePercent(taxAmount: number, base: number, results: readonly TaxProviderLineResult[]): number {
  if (taxAmount === 0) return 0;
  const jurisdictions = results.length === 1 ? results[0].jurisdictions : [];
  const stated = jurisdictions.length > 0 && jurisdictions.every((entry) => entry.ratePercent !== null)
    ? jurisdictions.reduce((sum, entry) => sum + Number(entry.ratePercent), 0)
    : null;
  const rate = stated ?? (base ? (taxAmount / base) * 100 : 0);
  return rate >= 0 && rate < 1000 ? Number(rate.toFixed(2)) : 0;
}

/**
 * The second transaction. Lock order matches `recalculateInvoice`: tenant
 * billing lock, invoice row, then the client row inside the ledger reconcile.
 */
async function writeBack(
  knex: Knex,
  tenant: string,
  answer: {
    invoiceId: string;
    provider: string;
    version: number;
    input: TaxProviderDocumentInput;
    calculation: TaxProviderCalculation;
  },
): Promise<WriteBackStatus> {
  const { invoiceId, provider, version, input, calculation } = answer;

  return withTransaction(knex, async (trx: Knex.Transaction): Promise<WriteBackStatus> => {
    const db = tenantDb(trx, tenant);
    await lockTenantBilling(trx, tenant);
    const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
    // A tax source change does not bump the version, so both are checked.
    if (!isCalculableDraft(invoice) || invoice.tax_provider !== provider) return 'superseded';

    // Locked, so a save that has bumped the version but not committed is seen.
    const document = await db.table('tax_provider_documents')
      .where({ invoice_id: invoiceId })
      .forUpdate()
      .first('input_version', 'status');
    if (!document || document.input_version !== version) return 'superseded';
    if (document.status === 'calculated') return 'current';
    if (document.status !== 'pending' && document.status !== 'failed') return 'superseded';

    // Same protection as recalculateInvoice: an exported draft is not rewritten.
    if (await findInvoiceExportInProgress(trx as unknown as Knex, tenant, invoiceId)) {
      throw new TaxProviderError('The invoice is being exported to accounting.', {
        reason: 'unavailable',
        retryable: true,
      });
    }
    if (await findInvoiceAccountingMapping(trx as unknown as Knex, tenant, invoiceId)) {
      throw new TaxProviderError('The invoice has already been exported to accounting.', { reason: 'rejected' });
    }

    const results = new Map(calculation.lines.map((line) => [line.lineId, line]));
    const resultsByItem = new Map<string, TaxProviderLineResult[]>();
    for (const line of input.lines) {
      const result = results.get(line.lineId)!;
      resultsByItem.set(line.itemId, [...(resultsByItem.get(line.itemId) ?? []), result]);
      // A line that is not its own charge is a bundle component.
      if (line.lineId !== line.itemId) {
        await db.table('invoice_charge_fixed_details')
          .where({ item_detail_id: line.lineId })
          .update({
            tax_amount: result.taxAmount,
            tax_rate: ratePercent(result.taxAmount, result.taxableAmount, [result]),
          });
      }
    }

    const charges: Array<{ item_id: string; net_amount: unknown }> = await db.table('invoice_charges')
      .where({ invoice_id: invoiceId })
      .select('item_id', 'net_amount');
    for (const charge of charges) {
      const own = resultsByItem.get(charge.item_id) ?? [];
      const taxAmount = own.reduce((sum, result) => sum + result.taxAmount, 0);
      const taxable = own.reduce((sum, result) => sum + result.taxableAmount, 0);
      await db.table('invoice_charges')
        .where({ item_id: charge.item_id })
        .update({
          tax_amount: taxAmount,
          tax_rate: ratePercent(taxAmount, taxable, own),
          total_price: Number(charge.net_amount || 0) + taxAmount,
        });
    }

    await db.table('tax_provider_line_results').where({ invoice_id: invoiceId }).del();
    const rows = input.lines.flatMap((line) => {
      const result = results.get(line.lineId)!;
      // Tax with no breakdown still gets a row, so the results add up to the line.
      const jurisdictions = result.jurisdictions.length || result.taxAmount === 0
        ? result.jurisdictions
        : [{
          jurisdictionType: null,
          jurisdictionCode: null,
          jurisdictionName: null,
          taxName: null,
          ratePercent: null,
          taxableAmount: result.taxableAmount,
          taxAmount: result.taxAmount,
        }];
      return jurisdictions.map((jurisdiction) => ({
        tenant,
        invoice_id: invoiceId,
        item_id: line.itemId,
        jurisdiction_type: jurisdiction.jurisdictionType,
        jurisdiction_code: jurisdiction.jurisdictionCode,
        jurisdiction_name: jurisdiction.jurisdictionName,
        tax_name: jurisdiction.taxName,
        rate_percent: jurisdiction.ratePercent,
        taxable_amount: jurisdiction.taxableAmount,
        tax_amount: jurisdiction.taxAmount,
      }));
    });
    if (rows.length) await db.table('tax_provider_line_results').insert(rows);

    const totals = await recomputeInvoiceHeaderTotals(trx, invoiceId, tenant);
    const recorded = await recordTaxProviderCalculation(trx, tenant, invoiceId, version, {
      totalAmount: calculation.totalAmount,
      taxableAmount: calculation.taxableAmount,
      taxAmount: calculation.taxAmount,
    });
    if (!recorded) throw new Error(`Tax provider document for invoice ${invoiceId} changed under lock`);

    await reconcileInvoiceAdjustmentTransaction(trx, tenant, invoice, totals.total_amount);
    await captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(trx, tenant, {
      invoiceId,
      invoice: { ...invoice, ...totals },
    });
    return 'calculated';
  });
}
