import logger from '@alga-psa/core/logger';
import { algapayTables, createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import {
  DelayedEmailQueue, type DelayedEmailEntry, type EmailSendResult, type PdfDeliveryIdentity, type PdfDeliveryReceipt, type PdfProviderResult, type PdfDeliveryRecovery,
} from '@alga-psa/email';
import {
  GeneratedPdfIntegrityError, GeneratedPdfVerificationUnavailableError, isDefinitivelyUnsent, isInvoicePdfAttemptPending, PendingPdfDeliveryError, publishPdfAttachment, readGeneratedPdfForDelivery, releasePdfAttempt, type PdfAttachmentIdentity,
} from './pdfGenerationService';
import { mapInvoiceDeliveryOutcome } from './invoiceDeliveryOutcome';
import { recordInvoiceDeliverySettlement } from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';
import { createKnexAlgaPaySyncStore } from './algapay/syncStore';
import { finalizeLocalInvoiceDeliveryOutcome, settleDelayedLocalInvoiceDelivery } from './algapay/invoiceDeliveryService';

import {
  adoptLegacyQueuedPdf, beginPdfAttempt, claimPdfRecovery, clearSettledPdfClaim, clearSettledPdfClaims, duePdfAttempts, getPdfAttempt, getPdfOperation, nextPdfRecovery,
  pdfAttempts, queuePdfAttempt, retainPdfOutcome, retainQueuedPdf, terminalPdfAttempt,
  withPdfJournal, type PdfDeliveryAttempt, type PdfDeliveryJob,
} from './pdfDeliveryJournal';

function reservationAttachment(reservation: PdfDeliveryIdentity): PdfAttachmentIdentity {
  const { tenant, documentId, generationKey, fileId, sha256 } = reservation;
  return 'invoiceId' in reservation
    ? { tenant, documentId, generationKey, fileId, sha256, invoiceId: reservation.invoiceId }
    : { tenant, documentId, generationKey, fileId, sha256, salesOrderId: reservation.salesOrderId, variant: reservation.variant };
}

async function settlePdfReservation(
  reservation: PdfDeliveryIdentity,
  outcome: 'failed' | PdfDeliveryReceipt,
  immediate: boolean,
): Promise<void> {
  const { tenant, attemptId } = reservation;
  const identity = reservationAttachment(reservation);
  const localDelivery = 'invoiceId' in reservation ? reservation.localDelivery : undefined;
  if (outcome === 'failed' && (!localDelivery || immediate)) return;

  await runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();
    if (outcome !== 'failed' && outcome.audit) {
      await tenantDb(knex, tenant).table('email_sending_logs').insert({
        ...outcome.audit,
        tenant,
        pdf_delivery_attempt_id: attemptId,
        status: 'sent',
        entity_type: 'invoiceId' in identity ? 'invoice' : 'sales_order',
        entity_id: 'invoiceId' in identity ? identity.invoiceId : identity.salesOrderId,
      }).onConflict(knex.raw('(tenant, pdf_delivery_attempt_id) WHERE pdf_delivery_attempt_id IS NOT NULL')).ignore();
    }

    if (localDelivery && 'invoiceId' in identity) {
      const record = await algapayTables(knex, tenant).deliveryRecords()
        .where({ send_reference: localDelivery.sendReference, owner: 'psa' }).first();
      const delegation = record && await algapayTables(knex, tenant).invoiceDelegations()
        .where({ delegation_id: record.delegation_id, invoice_id: identity.invoiceId }).first();
      if ((!record || !delegation) && outcome !== 'failed') throw new GeneratedPdfIntegrityError();

      if (record && delegation && !record.acknowledged_at) {
        if (immediate && outcome !== 'failed') {
          await finalizeLocalInvoiceDeliveryOutcome({
            knex, tenant, invoiceId: identity.invoiceId, record, delegation,
            reportToAlgaPay: localDelivery.reportToAlgaPay,
            outcome: 'acknowledged', invoiceAttachment: identity, providerMessageId: outcome.providerMessageId,
          });
        } else {
          await settleDelayedLocalInvoiceDelivery(
            knex, identity, record, localDelivery.reportToAlgaPay,
            outcome === 'failed' ? 'failed' : 'sent',
            outcome === 'failed' ? undefined : outcome.providerMessageId,
          );
        }
      }
    }
    if (outcome !== 'failed') await publishPdfAttachment(identity, attemptId);
  });
}

