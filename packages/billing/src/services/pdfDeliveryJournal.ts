import { createTenantKnex, getAdminConnection, runWithTenant, tenantDb } from '@alga-psa/db';
import type { DelayedEmailEntry, DelayedEmailQueue, PdfDeliveryIdentity, PdfDeliveryReceipt } from '@alga-psa/email';
import type { Knex } from 'knex';

export type PdfDeliveryJob = NonNullable<Extract<PdfDeliveryIdentity, { invoiceId: string }>['job']>;
type AttemptState = 'prepared' | 'dispatching' | 'queued' | 'uncertain' | 'accepting' | 'refusing' | 'accepted' | 'refused';

export interface PdfDeliveryAttempt {
  tenant: string;
  attempt_id: string;
  operation_id: string | null;
  generation_key: string;
  reservation: PdfDeliveryIdentity;
  state: AttemptState;
  receipt: PdfDeliveryReceipt | null;
  queued_entry: DelayedEmailEntry | null;
  failure_reason: 'preflight' | 'refused' | null;
  immediate: boolean;
  cleanup_only: boolean;
  jobs: Record<string, PdfDeliveryJob>;
  lease_until: Date | null;
  next_recovery_at: Date | null;
}

const RECOVERY_LEASE_MS = 120_000;
export const nextPdfRecovery = () => new Date(Date.now() + RECOVERY_LEASE_MS);

export function pdfAttempts(knex: Knex, tenant: string) {
  return tenantDb(knex, tenant).table<PdfDeliveryAttempt>('pdf_delivery_attempts');
}

export function withPdfJournal<T>(tenant: string, work: (knex: Knex) => Promise<T>) {
  return runWithTenant(tenant, async () => work((await createTenantKnex()).knex));
}

export function getPdfAttempt(tenant: string, attemptId: string) {
  return withPdfJournal(tenant, (knex) => pdfAttempts(knex, tenant).where({ attempt_id: attemptId }).first());
}

export function getPdfOperation(tenant: string, operationId: string) {
  return withPdfJournal(tenant, async (knex) => {
    const observer = await tenantDb(knex, tenant).table('pdf_delivery_job_operations')
      .where({ operation_id: operationId }).first('attempt_id');
    return pdfAttempts(knex, tenant).where(observer
      ? { attempt_id: observer.attempt_id }
      : { operation_id: operationId }).first();
  });
}

export async function recordPreparedPdfAttempt(trx: Knex.Transaction, reservation: PdfDeliveryIdentity) {
  const next = nextPdfRecovery();
  await pdfAttempts(trx, reservation.tenant).insert({
    tenant: reservation.tenant, attempt_id: reservation.attemptId, generation_key: reservation.generationKey,
    reservation, state: 'prepared', lease_until: next, next_recovery_at: next,
  });
}

export function beginPdfAttempt(
  reservation: PdfDeliveryIdentity,
  operationId?: string,
  cleanupOnly = false,
) {
  const { tenant, attemptId, generationKey } = reservation;
  const job = 'invoiceId' in reservation ? reservation.job : undefined;
  const jobOperation = !cleanupOnly && job?.operationId !== operationId ? job?.operationId : undefined;
  return withPdfJournal(tenant, async (knex) => {
    try {
      return await knex.transaction(async (trx) => {
        const table = pdfAttempts(trx, tenant).where({ attempt_id: attemptId });
        const attempt = await table.clone().forUpdate().first();
        if (!attempt) throw new Error('PDF delivery has no prepared attempt');
        const now = new Date();
        if (attempt.state !== 'prepared' || (!cleanupOnly && (!attempt.lease_until || attempt.lease_until <= now))) {
          return { attempt, replay: Boolean(operationId && attempt.operation_id === operationId) };
        }
        const next = nextPdfRecovery();
        await table.update({
          operation_id: operationId ?? null,
          reservation,
          state: cleanupOnly ? 'refusing' : 'dispatching',
          ...(cleanupOnly ? { cleanup_only: true, failure_reason: 'refused' } : {}),
          jobs: job && !cleanupOnly ? { [job.id]: job } : {},
          lease_until: next,
          next_recovery_at: next,
        });
        if (jobOperation) {
          await tenantDb(trx, tenant).table('pdf_delivery_job_operations')
            .insert({ tenant, operation_id: jobOperation, attempt_id: attemptId });
        }
        return undefined;
      });
    } catch (error) {
      // Rollback preserves the prepared row when another operation owns the claim.
      if ((error as { code?: string })?.code !== '23505') throw error;
      const matchingJob = jobOperation && await getPdfOperation(tenant, jobOperation);
      const matchingOperation = matchingJob || (operationId && await getPdfOperation(tenant, operationId));
      if (matchingOperation) return { attempt: matchingOperation, replay: true };
      const active = await pdfAttempts(knex, tenant).where({ generation_key: generationKey, cleanup_only: false })
        .whereIn('state', ['dispatching', 'uncertain', 'accepting', 'refusing']).first();
      if (!active) throw error;
      return { attempt: active, replay: false };
    }
  });
}

