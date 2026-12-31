import { createTenantKnex, getAdminConnection, runWithTenant, tenantDb } from '@alga-psa/db';
import type { DelayedEmailEntry, DelayedEmailQueue, PdfDeliveryIdentity, PdfDeliveryReceipt } from '@alga-psa/email';
import type { Knex } from 'knex';

export type PdfDeliveryJob = NonNullable<Extract<PdfDeliveryIdentity, { invoiceId: string }>['job']>;
type AttemptState = 'dispatching' | 'queued' | 'uncertain' | 'accepting' | 'refusing' | 'accepted' | 'refused';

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

export function beginPdfAttempt(
  reservation: PdfDeliveryIdentity,
  operationId?: string,
  cleanupOnly = false,
  immediate = true,
) {
  const { tenant, attemptId, generationKey } = reservation;
  const job = 'invoiceId' in reservation ? reservation.job : undefined;
  return withPdfJournal(tenant, (knex) => knex.transaction(async (trx) => {
    const table = pdfAttempts(trx, tenant);
    const operations = tenantDb(trx, tenant).table('pdf_delivery_job_operations');
    const jobOperation = !cleanupOnly && job?.operationId !== operationId ? job?.operationId : undefined;
    if (jobOperation) {
      const existing = await operations.clone().where({ operation_id: jobOperation }).first('attempt_id');
      if (existing) {
        const attempt = await table.where({ attempt_id: existing.attempt_id }).first();
        if (!attempt) throw new Error('PDF delivery operation has no journal attempt');
        return { attempt, replay: true };
      }
    }
    const next = nextPdfRecovery();
    const [created] = await table.clone().insert({
      tenant,
      attempt_id: attemptId,
      operation_id: operationId ?? null,
      generation_key: generationKey,
      reservation,
      state: cleanupOnly ? 'refusing' : 'dispatching',
      immediate,
      ...(cleanupOnly ? { cleanup_only: true, failure_reason: 'refused' } : {}),
      jobs: job && !cleanupOnly ? { [job.id]: job } : {},
      lease_until: next,
      next_recovery_at: next,
    }).onConflict().ignore().returning('attempt_id');
    if (created) {
      if (jobOperation) {
        await operations.insert({ tenant, operation_id: jobOperation, attempt_id: attemptId });
      }
      return undefined;
    }
    const matchingOperation = operationId && await table.clone().where({ operation_id: operationId }).first();
    if (matchingOperation) return { attempt: matchingOperation, replay: true };
    const previous = await table.clone().where({ attempt_id: attemptId }).first()
      ?? await table.clone().where({ generation_key: generationKey, cleanup_only: false })
        .whereIn('state', ['dispatching', 'uncertain', 'accepting', 'refusing']).first();
    if (!previous) throw new Error('PDF delivery claim changed while acquiring it');
    return { attempt: previous, replay: false };
  }));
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
      .whereIn('state', ['dispatching', 'queued', 'uncertain']).update({
        state: outcome === 'failed' ? 'refusing' : 'accepting',
        receipt: outcome === 'failed' ? null : outcome,
        queued_entry: null,
        failure_reason: outcome === 'failed' ? (exhausted ? 'preflight' : 'refused') : null,
        immediate,
        lease_until: next,
        next_recovery_at: next,
      }).returning('attempt_id');
    return updated.length > 0;
  });
}

export function retainQueuedPdf(entry: DelayedEmailEntry, readyAt: number) {
  const reservation = entry.params.invoicePdfReservation;
  if (!reservation || reservation.tenant !== entry.tenantId) return Promise.resolve(false);
  // The reservation already pins the verified stored bytes. Keep the envelope
  // and rendered content for recovery without duplicating the PDF in PostgreSQL.
  const queuedEntry = {
    ...entry,
    params: {
      ...entry.params,
      attachments: entry.params.attachments?.map((attachment) => ({ ...attachment, content: '' })),
    },
  };
  return withPdfJournal(entry.tenantId, async (knex) => {
    const updated = await pdfAttempts(knex, entry.tenantId).where({ attempt_id: reservation.attemptId })
      .where((claim) => claim.where('state', 'queued').orWhere({ state: 'dispatching', immediate: true }))
      .update({
        state: 'queued', immediate: false, queued_entry: queuedEntry,
        next_recovery_at: new Date(readyAt + RECOVERY_LEASE_MS),
        lease_until: new Date(readyAt + RECOVERY_LEASE_MS),
      }).returning('attempt_id');
    return updated.length > 0;
  });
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
  claimDispatch: (reclaimQueued: boolean) => Promise<boolean>,
) {
  const { tenant, attemptId } = reservation;
  const existing = await withPdfJournal(tenant, (knex) => knex.transaction(async (trx) => {
    const table = pdfAttempts(trx, tenant).where({ attempt_id: attemptId });
    const attempt = await table.clone().forUpdate().first('state');
    if (!attempt) return undefined;
    // Recovery takes the same row lock before repairing Redis. A queued row
    // proves transport could not start even if a Redis claim survived rollback.
    if (attempt.state !== 'queued' || !await claimDispatch(true)) return false;
    const next = nextPdfRecovery();
    await table.update({
      state: 'dispatching', immediate: false, queued_entry: null, lease_until: next, next_recovery_at: next,
    });
    return true;
  }));
  if (existing !== undefined) return existing;
  // Adopt a queued message from before the migration before invoking transport.
  const operation = 'invoiceId' in reservation ? reservation.operationId : undefined;
  return await claimDispatch(false) && !await beginPdfAttempt(reservation, operation, false, false);
}

export async function duePdfAttempts() {
  const knex = await getAdminConnection();
  return tenantDb(knex, '__pdf_delivery_recovery__').unscoped<PdfDeliveryAttempt>(
    'pdf_delivery_attempts', 'Find due PDF attempts across tenants for the delivery worker',
  ).where('next_recovery_at', '<=', new Date()).orderBy('next_recovery_at').limit(25);
}

export async function claimPdfRecovery(attempt: PdfDeliveryAttempt) {
  return withPdfJournal(attempt.tenant, async (knex) => {
    const recovered = await pdfAttempts(knex, attempt.tenant)
      .where({ attempt_id: attempt.attempt_id, state: attempt.state })
      .where('next_recovery_at', '<=', new Date())
      .update({ next_recovery_at: nextPdfRecovery() }).returning('attempt_id');
    return recovered.length > 0;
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