export type PreparedPdfSendResult = EmailSendResult & {
  finalizationPending?: true;
  manualReconciliationReference?: string;
  deliveryAttemptId?: string;
  observesPriorAlgaPayAttempt?: true;
  invoiceNumber?: string;
};

type ScheduledOutcome = 'accepted' | 'finalizing' | 'refused' | 'exhausted' | 'unconfirmed' | 'manual';

function scheduledOutcome(attempt: PdfDeliveryAttempt): ScheduledOutcome | 'queued' {
  switch (attempt.state) {
    case 'accepted': return 'accepted';
    case 'refused': return attempt.failure_reason === 'preflight' ? 'exhausted' : 'refused';
    case 'queued': return 'queued';
    case 'accepting': return 'finalizing';
    default: return 'unconfirmed';
  }
}

async function recordAttemptJobs(
  attempt: PdfDeliveryAttempt,
  outcome: ScheduledOutcome | 'queued',
  transaction: import('knex').Knex.Transaction,
  jobs = Object.values(attempt.jobs),
  resendDeferred = false,
) {
  const identity = attempt.reservation;
  if (!('invoiceId' in identity)) return;
  const evidence = outcome === 'refused' || outcome === 'exhausted'
    ? { success: false, metadata: { definitelyNotSent: true }, deliveryAttemptId: identity.attemptId }
    : replayPdfOutcome(outcome, identity.attemptId);
  for (const job of jobs.toSorted((first, second) => first.id.localeCompare(second.id))) {
    await recordInvoiceDeliverySettlement(identity.tenant, job.id, {
      invoiceId: identity.invoiceId,
      invoiceNumber: job.invoiceNumber,
      ...mapInvoiceDeliveryOutcome(evidence, resendDeferred),
      deliveryAttemptId: identity.attemptId,
      ...(outcome === 'accepted' ? { guidance: 'deliveryRecorded' } :
        outcome === 'refused' ? { guidance: 'providerRefused' } :
        outcome === 'exhausted' ? { guidance: 'preflightExhausted' } :
        outcome === 'unconfirmed' ? { guidance: 'reconcileDelivery' } : {}),
    }, job, transaction);
  }
}

export async function recordScheduledPdfOutcome(identity: PdfDeliveryIdentity, outcome: ScheduledOutcome): Promise<void> {
  if (!('invoiceId' in identity)) return;
  await withPdfJournal(identity.tenant, (knex) => knex.transaction(async (trx) => {
    const row = await pdfAttempts(trx, identity.tenant).where({ attempt_id: identity.attemptId }).forUpdate().first();
    if (row) {
      if (!terminalPdfAttempt(row.state)) await recordAttemptJobs(row, outcome, trx);
      return;
    }
    // Queue entries created before migration only carried the originating job.
    if (identity.job) {
      await recordAttemptJobs({ reservation: identity, jobs: { [identity.job.id]: identity.job } } as PdfDeliveryAttempt,
        outcome, trx);
    }
  }));
}