export function retainPdfOutcome(
  reservation: PdfDeliveryIdentity,
  outcome: 'failed' | PdfDeliveryReceipt,
  immediate: boolean,
  exhausted = false,
) {
  const { tenant, attemptId } = reservation;
  return withPdfJournal(tenant, async (knex) => {
    const next = nextPdfRecovery();
    const updated = await pdfAttempts(knex, tenant).where({ attempt_id: attemptId })
      .whereIn('state', outcome === 'failed' && exhausted ? ['queued'] : ['dispatching', 'queued', 'uncertain']).update({
        state: outcome === 'failed' ? 'refusing' : 'accepting',
        receipt: outcome === 'failed' ? null : outcome,
        queued_entry: null,
        failure_reason: outcome === 'failed' ? (exhausted ? 'preflight' : 'refused') : null,
        immediate,
        ...(outcome === 'failed' && exhausted ? { cleanup_only: true } : {}),
        lease_until: next,
        next_recovery_at: next,
      }).returning('attempt_id');
    return updated.length > 0;
  });
}

// Keep the original envelope without duplicating the verified attachment bytes.
function queuedPdfEnvelope(entry: DelayedEmailEntry): DelayedEmailEntry {
  return {
    ...entry,
    params: {
      ...entry.params,
      attachments: entry.params.attachments?.map((attachment) => ({ ...attachment, content: '' })),
    },
  };
}

export function retainQueuedPdf(entry: DelayedEmailEntry, readyAt: number) {
  const reservation = entry.params.invoicePdfReservation;
  if (!reservation || reservation.tenant !== entry.tenantId) return Promise.resolve(false);
  return withPdfJournal(entry.tenantId, async (knex) => {
    const updated = await pdfAttempts(knex, entry.tenantId).where({ attempt_id: reservation.attemptId })
      .where((claim) => claim.where('state', 'queued').orWhere({ state: 'dispatching', immediate: true }))
      .update({
        state: 'queued', immediate: false, queued_entry: queuedPdfEnvelope(entry),
        next_recovery_at: new Date(readyAt + RECOVERY_LEASE_MS),
        lease_until: new Date(readyAt + RECOVERY_LEASE_MS),
      }).returning('attempt_id');
    return updated.length > 0;
  });
}

export async function adoptLegacyQueuedPdf(entry: DelayedEmailEntry) {
  const reservation = entry.params.invoicePdfReservation;
  if (!reservation || reservation.tenant !== entry.tenantId) throw new Error('Invalid legacy PDF queue entry');
  const { tenant, attemptId, operationId, job } = reservation;
  await withPdfJournal(tenant, (knex) => knex.transaction(async (trx) => {
    const next = nextPdfRecovery();
    const [created] = await pdfAttempts(trx, tenant).insert({
      tenant, attempt_id: attemptId, operation_id: operationId ?? null, generation_key: reservation.generationKey,
      reservation, state: 'queued', immediate: false, queued_entry: queuedPdfEnvelope(entry),
      jobs: job ? { [job.id]: job } : {}, lease_until: next, next_recovery_at: next,
    }).onConflict(['tenant', 'attempt_id']).ignore().returning('attempt_id');
    if (created && job && job.operationId !== operationId && job.operationId) {
      await tenantDb(trx, tenant).table('pdf_delivery_job_operations')
        .insert({ tenant, operation_id: job.operationId, attempt_id: attemptId });
    }
  }));
}

