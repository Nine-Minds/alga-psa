/**
 * Recovery for service request submissions left 'pending' because the process
 * running them stopped. Each one is run again through the same path as a live
 * submit (providers are safe to repeat) or settled without running it: as its
 * provider says when the side effect must not be repeated, or as failed, with a
 * reason staff can read, when it is too old or cannot be run.
 *
 * A second pass asks providers about 'awaiting_payment' submissions that are
 * due. It never executes anything, and age alone never fails them.
 */

import type { Knex } from 'knex';
import { tenantDb, type TenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { transitionSubmission } from '@alga-psa/shared/lib/serviceRequests/transitionSubmission';
import type {
  ServiceRequestAwaitingPaymentOutcome,
  ServiceRequestInterruptedOutcome,
} from './providers/contracts';
import { getServiceRequestExecutionProvider } from './providers/registry';
import { publishServiceRequestSubmittedWorkflowEvent } from '@alga-psa/shared/lib/serviceRequests/submittedEvent';
import { publishServiceRequestSubmissionSearchEvent } from './searchEvents';
import {
  EXECUTION_LEASE_MS,
  executeAndSettleSubmission,
  fromDbNow,
  publishSettlementEvents,
  recordSubmissionExecutionOutcome,
  type ExecutableSubmission,
} from './submissionExecution';

/**
 * Wait after each attempt before the next may start. The first is the live
 * submit; the three that follow are the sweep's, so four attempts in all.
 */
const RETRY_BACKOFF_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000];
export const MAX_EXECUTION_ATTEMPTS = RETRY_BACKOFF_MS.length + 1;

/**
 * Rows without a lease predate recovery, or come from a pod still on the old
 * code during a rollout. They are taken over only once clearly abandoned.
 */
const UNTRACKED_GRACE_MS = 10 * 60_000;

/** Older requests are failed rather than run: the work may no longer be wanted. */
const MAX_RECOVERY_AGE_DAYS = 7;

const DEFAULT_BATCH_SIZE = 25;

function whereRecoverable<T extends Knex.QueryBuilder>(knex: Knex, query: T): T {
  query.where({ execution_status: 'pending' }).where((due) => {
    due
      .where((leased) =>
        leased
          .where('execution_lease_until', '<', knex.fn.now())
          .where((retry) =>
            retry
              .whereNull('execution_next_retry_at')
              .orWhere('execution_next_retry_at', '<=', knex.fn.now())
          )
      )
      .orWhere((untracked) =>
        untracked
          .whereNull('execution_lease_until')
          .where('created_at', '<', fromDbNow(knex, -UNTRACKED_GRACE_MS))
      );
  });
  return query;
}

function whereAwaitingPaymentDue<T extends Knex.QueryBuilder>(knex: Knex, query: T): T {
  query.where({ execution_status: 'awaiting_payment' }).where('execution_next_retry_at', '<=', knex.fn.now());
  return query;
}

/** Narrows the maintenance fan-out to tenants with a submission due for recovery. */
export async function tenantsWithRecoverableServiceRequests(
  db: TenantDb,
  knex: Knex
): Promise<Array<{ tenant: string }>> {
  // Two queries, so that each is served by its own partial index.
  const due = await Promise.all(
    [whereRecoverable, whereAwaitingPaymentDue].map((whereDue) =>
      whereDue(
        knex,
        db.unscoped<{ tenant: string }>(
          'service_request_submissions',
          'maintenance fanout narrows service request recovery to tenants with an abandoned submission'
        )
      ).distinct('tenant')
    )
  );
  return [...new Set(due.flat().map((row) => (row as { tenant: string }).tenant))].map((tenant) => ({ tenant }));
}

interface PendingSubmissionRow {
  submission_id: string;
  definition_id: string;
  definition_version_id: string;
  requester_user_id: string | null;
  submitted_by_user_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  submitted_payload: Record<string, unknown>;
  created_ticket_id: string | null;
  workflow_execution_id: string | null;
  execution_attempts: number;
  aged_out: boolean;
}

interface VersionRow {
  version_number: number;
  name: string;
  form_schema_snapshot: Record<string, unknown>;
  execution_provider: string;
  execution_config: Record<string, unknown> | null;
}

const VERSION_COLUMNS = [
  'version_number',
  'name',
  'form_schema_snapshot',
  'execution_provider',
  'execution_config',
];