export async function settlePdfDelivery(
  identity: PdfDeliveryIdentity,
  outcome: 'failed' | PdfDeliveryReceipt,
  immediate: boolean,
  exhausted = false,
): Promise<void> {
  // Commit the provider verdict separately from filing. A filing failure must
  // leave a recoverable verdict, and competing callbacks must agree with it.
  await retainPdfOutcome(identity, outcome, immediate, exhausted);
  const current = await getPdfAttempt(identity.tenant, identity.attemptId);
  if (current && terminalPdfAttempt(current.state)) return;
  if (current && ((outcome === 'failed' && current.state !== 'refusing') ||
      (current.state === 'refusing' && outcome !== 'failed'))) throw new GeneratedPdfIntegrityError();
  // Use the original reservation throughout recovery, even if the queue entry
  // was rewritten or no longer carries the message payload.
  if (current?.state === 'accepting' && current.receipt) outcome = current.receipt;
  if (current?.state === 'refusing') exhausted = current.failure_reason === 'preflight';
  await settlePdfReservation(current?.reservation ?? identity, outcome, current?.immediate ?? immediate);
  await withPdfJournal(identity.tenant, (knex) => knex.transaction(async (trx) => {
    const attempt = pdfAttempts(trx, identity.tenant).where({ attempt_id: identity.attemptId });
    const row = await attempt.clone().forUpdate().first();
    if (row && terminalPdfAttempt(row.state)) return;
    if (outcome === 'failed') {
      // Keep the pin until the terminal job outcome and journal state commit.
      await releasePdfAttempt(reservationAttachment(row?.reservation ?? identity), identity.attemptId, trx);
    }
    if (!row) return;
    const settled = outcome === 'failed' ? (exhausted ? 'exhausted' : 'refused') : 'accepted';
    await attempt.update({
      state: outcome === 'failed' ? 'refused' : 'accepted',
      receipt: outcome === 'failed' ? null : outcome,
      failure_reason: outcome === 'failed' ? (exhausted ? 'preflight' : 'refused') : null,
      lease_until: null, queued_entry: null, next_recovery_at: new Date(),
    });
    await recordAttemptJobs(row, settled, trx);
  }));
}

function replayAttempt(row: PdfDeliveryAttempt): PreparedPdfSendResult {
  const identity = { deliveryAttemptId: row.attempt_id };
  switch (row.state) {
    case 'queued': return { success: false, queued: true, ...identity };
    case 'accepting': return { success: true, finalizationPending: true, ...identity };
    case 'accepted': return { success: true, ...identity };
    case 'refused': return { success: false, metadata: { definitelyNotSent: true }, ...identity };
    case 'refusing':
    case 'uncertain':
      return { success: false, manualReconciliationReference: row.attempt_id, ...identity };
    default: return { success: false, ...identity };
  }
}

/** Read a settled AlgaPay attempt already identified by this scheduled job. */
export async function readSettledInvoiceDeliveryAttempt(
  tenant: string,
  invoiceId: string,
  attemptId: string,
): Promise<PreparedPdfSendResult | undefined> {
  const row = await getPdfAttempt(tenant, attemptId);
  if (!row || !terminalPdfAttempt(row.state)) return undefined;
  const { reservation } = row;
  if (reservation.tenant !== tenant || reservation.attemptId !== attemptId ||
      !('invoiceId' in reservation) || reservation.invoiceId !== invoiceId ||
      !reservation.localDelivery?.sendReference ||
      row.operation_id !== `algapay:${reservation.localDelivery.sendReference}`) return undefined;

  return { ...replayAttempt(row), invoiceNumber: reservation.job?.invoiceNumber };
}

export async function observePreparedPdfDelivery(
  tenant: string,
  attemptId: string,
  operationId: string,
  job: PdfDeliveryJob,
  resendDeferred = false,
  observed?: PreparedPdfSendResult,
): Promise<PreparedPdfSendResult | undefined> {
  return withPdfJournal(tenant, (knex) => knex.transaction(async (trx) => {
    const attempt = pdfAttempts(trx, tenant).where({ attempt_id: attemptId });
    const row = await attempt.clone().forUpdate().first();
    if (!row) return undefined;
    const bindings = tenantDb(trx, tenant).table('pdf_delivery_job_operations');
    await bindings.clone().insert({
      tenant, operation_id: operationId, attempt_id: attemptId,
    }).onConflict(['tenant', 'operation_id']).ignore();
    const binding = await bindings.where({ operation_id: operationId }).first('attempt_id');
    if (binding?.attempt_id !== attemptId) return undefined;
    await attempt.update({ jobs: { ...row.jobs, [job.id]: job } });
    // A Redis receipt may be newer than the dispatch state in PostgreSQL.
    // Use it only for this attempt and only while the locked row has no verdict.
    if ((row.state === 'dispatching' || row.state === 'uncertain') &&
        observed?.deliveryAttemptId === row.attempt_id && observed.success && !observed.queued) {
      const outcome = observed.finalizationPending ? 'finalizing' : observed.manualReconciliationReference ? 'manual' : 'accepted';
      await recordAttemptJobs(row, outcome, trx, [job], resendDeferred);
      return observed;
    }
    await recordAttemptJobs(row, scheduledOutcome(row), trx, [job], resendDeferred);
    return replayAttempt(row);
  }));
}

