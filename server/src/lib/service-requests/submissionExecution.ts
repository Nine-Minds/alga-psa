/**
 * Runs a recorded submission's execution provider and settles the outcome. The
 * live submit path and the recovery sweep (submissionRecovery.ts) share this, so
 * both leave the same audit row and events behind.
 *
 * Ownership: `execution_attempts` is the fence. A writer holds one attempt
 * number, and may only settle a row that is still pending on that number. A
 * short lease tells the sweep the attempt may still be alive.
 */

import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent, type WorkflowActor } from '@alga-psa/event-bus/publishers';
import { buildServiceRequestSubmittedPayload } from '@alga-psa/workflow-streams';
import { getServiceRequestExecutionProvider } from './providers/registry';
import {
  ServiceRequestExecutionRetryLaterError,
  type ServiceRequestExecutionResult,
} from './providers/contracts';
import { publishServiceRequestSubmissionSearchEvent } from './searchEvents';
import { recordServiceRequestSubmissionAudit } from './submissionAudit';
import type { SubmitPortalServiceRequestResult } from './submissionService';

const SERVICE_REQUEST_SUBMITTED_EVENT_NAMESPACE = '9e3f5b2a-7c4d-5e1a-8b9f-4a2c6d8e0f1b';

/** How long one attempt holds a submission before the recovery sweep may take it over. */
export const EXECUTION_LEASE_MS = 2 * 60_000;

/** A database-clock instant `durationMs` from now, so every pod agrees on lease and retry times. */
export function fromDbNow(knex: Knex, durationMs: number): Knex.Raw {
  return knex.raw("now() + (? * interval '1 millisecond')", [durationMs]);
}

/** A recorded submission, with the published version it was filed against. */
export interface ExecutableSubmission {
  tenant: string;
  submissionId: string;
  /** The attempt this writer owns. */
  attempt: number;
  definition: {
    definitionId: string;
    versionId: string;
    versionNumber: number;
    title: string;
    formSchema: Record<string, unknown>;
    executionProvider: string;
    executionConfig: Record<string, unknown>;
  };
  requesterUserId: string | null;
  submittedByUserId: string | null;
  clientId: string;
  contactId: string | null;
  /** The answers as stored: already validated and filtered to what was visible. */
  payload: Record<string, unknown>;
}

function resolveServiceRequestSubmissionWorkflowActor(input: {
  submittedByUserId: string | null;
  requesterUserId: string | null;
  contactId: string | null;
}): WorkflowActor {
  if (input.submittedByUserId) {
    return { actorType: 'USER', actorUserId: input.submittedByUserId };
  }
  if (input.requesterUserId) {
    return { actorType: 'USER', actorUserId: input.requesterUserId };
  }
  if (input.contactId) {
    return { actorType: 'CONTACT', actorContactId: input.contactId };
  }
  return { actorType: 'SYSTEM' };
}

async function publishServiceRequestSubmittedWorkflowEvent(
  submission: ExecutableSubmission,
  executionStatus: 'succeeded' | 'failed',
  createdTicketId: string | null
): Promise<void> {
  const { tenant, submissionId, definition } = submission;
  const idempotencyKey = `service_request_submitted:${submissionId}`;
  const eventId = uuidv5(
    JSON.stringify([tenant, idempotencyKey]),
    SERVICE_REQUEST_SUBMITTED_EVENT_NAMESPACE,
  );
  const actor = resolveServiceRequestSubmissionWorkflowActor(submission);
  const payload = buildServiceRequestSubmittedPayload({
    submissionId,
    definitionId: definition.definitionId,
    definitionName: definition.title,
    definitionVersionId: definition.versionId,
    definitionVersionNumber: definition.versionNumber,
    clientId: submission.clientId,
    requester: {
      contactId: submission.contactId,
      userId: submission.requesterUserId,
    },
    submittedBy: {
      userId: submission.submittedByUserId,
    },
    createdTicketId,
    executionStatus,
    answers: submission.payload,
  });

  try {
    await publishWorkflowEvent(
      {
        eventType: 'SERVICE_REQUEST_SUBMITTED',
        payload,
        ctx: {
          tenantId: tenant,
          occurredAt: new Date().toISOString(),
          actor,
        },
        idempotencyKey,
      },
      { eventId },
    );
  } catch (eventError) {
    // Best-effort post-settlement publish: the submission outcome and its audit row are
    // already committed, so a transient event-bus failure must not misreport the submission.
    console.error(
      `[service-request-submission] Failed to publish SERVICE_REQUEST_SUBMITTED for submission ${submissionId}:`,
      eventError,
    );
  }
}