/** Null when the request's client or published form is gone. */
function toExecutableSubmission(
  tenant: string,
  row: PendingSubmissionRow,
  version: VersionRow | undefined,
  attempt: number
): ExecutableSubmission | null {
  if (!version || !row.client_id) return null;
  return {
    tenant,
    submissionId: row.submission_id,
    attempt,
    definition: {
      definitionId: row.definition_id,
      versionId: row.definition_version_id,
      versionNumber: version.version_number,
      title: version.name,
      formSchema: version.form_schema_snapshot,
      executionProvider: version.execution_provider,
      executionConfig: version.execution_config ?? {},
    },
    requesterUserId: row.requester_user_id,
    submittedByUserId: row.submitted_by_user_id,
    clientId: row.client_id,
    contactId: row.contact_id,
    payload: row.submitted_payload,
  };
}

function pendingRowColumns(trx: Knex.Transaction): Array<string | Knex.Raw> {
  return [
    'submission_id',
    'definition_id',
    'definition_version_id',
    'requester_user_id',
    'submitted_by_user_id',
    'client_id',
    'contact_id',
    'submitted_payload',
    'created_ticket_id',
    'workflow_execution_id',
    'execution_attempts',
    trx.raw('created_at < ? AS aged_out', [
      fromDbNow(trx, -MAX_RECOVERY_AGE_DAYS * 24 * 60 * 60_000),
    ]),
  ];
}

type Claim =
  | { kind: 'execute'; submission: ExecutableSubmission }
  | {
      kind: 'settled';
      outcome: ServiceRequestInterruptedOutcome;
      submission: ExecutableSubmission | null;
      row: PendingSubmissionRow;
    }
  | null;

function agedOutReason(recorded: { ticketId: string | null; workflowRunId: string | null }): string {
  return [
    `This request was left unfinished for more than ${MAX_RECOVERY_AGE_DAYS} days, so it was not run automatically.`,
    'Check whether the work is still needed before submitting it again.',
    ...(recorded.ticketId ? ['A ticket is already recorded on it.'] : []),
    ...(recorded.workflowRunId ? ['A workflow run is already recorded on it.'] : []),
  ].join(' ');
}

/**
 * Takes the oldest due submission in one short transaction: either counts a new
 * attempt on it, or settles it without running it.
 */
async function claimNextSubmission(
  knex: Knex,
  tenant: string,
  seen: Set<string>
): Promise<Claim> {
  return knex.transaction(async (trx): Promise<Claim> => {
    const db = tenantDb(trx, tenant);
    const row = await whereRecoverable(trx, db.table('service_request_submissions'))
      .whereNotIn('submission_id', [...seen])
      .orderBy('created_at', 'asc')
      .forUpdate()
      .skipLocked()
      .first<PendingSubmissionRow | undefined>(pendingRowColumns(trx));
    if (!row) return null;
    // Remembered before anything can throw, so one bad row does not stop the sweep.
    seen.add(row.submission_id);

    const version = await db.table('service_request_definition_versions')
      .where({ version_id: row.definition_version_id })
      .first<VersionRow | undefined>(VERSION_COLUMNS);

    // The live submit was the first attempt, whether or not it was counted.
    const previousAttempts = Math.max(row.execution_attempts, 1);
    const attempt = previousAttempts + 1;
    const submission = toExecutableSubmission(tenant, row, version, attempt);

    // First match wins. A provider that says how an interrupted submission ends
    // comes before the limits, so an issued license is never reported as failed.
    let outcome: ServiceRequestInterruptedOutcome | null =
      (version
        && getServiceRequestExecutionProvider(version.execution_provider)?.settleInterrupted?.({
          workflowExecutionId: row.workflow_execution_id,
        })) || null;
    if (outcome) {
      if (outcome.status === 'failed' && row.aged_out) {
        const aged = agedOutReason({ ticketId: null, workflowRunId: null });
        outcome = { status: 'failed', errorSummary: `${aged} ${outcome.errorSummary}` };
      }
    } else if (row.aged_out) {
      outcome = {
        status: 'failed',
        errorSummary: agedOutReason({
          ticketId: row.created_ticket_id,
          workflowRunId: row.workflow_execution_id,
        }),
      };
    } else if (!submission) {
      outcome = {
        status: 'failed',
        errorSummary: 'This request can no longer be run: its client or published form is gone.',
      };
    } else if (previousAttempts >= MAX_EXECUTION_ATTEMPTS) {
      outcome = {
        status: 'failed',
        errorSummary:
          `This request was tried ${MAX_EXECUTION_ATTEMPTS} times without finishing. `
          + 'Check for a ticket, workflow run or order before submitting it again.',
      };
    }

    if (outcome) {
      const recorded = {
        submissionId: row.submission_id,
        attempt: row.execution_attempts,
        actorUserId: row.submitted_by_user_id ?? row.requester_user_id,
        executionProvider: version?.execution_provider ?? 'unknown',
        createdTicketId: row.created_ticket_id,
        workflowExecutionId: row.workflow_execution_id,
      };
      await recordSubmissionExecutionOutcome(
        trx,
        tenant,
        outcome.status === 'succeeded'
          ? { ...recorded, executionStatus: 'succeeded' }
          : outcome.status === 'awaiting_payment'
            ? { ...recorded, executionStatus: 'awaiting_payment', nextCheckAt: outcome.nextCheckAt }
            : { ...recorded, executionStatus: 'failed', errorSummary: outcome.errorSummary }
      );
      return { kind: 'settled', outcome, submission, row };
    }

    const backoff = RETRY_BACKOFF_MS[attempt - 1];
    await db.table('service_request_submissions')
      .where({ submission_id: row.submission_id })
      .update({
        execution_attempts: attempt,
        execution_lease_until: fromDbNow(trx, EXECUTION_LEASE_MS),
        execution_last_attempt_at: trx.fn.now(),
        // After the last attempt only the lease holds back the sweep that gives up.
        execution_next_retry_at: backoff ? fromDbNow(trx, backoff) : null,
        updated_at: trx.fn.now(),
      });
    return { kind: 'execute', submission: submission! };
  });
}

