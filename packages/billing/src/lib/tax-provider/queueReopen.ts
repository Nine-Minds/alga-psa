/**
 * Tax-provider reopen verification, queueing, and post-commit drain for
 * `unfinalizeInvoice`.
 *
 * The preflight check (`checkTaxProviderReopenBeforeUnfinalize`) runs outside
 * any database transaction or row lock and is strictly read-only: a locked tax
 * period or unreachable provider refuses unfinalize before anything in Alga
 * changes, while an in-tx refusal or rollback leaves the provider document
 * untouched. Inside the transaction, the document transitions back to
 * `calculated`, unneeded queued/stopped `commit` operations are cancelled, and
 * a `reopen` operation is enqueued atomically with the invoice moving back to
 * `draft`. After commit, `drainQueuedTaxProviderReopenAfterCommit` attempts to
 * execute that `reopen` immediately within a bounded wait when no earlier
 * operation is still unfinished, falling back cleanly to the background worker
 * on transient failures or timeout.
 */
import type { Knex } from 'knex';
import { ExpectedInvoiceActionError } from '../invoiceDeletionErrors';
import {
  getTaxProviderDocument,
  transitionTaxProviderDocument,
} from '../../repositories/taxProviderDocumentRepository';
import {
  cancelUnneededTaxCommits,
  claimTaxProviderOperation,
  enqueueTaxProviderOperation,
  listTaxProviderOperationsForInvoice,
  TAX_PROVIDER_OPERATION_STATUS,
  transitionTaxProviderOperation,
  type TaxProviderOperation,
} from '../../repositories/taxProviderOperationRepository';
import { TAX_PROVIDER_IMMEDIATE_TIMEOUT_MS } from './calculateAfterCommit';
import { classifyTaxProviderFailure, isTaxProviderError, isTaxProviderLockedError } from './errors';
import { taxProviderRetryDelayMs } from './operationWorker';
import { reopenTaxOperationHandler } from './registerReopenHandler';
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
 * Read-only preflight verification with the invoice's tax provider before
 * `unfinalizeInvoice` opens a transaction. Fails closed on missing/mismatched/
 * voided documents, locked tax periods, unreachable providers, and any
 * unexpected provider error without mutating provider state.
 */
export async function checkTaxProviderReopenBeforeUnfinalize(
  knex: Knex,
  tenant: string,
  invoiceId: string,
  invoiceProvider: string,
): Promise<TaxProviderReopenPreflightResult> {
  if ((knex as Knex.Transaction).isTransaction) {
    throw new Error('checkTaxProviderReopenBeforeUnfinalize must run outside a database transaction');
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
    await provider.checkReopen({ documentCode: document.documentCode });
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
): Promise<TaxProviderOperation> {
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
  return enqueueTaxProviderOperation(trx, tenant, {
    invoiceId,
    provider: document.provider,
    documentCode: document.documentCode,
    operation: 'reopen',
    payload: { ...payload },
  });
}

/**
 * Best-effort, bounded post-commit drain of a newly queued `reopen` operation.
 *
 * Enforces strict per-invoice ordering (leaves `reopen` queued if any earlier
 * operation is still unfinished, such as an in-flight `running` `commit`),
 * claims the exact operation, runs `reopenTaxOperationHandler` directly, and
 * records the outcome identically to the background worker. Never throws back
 * to `unfinalizeInvoice` and never marks a slow in-flight call failed on timeout.
 */
export async function drainQueuedTaxProviderReopenAfterCommit(
  knex: Knex,
  tenant: string,
  operation: TaxProviderOperation,
): Promise<void> {
  if ((knex as Knex.Transaction).isTransaction) {
    console.warn(
      `[drainQueuedTaxProviderReopenAfterCommit] Refusing to drain reopen ${operation.operationId} inside a database transaction`,
    );
    return;
  }

  const work = drainReopenOperation(knex, tenant, operation);
  // The abandoned attempt may still finish, or fail, after the caller has gone on.
  work.catch((error) => {
    console.warn(
      `[drainQueuedTaxProviderReopenAfterCommit] Late reopen ${operation.operationId} failed`,
      error,
    );
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TAX_PROVIDER_IMMEDIATE_TIMEOUT_MS);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function drainReopenOperation(
  knex: Knex,
  tenant: string,
  operation: TaxProviderOperation,
): Promise<void> {
  let claimed: TaxProviderOperation | null = null;
  try {
    const operations = await listTaxProviderOperationsForInvoice(knex, tenant, operation.invoiceId);
    const blockedByEarlier = operations.some(
      (earlier) =>
        earlier.sequenceNumber < operation.sequenceNumber
        && earlier.status !== TAX_PROVIDER_OPERATION_STATUS.succeeded
        && earlier.status !== TAX_PROVIDER_OPERATION_STATUS.cancelled,
    );
    if (blockedByEarlier) return;

    claimed = await claimTaxProviderOperation(knex, tenant, operation);
    if (!claimed) return;
  } catch (error) {
    console.warn(
      `[drainQueuedTaxProviderReopenAfterCommit] Could not claim reopen ${operation.operationId}; leaving to worker`,
      error,
    );
    return;
  }

  let failure: { error: unknown } | null = null;
  try {
    await reopenTaxOperationHandler({ knex, tenant, operation: claimed });
  } catch (error) {
    failure = { error };
  }

  try {
    const from = TAX_PROVIDER_OPERATION_STATUS.running;
    if (!failure) {
      await transitionTaxProviderOperation(knex, tenant, claimed.operationId, {
        from,
        to: 'succeeded',
        attempts: claimed.attempts,
        lastError: null,
      });
      return;
    }

    const { error } = failure;
    const lastError = error instanceof Error ? error.message : String(error);
    const stop = classifyTaxProviderFailure(error) === 'needs_attention';
    await transitionTaxProviderOperation(
      knex,
      tenant,
      claimed.operationId,
      stop
        ? { from, to: 'needs_attention', attempts: claimed.attempts, lastError }
        : {
          from,
          to: 'pending',
          attempts: claimed.attempts,
          lastError,
          retryDelayMs: taxProviderRetryDelayMs(
            claimed.attempts,
            isTaxProviderError(error) ? error.retryAfterMs : undefined,
          ),
        },
    );
  } catch (error) {
    console.warn(
      `[drainQueuedTaxProviderReopenAfterCommit] Could not record outcome of reopen ${claimed.operationId}`,
      error,
    );
  }
}