/** The search and workflow events that follow a committed outcome. Never throws. */
export async function publishSettlementEvents(
  submission: ExecutableSubmission,
  outcome: {
    executionStatus: 'succeeded' | 'failed';
    createdTicketId?: string | null;
    workflowExecutionId?: string | null;
  }
): Promise<void> {
  await publishServiceRequestSubmissionSearchEvent(
    'SERVICE_REQUEST_SUBMISSION_UPDATED',
    submission.tenant,
    submission.submissionId,
    {
      definitionId: submission.definition.definitionId,
      clientId: submission.clientId,
      requesterUserId: submission.submittedByUserId ?? submission.requesterUserId ?? undefined,
      executionStatus: outcome.executionStatus,
      changedFields:
        outcome.executionStatus === 'succeeded'
          ? ['execution_status', 'created_ticket_id', 'workflow_execution_id', 'execution_error_summary']
          : [
              'execution_status',
              'execution_error_summary',
              ...(outcome.createdTicketId ? ['created_ticket_id'] : []),
              ...(outcome.workflowExecutionId ? ['workflow_execution_id'] : []),
            ],
    },
  );
  await publishServiceRequestSubmittedWorkflowEvent(
    submission,
    outcome.executionStatus,
    outcome.createdTicketId ?? null
  );
}

/**
 * Records the IDs an execution produced without ever replacing one already
 * stored (an issued-license stamp must not be overwritten by its checkout).
 */
async function keepExecutionReferences(
  trx: Knex.Transaction,
  tenant: string,
  submissionId: string,
  references: { createdTicketId?: string | null; workflowExecutionId?: string | null }
): Promise<void> {
  const columns = [
    ['created_ticket_id', references.createdTicketId],
    ['workflow_execution_id', references.workflowExecutionId],
  ] as const;
  for (const [column, value] of columns) {
    if (!value) continue;
    await tenantDb(trx, tenant).table('service_request_submissions')
      .where({ submission_id: submissionId })
      .whereNull(column)
      .update({ [column]: value });
  }
}

/**
 * Persists an execution-state transition and its audit event atomically: the
 * status update and the outcome audit row commit together or not at all, so a
 * submission's stored execution state can never diverge from its durable
 * history. An audit failure here propagates to the caller instead of being
 * swallowed.
 *
 * Returns false when the writer lost the row (settled, cancelled, deleted or
 * taken over by a later attempt). It then only keeps any ticket, run or checkout
 * reference it produced; the caller must not publish anything.
 */
export async function recordSubmissionExecutionOutcome(
  knex: Knex,
  tenant: string,
  args: {
    submissionId: string;
    attempt: number;
    /** The acting user: the submitter when filed on someone's behalf, else the requester. */
    actorUserId: string | null;
    executionProvider: string;
    createdTicketId?: string | null;
    /** For a failure: the FAILED run a launch error left behind, so it can be found. */
    workflowExecutionId?: string | null;
  } & (
    | { executionStatus: 'succeeded' }
    | { executionStatus: 'failed'; errorSummary: string }
  )
): Promise<boolean> {
  return knex.transaction(async (trx) => {
    const settled = await tenantDb(trx, tenant).table('service_request_submissions')
      .where({
        submission_id: args.submissionId,
        execution_status: 'pending',
        execution_attempts: args.attempt,
      })
      .update({
        execution_status: args.executionStatus,
        execution_error_summary: args.executionStatus === 'failed' ? args.errorSummary : null,
        execution_lease_until: null,
        execution_next_retry_at: null,
        updated_at: trx.fn.now(),
      });

    await keepExecutionReferences(trx, tenant, args.submissionId, args);
    if (!settled) return false;

    if (args.executionStatus === 'succeeded') {
      await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_execution_succeeded', {
        submissionId: args.submissionId,
        userId: args.actorUserId,
        changedData: {
          execution_status: 'succeeded',
          created_ticket_id: args.createdTicketId ?? null,
          workflow_execution_id: args.workflowExecutionId ?? null,
        },
        details: { execution_provider: args.executionProvider },
      });
      return true;
    }

    await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_execution_failed', {
      submissionId: args.submissionId,
      userId: args.actorUserId,
      changedData: {
        execution_status: 'failed',
        ...(args.createdTicketId ? { created_ticket_id: args.createdTicketId } : {}),
        ...(args.workflowExecutionId ? { workflow_execution_id: args.workflowExecutionId } : {}),
      },
      details: { error_summary: args.errorSummary },
    });
    return true;
  });
}