async function settleAndClearPdfClaim(queue: DelayedEmailQueue, attempt: PdfDeliveryAttempt) {
  await settlePdfDelivery(attempt.reservation, attempt.receipt ?? 'failed', attempt.immediate,
    attempt.failure_reason === 'preflight');
  const settled = await getPdfAttempt(attempt.tenant, attempt.attempt_id);
  if (settled && terminalPdfAttempt(settled.state)) await clearSettledPdfClaim(queue, settled);
}

async function recoverQueuedPdf(queue: DelayedEmailQueue, attempt: PdfDeliveryAttempt, entry: DelayedEmailEntry) {
  const [attachment] = entry.params.attachments ?? [];
  let restored: DelayedEmailEntry | undefined;
  try {
    if (!attachment || entry.params.attachments?.length !== 1 || attachment.contentType !== 'application/pdf') {
      throw new GeneratedPdfIntegrityError();
    }
    const content = await runWithTenant(attempt.tenant, () => readGeneratedPdfForDelivery({
      document_id: attempt.reservation.documentId, file_id: attempt.reservation.fileId,
      mime_type: 'application/pdf', generation_sha256: attempt.reservation.sha256,
    }));
    restored = { ...entry, params: { ...entry.params, attachments: [{ ...attachment, content }] } };
  } catch (error) {
    // The journal claim already moved eligibility forward. A storage outage
    // leaves the original envelope and its preflight budget intact.
    if (!(error instanceof GeneratedPdfIntegrityError) || error instanceof GeneratedPdfVerificationUnavailableError) throw error;
  }

  const refusing = await withPdfJournal(attempt.tenant, (knex) => knex.transaction(async (trx) => {
    // The dispatch transition takes the same lock. The recovery deadline
    // fences a stale verifier if the lease expired or the entry was requeued.
    const claim = pdfAttempts(trx, attempt.tenant).where({
      attempt_id: attempt.attempt_id, state: 'queued', next_recovery_at: attempt.next_recovery_at,
    });
    const current = await claim.clone().forUpdate().first('queued_entry');
    if (current?.queued_entry?.id !== entry.id) return;
    if (restored) {
      await queue.restoreQueuedPdf(restored);
      return;
    }
    const preflight = queue.advanceReservedPreflight(current.queued_entry);
    if (!preflight.preflightExhausted) {
      await claim.update({ queued_entry: { ...current.queued_entry, ...preflight } });
      return;
    }
    const [failed] = await claim.update({
      state: 'refusing', failure_reason: 'preflight', cleanup_only: true, queued_entry: null, lease_until: null,
    }).returning('*');
    return failed;
  }));
  if (refusing) await settleAndClearPdfClaim(queue, refusing);
}

