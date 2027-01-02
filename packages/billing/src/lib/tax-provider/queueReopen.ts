/**
 * Tax-provider reopen verification and queueing for `unfinalizeInvoice`.
 *
 * The provider call runs outside any database transaction or row lock so
 * network I/O never holds invoice locks, and a locked tax period (or an
 * unreachable provider) refuses unfinalize before anything in Alga changes.
 * Inside the transaction, the document transitions back to `calculated`,
 * unneeded queued/stopped `commit` operations are cancelled, and a `reopen`
 * operation is enqueued atomically with the invoice moving back to `draft`.
 */
import type { Knex } from 'knex';
import { ExpectedInvoiceActionError } from '../invoiceDeletionErrors';
import {
  getTaxProviderDocument,
  transitionTaxProviderDocument,
} from '../../repositories/taxProviderDocumentRepository';
import {
  cancelUnneededTaxCommits,
  enqueueTaxProviderOperation,
} from '../../repositories/taxProviderOperationRepository';
import { isTaxProviderError, isTaxProviderLockedError } from './errors';
import { getTaxProvider } from './registry';

export interface TaxProviderReopenPayload {
  /** The document version that was reopened; only it may transition back to calculated. */
  inputVersion: number;
}

export interface VerifiedTaxProviderReopen {
  provider: string;
  documentCode: string;
}

export type TaxProviderReopenPreflightResult =
  | { ok: true; verified: VerifiedTaxProviderReopen }
  | { ok: false; error: string };

/**
 * Verifies/reopens the invoice's document with its tax provider before
 * `unfinalizeInvoice` opens a transaction. Fails closed on missing/mismatched/
 * voided documents, locked tax periods, unreachable providers, and any
 * unexpected provider error.
 */
export async function reopenTaxProviderBeforeUnfinalize(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  invoiceProvider: string,
): Promise<TaxProviderReopenPreflightResult> {
  if ((knex as Knex.Transaction).isTransaction) {
    throw new Error('reopenTaxProviderBeforeUnfinalize must run outside a database transaction');
  }

  const document = await getTaxProviderDocument(knex, tenant, invoiceId);
  if (!document || document.provider !== invoiceProvider) {
    return {
      ok: false,
      error: 'Cannot unfinalize: this invoice has no matching tax provider document to reopen.',
    };
  }
  if (document.status === 'voided') {
    return {
      ok: false,
      error: 'Cannot unfinalize: this invoice\'s tax document has already been voided.',
    };
  }

  try {
    const provider = await getTaxProvider(document.provider, tenant);
    await provider.reopen({ documentCode: document.documentCode });
  } catch (error) {
    return {
      ok: false,
      error: formatTaxProviderReopenError(error),
    };
  }

  return {
    ok: true,
    verified: {
      provider: document.provider,
      documentCode: document.documentCode,
    },
  };
}

function formatTaxProviderReopenError(error: unknown): string {
  if (isTaxProviderLockedError(error)) {
    return 'Cannot unfinalize: the tax document is locked because its tax period has been filed. Issue a credit note instead.';
  }
  if (isTaxProviderError(error)) {
    if (error.reason === 'provider_unavailable') {
      return `Cannot unfinalize: ${error.message}`;
    }
    if (
      error.reason === 'unavailable'
      || error.kind === 'retryable'
      || error.kind === 'unknown_outcome'
    ) {
      return 'Cannot unfinalize: the tax provider is currently unavailable and could not verify whether this document can be reopened. Please try again later.';
    }
    if (error.reason === 'bad_credentials') {
      return 'Cannot unfinalize: the tax provider rejected the configured credentials. Check your tax provider settings and try again.';
    }
    const detail = error.message ? ` ${error.message}` : '';
    return `Cannot unfinalize: the tax provider refused to reopen this document.${detail}`;
  }
  return 'Cannot unfinalize: could not verify with the tax provider whether this document can be reopened. Please try again later.';
}

/**
 * Transitions the tax provider document back to `calculated` (when `committed`),
 * cancels any `pending` or `needs_attention` `commit` operations (leaving
 * `running` and `succeeded` commits untouched), and enqueues `reopen` inside
 * `unfinalizeInvoice`'s transaction.
 *
 * Throws `ExpectedInvoiceActionError` (rolling back the transaction) if the
 * pre-transaction provider check did not cover this exact document or if the
 * document is missing, mismatched, or voided under the row lock.
 */
export async function queueTaxProviderReopen(
  trx: Knex.Transaction,
  tenant: string,
  invoiceId: string,
  input: {
    invoiceProvider: string;
    verified: VerifiedTaxProviderReopen | null;
  },
): Promise<void> {
  const document = await getTaxProviderDocument(trx, tenant, invoiceId);
  if (!document || document.provider !== input.invoiceProvider) {
    throw new ExpectedInvoiceActionError(
      'Cannot unfinalize: this invoice has no matching tax provider document to reopen.',
    );
  }
  if (document.status === 'voided') {
    throw new ExpectedInvoiceActionError(
      'Cannot unfinalize: this invoice\'s tax document has already been voided.',
    );
  }
  if (
    !input.verified
    || input.verified.provider !== document.provider
    || input.verified.documentCode !== document.documentCode
  ) {
    throw new ExpectedInvoiceActionError(
      'Cannot unfinalize: invoice tax state changed before unfinalization could complete. Please refresh and try again.',
    );
  }

  // Only transition `committed` -> `calculated` for this version: an already
  // `calculated` document stays `calculated`, and `pending`/`failed` are never
  // falsely promoted.
  await transitionTaxProviderDocument(trx, tenant, invoiceId, {
    from: ['committed'],
    to: 'calculated',
    inputVersion: document.inputVersion,
  });

  // Cancel queued or stopped commits so they cannot commit a reopened draft or
  // wedge the queue; leave `running` commits so they finish strictly before `reopen`.
  await cancelUnneededTaxCommits(trx, tenant, invoiceId);

  const payload: TaxProviderReopenPayload = { inputVersion: document.inputVersion };
  await enqueueTaxProviderOperation(trx, tenant, {
    invoiceId,
    provider: document.provider,
    documentCode: document.documentCode,
    operation: 'reopen',
    payload: { ...payload },
  });
}