export interface ServiceRequestRecoveryResult {
  retried: number;
  /** Settled as succeeded without running anything. */
  completed: number;
  /** Settled as failed without running anything. */
  abandoned: number;
  errors: number;
}

/** How far a check pushes a row out before it runs, so no other sweep takes it meanwhile. */
const AWAITING_PAYMENT_CLAIM_MS = EXECUTION_LEASE_MS;
/** For a row whose provider cannot be asked, e.g. one that is no longer registered. */
const AWAITING_PAYMENT_UNCHECKABLE_MS = 60 * 60_000;

/** Takes the longest-due awaiting_payment submission and reserves it for this sweep. */
async function claimAwaitingPayment(knex: Knex, tenant: string, seen: Set<string>) {
  return knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    const row = await whereAwaitingPaymentDue(trx, db.table('service_request_submissions'))
      .whereNotIn('submission_id', [...seen])
      .orderBy('execution_next_retry_at', 'asc')
      .forUpdate()
      .skipLocked()
      .first<PendingSubmissionRow | undefined>(pendingRowColumns(trx));
    if (!row) return null;
    seen.add(row.submission_id);

    await db.table('service_request_submissions')
      .where({ submission_id: row.submission_id })
      .update({ execution_next_retry_at: fromDbNow(trx, AWAITING_PAYMENT_CLAIM_MS) });
    const version = await db.table('service_request_definition_versions')
      .where({ version_id: row.definition_version_id })
      .first<VersionRow | undefined>(VERSION_COLUMNS);
    return { row, version };
  });
}

const AWAITING_PAYMENT_AUDIT = {
  succeeded: 'service_request_submission_execution_succeeded',
  failed: 'service_request_submission_execution_failed',
  unpaid: 'service_request_submission_payment_not_completed',
} as const;

async function settleAwaitingPayment(
  knex: Knex,
  tenant: string,
  row: PendingSubmissionRow,
  version: VersionRow | undefined,
  outcome: ServiceRequestAwaitingPaymentOutcome
): Promise<boolean> {
  if (outcome.status === 'awaiting_payment') {
    await tenantDb(knex, tenant).table('service_request_submissions')
      .where({ submission_id: row.submission_id, execution_status: 'awaiting_payment' })
      .update({ execution_next_retry_at: outcome.nextCheckAt });
    return false;
  }

  const { applied } = await transitionSubmission(knex, tenant, {
    submissionId: row.submission_id,
    from: ['awaiting_payment'],
    to: outcome.status,
    errorSummary: outcome.status === 'failed' ? outcome.errorSummary : null,
    audit: {
      operation: AWAITING_PAYMENT_AUDIT[outcome.status],
      details: { execution_provider: version?.execution_provider ?? 'unknown' },
    },
  });
  if (!applied) return false;

  await publishServiceRequestSubmissionSearchEvent(
    'SERVICE_REQUEST_SUBMISSION_UPDATED',
    tenant,
    row.submission_id,
    {
      definitionId: row.definition_id,
      clientId: row.client_id,
      executionStatus: outcome.status,
      changedFields: ['execution_status', 'execution_error_summary'],
    }
  );
  // Only a success is announced here. Announcing a failure would use up the request's
  // one event, and a later issued license could no longer be announced.
  const submission = toExecutableSubmission(tenant, row, version, row.execution_attempts);
  if (outcome.status === 'succeeded' && submission && !row.aged_out) {
    await publishServiceRequestSubmittedWorkflowEvent(submission, 'succeeded', row.created_ticket_id);
  }
  return true;
}