export const pdfDeliveryRecovery: PdfDeliveryRecovery = {
  recordQueued: retainQueuedPdf,
  async adoptQueued(entry) {
    const reservation = entry.params.invoicePdfReservation;
    if (reservation?.tenant === entry.tenantId &&
        !await getPdfAttempt(reservation.tenant, reservation.attemptId) &&
        await isInvoicePdfAttemptPending(reservation, reservation.attemptId)) {
      await adoptLegacyQueuedPdf(entry);
    }
  },
  async reconcile(queue) {
    for (const due of await duePdfAttempts()) {
      try {
        const attempt = await claimPdfRecovery(due);
        if (!attempt) continue;
        if (terminalPdfAttempt(attempt.state)) {
          await clearSettledPdfClaim(queue, attempt);
        } else if (attempt.state === 'queued' && attempt.queued_entry) {
          await recoverQueuedPdf(queue, attempt, attempt.queued_entry);
        } else if (attempt.state === 'accepting' || attempt.state === 'refusing') {
          await settleAndClearPdfClaim(queue, attempt);
        } else {
          const transitioned = await withPdfJournal(attempt.tenant, async (knex) =>
            pdfAttempts(knex, attempt.tenant).where({ attempt_id: attempt.attempt_id, state: attempt.state })
              .update({ state: 'uncertain', next_recovery_at: nextPdfRecovery(), lease_until: null })
              .returning('attempt_id'));
          if (transitioned.length) await recordScheduledPdfOutcome(attempt.reservation, 'unconfirmed');
        }
      } catch (error) {
        logger.warn('PDF delivery recovery will retry', { attemptId: due.attempt_id, error });
      }
    }
  },
};

/** Apply a provider-confirmed result after an interruption with no retained receipt. */
export async function reconcilePdfDelivery(
  tenant: string,
  attemptId: string,
  outcome: 'failed' | PdfDeliveryReceipt,
): Promise<void> {
  const attempt = await getPdfAttempt(tenant, attemptId);
  if (!attempt || !['uncertain', 'dispatching'].includes(attempt.state)) throw new GeneratedPdfIntegrityError();
  if (attempt.lease_until && attempt.lease_until > new Date()) throw new GeneratedPdfIntegrityError();
  if (!await retainPdfOutcome(attempt.reservation, outcome, attempt.immediate)) throw new GeneratedPdfIntegrityError();
  await settlePdfDelivery(attempt.reservation, outcome, attempt.immediate);
}

function replayPdfOutcome(
  status: NonNullable<Awaited<ReturnType<DelayedEmailQueue['readPdfOperation']>>>['status'],
  attemptId?: string,
): PreparedPdfSendResult {
  const identity = attemptId ? { deliveryAttemptId: attemptId } : {};
  switch (status) {
    case 'accepted': return { success: true, ...identity };
    case 'finalizing': return { success: true, finalizationPending: true, ...identity };
    case 'manual': return { success: true, manualReconciliationReference: attemptId, ...identity };
    case 'failed': return { success: false, manualReconciliationReference: attemptId, ...identity };
    default: return { success: false, queued: status === 'queued', ...identity };
  }
}

export async function readPreparedPdfDeliveryOutcome(
  tenant: string,
  operationId: string,
  expected?: { invoiceId: string; sendReference?: string },
): Promise<PreparedPdfSendResult | undefined> {
  const attempt = await getPdfOperation(tenant, operationId);
  const matchesInvoice = (row: PdfDeliveryAttempt) => !expected || (
    row.reservation.tenant === tenant && row.reservation.attemptId === row.attempt_id &&
    'invoiceId' in row.reservation && row.reservation.invoiceId === expected.invoiceId &&
    (!expected.sendReference || row.reservation.localDelivery?.sendReference === expected.sendReference)
  );
  if (attempt && !matchesInvoice(attempt)) throw new GeneratedPdfIntegrityError();
  const receiptOperationId = attempt?.operation_id ?? operationId;
  // An observing job aliases the original operation without becoming its dispatcher.
  const observesPriorAlgaPayAttempt = attempt &&
    receiptOperationId.startsWith('algapay:') && operationId !== receiptOperationId &&
    'invoiceId' in attempt.reservation && operationId !== attempt.reservation.job?.operationId;
  const invoiceNumber = attempt && 'invoiceId' in attempt.reservation
    ? attempt.reservation.job?.invoiceNumber : undefined;
  const observerContext = {
    ...(observesPriorAlgaPayAttempt ? { observesPriorAlgaPayAttempt: true as const } : {}),
    ...(invoiceNumber ? { invoiceNumber } : {}),
  };
  const replay = attempt && { ...replayAttempt(attempt), ...observerContext };
  if (attempt && attempt.state !== 'dispatching' && attempt.state !== 'uncertain') return replay;

  const operation = await DelayedEmailQueue.getInstance().readPdfOperation(tenant, receiptOperationId).catch((error: unknown) => {
    if (!attempt) throw error;
    // The database still proves dispatch is fenced if Redis is unavailable.
    return undefined;
  });
  if (!attempt) {
    if (expected && operation?.attemptId) {
      const receiptAttempt = await getPdfAttempt(tenant, operation.attemptId);
      if (receiptAttempt && (!matchesInvoice(receiptAttempt) || receiptAttempt.operation_id !== operationId)) {
        throw new GeneratedPdfIntegrityError();
      }
    }
    return operation && replayPdfOutcome(operation.status, operation.attemptId);
  }
  // The callback can retain a verdict in Redis while PostgreSQL is unavailable.
  if (operation?.attemptId === attempt.attempt_id &&
      (operation.status === 'accepted' || operation.status === 'finalizing' || operation.status === 'manual')) {
    return { ...replayPdfOutcome(operation.status, operation.attemptId), ...observerContext };
  }
  return replay;
}