export function queuePdfAttempt(reservation: PdfDeliveryIdentity) {
  return withPdfJournal(reservation.tenant, async (knex) => {
    const next = nextPdfRecovery();
    // A ready worker can claim the durable entry before the enqueue caller returns.
    await pdfAttempts(knex, reservation.tenant)
      .where({ attempt_id: reservation.attemptId, state: 'dispatching', immediate: true })
      .update({ state: 'queued', immediate: false, lease_until: next, next_recovery_at: next });
  });
}

export async function beginDelayedPdfAttempt(
  reservation: PdfDeliveryIdentity,
  claimDispatch: () => Promise<boolean>,
) {
  const { tenant, attemptId } = reservation;
  return withPdfJournal(tenant, (knex) => knex.transaction(async (trx) => {
    const table = pdfAttempts(trx, tenant).where({ attempt_id: attemptId });
    const attempt = await table.clone().forUpdate().first('state');
    // Recovery takes the same row lock before repairing Redis. A queued row
    // proves transport could not start even if a Redis claim survived rollback.
    if (attempt?.state !== 'queued' || !await claimDispatch()) return false;
    const next = nextPdfRecovery();
    await table.update({
      state: 'dispatching', immediate: false, queued_entry: null, lease_until: next, next_recovery_at: next,
    });
    return true;
  }));
}

export async function duePdfAttempts() {
  const knex = await getAdminConnection();
  return tenantDb(knex, '__pdf_delivery_recovery__').unscoped<PdfDeliveryAttempt>(
    'pdf_delivery_attempts', 'Find due PDF attempts across tenants for the delivery worker',
  ).where('next_recovery_at', '<=', new Date()).orderBy('next_recovery_at').limit(25);
}

export async function claimPdfRecovery(attempt: PdfDeliveryAttempt) {
  return withPdfJournal(attempt.tenant, async (knex) => {
    const recovery = pdfAttempts(knex, attempt.tenant)
      .where({ attempt_id: attempt.attempt_id, state: attempt.state })
      .where('next_recovery_at', '<=', new Date());
    // This transition fences off a concurrent sender before releasing its pin.
    const expiredPreparation = attempt.state === 'prepared';
    if (expiredPreparation) recovery.where('lease_until', '<=', new Date());
    const [recovered] = await recovery.update({
      next_recovery_at: nextPdfRecovery(),
      ...(expiredPreparation ? { state: 'refusing', cleanup_only: true, failure_reason: 'preflight', lease_until: null } : {}),
    }).returning('*');
    return recovered;
  });
}

export function terminalPdfAttempt(state: AttemptState) {
  return state === 'accepted' || state === 'refused';
}

function settledPdfClaims(tenant: string, generationKey: string) {
  return withPdfJournal(tenant, (knex) => pdfAttempts(knex, tenant)
    .where({ generation_key: generationKey }).whereIn('state', ['accepted', 'refused'])
    .whereNotNull('next_recovery_at'));
}

function markPdfClaimClean(attempt: PdfDeliveryAttempt) {
  return withPdfJournal(attempt.tenant, async (knex) => {
    await pdfAttempts(knex, attempt.tenant).where({ attempt_id: attempt.attempt_id, state: attempt.state })
      .update({ next_recovery_at: null });
  });
}

export function hasUnsettledPdfOperation(tenant: string, operationId: string) {
  return getPdfOperation(tenant, operationId).then((attempt) => attempt && !terminalPdfAttempt(attempt.state));
}

export async function clearSettledPdfClaim(queue: DelayedEmailQueue, attempt: PdfDeliveryAttempt) {
  await queue.clearSettledPdf(attempt.reservation, attempt.operation_id ?? undefined);
  await markPdfClaimClean(attempt);
}

export async function clearSettledPdfClaims(queue: DelayedEmailQueue, tenant: string, generationKey: string) {
  for (const attempt of await settledPdfClaims(tenant, generationKey)) {
    await clearSettledPdfClaim(queue, attempt);
  }
}