async function checkDueAwaitingPayments(
  knex: Knex,
  tenant: string,
  batchSize: number,
  result: ServiceRequestRecoveryResult
): Promise<void> {
  const seen = new Set<string>();
  for (let taken = 0; taken < batchSize; taken += 1) {
    const seenBefore = seen.size;
    try {
      const claim = await claimAwaitingPayment(knex, tenant, seen);
      if (!claim) break;
      const { row, version } = claim;

      const provider = version && getServiceRequestExecutionProvider(version.execution_provider);
      const outcome: ServiceRequestAwaitingPaymentOutcome = provider?.checkAwaitingPayment
        ? await provider.checkAwaitingPayment({
            knex,
            tenant,
            submissionId: row.submission_id,
            workflowExecutionId: row.workflow_execution_id,
          })
        : { status: 'awaiting_payment', nextCheckAt: new Date(Date.now() + AWAITING_PAYMENT_UNCHECKABLE_MS) };

      if (await settleAwaitingPayment(knex, tenant, row, version, outcome)) {
        result[outcome.status === 'succeeded' ? 'completed' : 'abandoned'] += 1;
      }
    } catch (error) {
      result.errors += 1;
      logger.error('[service-requests] Checking a submission awaiting payment failed', {
        tenant,
        submissionId: seen.size > seenBefore ? [...seen].pop() : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      if (seen.size === seenBefore) break;
    }
  }
}

/**
 * One sweep of a tenant's abandoned submissions. Rows are claimed one at a time,
 * so an interrupted sweep never spends an attempt on a submission it did not run.
 * `knex` must not be a transaction.
 */
export async function recoverPendingServiceRequestSubmissions(input: {
  knex: Knex;
  tenant: string;
  batchSize?: number;
}): Promise<ServiceRequestRecoveryResult> {
  const { knex, tenant, batchSize = DEFAULT_BATCH_SIZE } = input;
  const result: ServiceRequestRecoveryResult = { retried: 0, completed: 0, abandoned: 0, errors: 0 };
  const seen = new Set<string>();

  for (let taken = 0; taken < batchSize; taken += 1) {
    const seenBefore = seen.size;
    try {
      const claim = await claimNextSubmission(knex, tenant, seen);
      if (!claim) break;

      if (claim.kind === 'execute') {
        result.retried += 1;
        await executeAndSettleSubmission(knex, claim.submission);
        continue;
      }

      const { outcome, submission, row } = claim;
      // Awaiting payment is not an end: the second pass below picks it up.
      if (outcome.status !== 'awaiting_payment') {
        result[outcome.status === 'succeeded' ? 'completed' : 'abandoned'] += 1;
      }
      // SERVICE_REQUEST_SUBMITTED can start automations, which must not fire for
      // an old request.
      if (submission && !row.aged_out) {
        await publishSettlementEvents(submission, {
          executionStatus: outcome.status,
          createdTicketId: row.created_ticket_id,
          workflowExecutionId: row.workflow_execution_id,
        });
      } else {
        await publishServiceRequestSubmissionSearchEvent(
          'SERVICE_REQUEST_SUBMISSION_UPDATED',
          tenant,
          row.submission_id,
          {
            definitionId: row.definition_id,
            clientId: row.client_id,
            executionStatus: outcome.status,
            changedFields: ['execution_status', 'execution_error_summary'],
          }
        );
      }
    } catch (error) {
      result.errors += 1;
      logger.error('[service-requests] Recovery of a pending submission failed', {
        tenant,
        submissionId: seen.size > seenBefore ? [...seen].pop() : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      // Nothing was claimed, so the next pass would fail the same way.
      if (seen.size === seenBefore) break;
    }
  }

  await checkDueAwaitingPayments(knex, tenant, batchSize, result);

  return result;
}
