/**
 * The one guarded way a settled service request changes state. The row is locked,
 * and the status, its reason and the history entry commit together or not at all.
 * The live attempt's own outcome is fenced by attempt number instead
 * (recordSubmissionExecutionOutcome in the server).
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { ServiceRequestSubmissionExecutionStatus } from './executionStatus';
import {
  recordServiceRequestSubmissionAudit,
  type ServiceRequestSubmissionAuditOperation,
} from './submissionAudit';

export interface SubmissionTransition {
  submissionId: string;
  /** The change applies only to a row in one of these states. */
  from: readonly ServiceRequestSubmissionExecutionStatus[];
  to: ServiceRequestSubmissionExecutionStatus;
  /** Stored as the failure reason; any earlier reason is cleared when omitted. */
  errorSummary?: string | null;
  /** When an awaiting_payment row is next looked at. Null or omitted: never scheduled. */
  nextCheckAt?: Date | null;
  /** The change applies only while the row still holds this execution reference. */
  requireExecutionReference?: string;
  executionReference?: {
    value: string;
    /** A stored reference with this prefix is never replaced. */
    keepIfPrefixed: string;
    /** Record it even on a row whose status may not change (cancelled, already succeeded). */
    evenWithoutTransition?: boolean;
  };
  audit: {
    operation: ServiceRequestSubmissionAuditOperation;
    userId?: string | null;
    details?: Record<string, unknown>;
  };
}

export interface TransitionedSubmissionRow {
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
  execution_status: ServiceRequestSubmissionExecutionStatus;
  created_at: Date;
}

export interface SubmissionTransitionResult {
  applied: boolean;
  /** The row as it now stands; null when it no longer exists. */
  row: TransitionedSubmissionRow | null;
}

const ROW_COLUMNS = [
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
  'execution_status',
  'created_at',
];

export async function transitionSubmission(
  knex: Knex,
  tenant: string,
  transition: SubmissionTransition
): Promise<SubmissionTransitionResult> {
  return knex.transaction(async (trx): Promise<SubmissionTransitionResult> => {
    const db = tenantDb(trx, tenant);
    const row = (await db.table('service_request_submissions')
      .where({ submission_id: transition.submissionId })
      .forUpdate()
      .first(ROW_COLUMNS)) as unknown as TransitionedSubmissionRow | undefined;
    if (!row) return { applied: false, row: null };

    const applies =
      transition.from.includes(row.execution_status)
      && (transition.requireExecutionReference === undefined
        || row.workflow_execution_id === transition.requireExecutionReference);

    const reference = transition.executionReference;
    const newReference =
      reference
      && (applies || reference.evenWithoutTransition)
      && !row.workflow_execution_id?.startsWith(reference.keepIfPrefixed)
        ? reference.value
        : undefined;

    if (!applies && !newReference) return { applied: false, row };

    const changes: Record<string, unknown> = {
      ...(newReference ? { workflow_execution_id: newReference } : {}),
      ...(applies
        ? {
            execution_status: transition.to,
            execution_error_summary: transition.errorSummary ?? null,
            execution_lease_until: null,
            execution_next_retry_at: transition.nextCheckAt ?? null,
          }
        : {}),
    };
    await db.table('service_request_submissions')
      .where({ submission_id: transition.submissionId })
      .update({ ...changes, updated_at: trx.fn.now() });

    if (applies) {
      await recordServiceRequestSubmissionAudit(trx, tenant, transition.audit.operation, {
        submissionId: transition.submissionId,
        userId: transition.audit.userId ?? row.submitted_by_user_id ?? row.requester_user_id,
        changedData: {
          execution_status: transition.to,
          ...(newReference ? { workflow_execution_id: newReference } : {}),
        },
        details: {
          previous_execution_status: row.execution_status,
          ...(transition.errorSummary ? { error_summary: transition.errorSummary } : {}),
          ...transition.audit.details,
        },
      });
    }

    return {
      applied: applies,
      row: {
        ...row,
        workflow_execution_id: newReference ?? row.workflow_execution_id,
        execution_status: applies ? transition.to : row.execution_status,
      },
    };
  });
}
