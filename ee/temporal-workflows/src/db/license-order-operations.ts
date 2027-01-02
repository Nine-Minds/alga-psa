/** What an issued license does to the service request it was ordered through. */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { publishServiceRequestSubmissionSearchEvent } from '@alga-psa/shared/lib/serviceRequests/submissionSearchEvents';
import { publishServiceRequestSubmittedWorkflowEvent } from '@alga-psa/shared/lib/serviceRequests/submittedEvent';
import {
  transitionSubmission,
  type SubmissionTransitionResult,
  type TransitionedSubmissionRow,
} from '@alga-psa/shared/lib/serviceRequests/transitionSubmission';

export const LICENSE_ISSUED_PREFIX = 'license-issued-';

/** Requests older than this are not announced: SERVICE_REQUEST_SUBMITTED can start automations. */
const ANNOUNCE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Marks the order succeeded and records what was issued. Safe to repeat: the
 * history gains one entry, and the events are sent again in case an earlier run
 * stopped between its commit and publishing them. A cancelled order stays
 * cancelled but still records what was issued.
 */
export async function recordLicenseOrderIssued(
  knex: Knex,
  input: {
    tenant: string;
    submissionId: string;
    /** `license-issued-…`: the claim code or the air-gapped expiry. */
    issuedReference: string;
    /** Set by the operator script: named in the history, and nothing is announced. */
    correction?: string;
  }
): Promise<SubmissionTransitionResult> {
  const { tenant, submissionId } = input;
  const result = await transitionSubmission(knex, tenant, {
    submissionId,
    from: ['pending', 'awaiting_payment', 'failed', 'unpaid'],
    to: 'succeeded',
    executionReference: {
      value: input.issuedReference,
      keepIfPrefixed: LICENSE_ISSUED_PREFIX,
      evenWithoutTransition: true,
    },
    audit: {
      operation: 'service_request_submission_execution_succeeded',
      details: {
        execution_provider: 'license-order-stripe',
        ...(input.correction ? { correction: input.correction } : {}),
      },
    },
  });

  const { row } = result;
  if (!row) return result;

  await publishServiceRequestSubmissionSearchEvent('SERVICE_REQUEST_SUBMISSION_UPDATED', tenant, submissionId, {
    definitionId: row.definition_id,
    clientId: row.client_id,
    requesterUserId: row.submitted_by_user_id ?? row.requester_user_id ?? undefined,
    executionStatus: row.execution_status,
    changedFields: ['execution_status', 'workflow_execution_id', 'execution_error_summary'],
  });

  if (!input.correction && row.execution_status === 'succeeded') {
    await announceSubmission(knex, tenant, row);
  }
  return result;
}

/** The event's id is fixed per submission, so a request already announced is not announced again. */
async function announceSubmission(knex: Knex, tenant: string, row: TransitionedSubmissionRow): Promise<void> {
  if (!row.client_id || Date.now() - new Date(row.created_at).getTime() > ANNOUNCE_MAX_AGE_MS) return;
  const version = await tenantDb(knex, tenant).table('service_request_definition_versions')
    .where({ version_id: row.definition_version_id })
    .first<{ version_number: number; name: string } | undefined>('version_number', 'name');
  if (!version) return;

  await publishServiceRequestSubmittedWorkflowEvent(
    {
      tenant,
      submissionId: row.submission_id,
      definition: {
        definitionId: row.definition_id,
        versionId: row.definition_version_id,
        versionNumber: version.version_number,
        title: version.name,
      },
      requesterUserId: row.requester_user_id,
      submittedByUserId: row.submitted_by_user_id,
      clientId: row.client_id,
      contactId: row.contact_id,
      payload: row.submitted_payload,
    },
    'succeeded',
    row.created_ticket_id
  );
}