/** The submission as it is stored, for a writer that lost the row. */
export async function readSettledSubmission(
  knex: Knex,
  tenant: string,
  submissionId: string
): Promise<SubmitPortalServiceRequestResult> {
  const row = await tenantDb(knex, tenant).table('service_request_submissions')
    .where({ submission_id: submissionId })
    .first('execution_status', 'created_ticket_id', 'workflow_execution_id');
  return {
    submissionId,
    // A missing row was deleted by the MSP, which retires the request like a cancel.
    executionStatus: row?.execution_status ?? 'cancelled',
    createdTicketId: row?.created_ticket_id ?? undefined,
    workflowExecutionId: row?.workflow_execution_id ?? undefined,
  };
}

/**
 * Confirms this writer still owns the submission and renews its lease. Must
 * succeed before a provider is called: a process paused after committing may
 * wake once the sweep has taken the row over.
 */
async function renewAttemptLease(knex: Knex, submission: ExecutableSubmission): Promise<boolean> {
  const renewed = await tenantDb(knex, submission.tenant).table('service_request_submissions')
    .where({
      submission_id: submission.submissionId,
      execution_status: 'pending',
      execution_attempts: submission.attempt,
    })
    .update({
      execution_lease_until: fromDbNow(knex, EXECUTION_LEASE_MS),
      execution_last_attempt_at: knex.fn.now(),
    });
  return Boolean(renewed);
}

/**
 * One execution attempt: call the provider, record what it said, publish.
 * A provider that returns `failed` settles the submission; only an attempt that
 * never records an outcome is retried by the sweep.
 */
export async function executeAndSettleSubmission(
  knex: Knex,
  submission: ExecutableSubmission,
  /** Sees the provider's result before it is persisted, for a caller's failure handling. */
  onProviderResult?: (result: ServiceRequestExecutionResult) => void
): Promise<SubmitPortalServiceRequestResult> {
  const { tenant, submissionId, definition } = submission;

  if (!(await renewAttemptLease(knex, submission))) {
    return readSettledSubmission(knex, tenant, submissionId);
  }

  // Only the provider call itself is guarded: a provider error becomes a
  // failed outcome, but a failure while persisting the outcome (status update
  // + its mandatory audit event) must propagate to the caller rather than be
  // relabeled as a provider failure.
  let result: ServiceRequestExecutionResult;
  const executionProvider = getServiceRequestExecutionProvider(definition.executionProvider);
  if (!executionProvider) {
    result = {
      status: 'failed',
      errorSummary: `Execution provider "${definition.executionProvider}" is not registered.`,
    };
  } else {
    try {
      result = await executionProvider.execute({
        knex,
        tenant,
        definitionId: definition.definitionId,
        definitionVersionId: definition.versionId,
        submissionId,
        requesterUserId: submission.requesterUserId,
        submittedByUserId: submission.submittedByUserId,
        clientId: submission.clientId,
        contactId: submission.contactId,
        payload: submission.payload,
        formSchema: definition.formSchema,
        config: definition.executionConfig,
      });
    } catch (error) {
      if (error instanceof ServiceRequestExecutionRetryLaterError) {
        // Left pending: the sweep looks again once the lease and backoff pass.
        await knex.transaction((trx) => keepExecutionReferences(trx, tenant, submissionId, error.references));
        return { submissionId, executionStatus: 'pending', ...error.references };
      }
      result = {
        status: 'failed',
        errorSummary: error instanceof Error ? error.message : 'Execution failed.',
      };
    }
  }

  onProviderResult?.(result);

  const outcome = {
    submissionId,
    attempt: submission.attempt,
    actorUserId: submission.submittedByUserId ?? submission.requesterUserId,
    executionProvider: definition.executionProvider,
    createdTicketId: result.createdTicketId ?? null,
    workflowExecutionId: result.workflowExecutionId ?? null,
  };
  const settled = await recordSubmissionExecutionOutcome(
    knex,
    tenant,
    result.status === 'succeeded'
      ? { ...outcome, executionStatus: 'succeeded' }
      : { ...outcome, executionStatus: 'failed', errorSummary: result.errorSummary ?? 'Execution failed.' }
  );
  if (!settled) {
    return readSettledSubmission(knex, tenant, submissionId);
  }

  await publishSettlementEvents(submission, {
    executionStatus: result.status,
    createdTicketId: result.createdTicketId,
    workflowExecutionId: result.workflowExecutionId,
  });

  return {
    submissionId,
    executionStatus: result.status,
    createdTicketId: result.createdTicketId,
    workflowExecutionId: result.workflowExecutionId,
    ...(result.status === 'succeeded' ? { redirectUrl: result.redirectUrl } : {}),
  };
}