/** Journal a terminal outcome before doing any work that depends on PostgreSQL. */
export async function sendPreparedPdfAttachment(
  reservation: PdfDeliveryIdentity,
  send: (onProviderResult: PdfProviderResult) => Promise<EmailSendResult>,
  operationId?: string,
  cleanupOnly = false,
): Promise<PreparedPdfSendResult> {
  const queue = DelayedEmailQueue.getInstance();
  const releaseUnsent = async () => {
    await releasePdfAttempt(reservation, reservation.attemptId).catch((error: unknown) => {
      logger.error('Could not release a PDF reservation before transport', { attemptId: reservation.attemptId, error });
    });
  };
  let claim: Awaited<ReturnType<typeof queue.beginImmediatePdfDelivery>>;
  try {
    await clearSettledPdfClaims(queue, reservation.tenant, reservation.generationKey).catch(() => undefined);
    const existing = await beginPdfAttempt(reservation, operationId, cleanupOnly);
    if (existing) {
      if (existing.attempt.attempt_id !== reservation.attemptId && !cleanupOnly) {
        await sendPreparedPdfAttachment(reservation, async () => ({
          success: false, metadata: { definitelyNotSent: true },
        }), undefined, true);
      }
      if (existing.replay) return replayAttempt(existing.attempt);
      throw new PendingPdfDeliveryError();
    }
    claim = await queue.beginImmediatePdfDelivery(reservation, operationId, cleanupOnly);
  } catch (error) {
    if (error instanceof PendingPdfDeliveryError) throw error;
    try {
      if (await retainPdfOutcome(reservation, 'failed', true)) await settlePdfDelivery(reservation, 'failed', true);
      else await releaseUnsent();
    } catch {
      await releaseUnsent();
    }
    logger.error('PDF delivery journal unavailable before dispatch', { attemptId: reservation.attemptId, error });
    return { success: false, metadata: { definitelyNotSent: true }, error: 'The delivery queue is unavailable.' };
  }
  if (claim.existing) {
    // A pre-migration Redis claim can still veto a new PostgreSQL claim.
    await retainPdfOutcome(reservation, 'failed', true);
    await settlePdfDelivery(reservation, 'failed', true);
    await withPdfJournal(reservation.tenant, (knex) => pdfAttempts(knex, reservation.tenant)
      .where({ attempt_id: reservation.attemptId }).update({ operation_id: null }));
    if (!('matchesOperation' in claim && claim.matchesOperation)) throw new PendingPdfDeliveryError();
    return replayPdfOutcome(claim.existing, claim.existingAttemptId);
  }

  let terminal: 'failed' | PdfDeliveryReceipt | undefined;
  let observed: EmailSendResult | undefined;
  let retained = false;
  let retainedInDb = false;
  const observe: PdfProviderResult = async (result, audit) => {
    if (!terminal) {
      if (result.queued) return;
      if (result.success) terminal = { providerMessageId: result.providerMessageId ?? result.messageId, audit };
      else if (isDefinitivelyUnsent(result.metadata)) terminal = 'failed';
      else return;
      observed = result;
    }
    if (!retainedInDb) {
      try {
        retainedInDb = await retainPdfOutcome(reservation, terminal, true);
      } catch (error) {
        logger.warn('Could not persist PDF delivery receipt in PostgreSQL', { attemptId: reservation.attemptId, error });
      }
    }
    if (!retained) {
      try {
        await claim.retain(terminal);
        retained = true;
      } catch (error) {
        logger.error('Could not persist PDF delivery outcome', { attemptId: reservation.attemptId, error });
      }
    }
  };

  const sendReference = 'invoiceId' in reservation ? reservation.localDelivery?.sendReference : undefined;
  const validateReference = async () => {
    if (cleanupOnly || !sendReference) return;
    // An intentional resend can win the connection lock before the previous
    // sender acquires its journal claim. Revalidate after acquiring that claim.
    await runWithTenant(reservation.tenant, async () => {
      const { knex } = await createTenantKnex();
      const record = await algapayTables(knex, reservation.tenant).deliveryRecords()
        .where({ send_reference: sendReference, owner: 'psa' }).first();
      if (!record) throw new GeneratedPdfIntegrityError();
      const store = createKnexAlgaPaySyncStore(knex);
      await store.connectionTransaction(reservation.tenant, record.connection_id, async (tx) => {
        if (!await tx.findDeliveryRecordBySendReference(reservation.tenant, record.connection_id, sendReference)) {
          throw new GeneratedPdfIntegrityError();
        }
      });
    });
  };

  let result: EmailSendResult;
  try {
    // Validation errors occur before the transport is invoked.
    result = await validateReference().then(
      () => send(observe),
      () => ({ success: false, metadata: { definitelyNotSent: true }, error: 'The local invoice delivery could not be verified.' }),
    );
  } catch (error) {
    result = {
      success: false, metadata: (error as { metadata?: Record<string, unknown> } | null)?.metadata,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  await observe(result);
  if (!terminal) {
    if (result.queued) {
      // Enqueue already retained the original envelope before returning. A
      // failed follow-up journal write cannot undo the durable handoff.
      await queuePdfAttempt(reservation).catch((error: unknown) => {
        logger.warn('Could not update the PDF journal after enqueue', { attemptId: reservation.attemptId, error });
      });
      await claim.finish('queued').catch((error: unknown) => {
        logger.error('Could not mark PDF dispatch as queued', { attemptId: reservation.attemptId, error });
      });
    }
    return { ...result, deliveryAttemptId: reservation.attemptId };
  }
  try {
    await settlePdfDelivery(reservation, terminal, true);
  } catch (error) {
    if (retained) await claim.retry().catch((retryError: unknown) => {
      logger.warn('PDF delivery settlement lease will expire', { attemptId: reservation.attemptId, retryError });
    });
    logger.warn('PDF delivery settlement pending', { attemptId: reservation.attemptId, retained, error });
    if (terminal !== 'failed') {
      if (!retained && !retainedInDb) {
        await claim.finish('manual').catch((recordError: unknown) => {
          logger.error('Could not mark the accepted PDF delivery for manual reconciliation', {
            attemptId: reservation.attemptId, error: recordError,
          });
        });
      }
      return {
        ...observed!, deliveryAttemptId: reservation.attemptId,
        ...(retained || retainedInDb ? { finalizationPending: true } : { manualReconciliationReference: reservation.attemptId }),
      };
    }
    if (retained && !('invoiceId' in reservation)) return observed!;
    return {
      success: false, deliveryAttemptId: reservation.attemptId,
      manualReconciliationReference: reservation.attemptId,
      error: 'The provider refused the message. Reservation reconciliation is pending.',
    };
  }
  await claim.finish(terminal === 'failed' ? 'failed' : 'accepted').catch((error: unknown) => {
    logger.warn('Could not close the PDF delivery journal', { attemptId: reservation.attemptId, retained, error });
  });
  return { ...observed!, deliveryAttemptId: reservation.attemptId };
}
