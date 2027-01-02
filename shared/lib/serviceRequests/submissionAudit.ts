/**
 * Service request submission audit writer.
 *
 * Submission lifecycle events — creation and execution-state transitions — are
 * recorded through the shared audit_logs infrastructure so both portal and MSP
 * detail surfaces can show a durable, actor-attributed history for every
 * destination mode (store-only and ticket-only alike). It mirrors the
 * accounting audit writer (packages/db/src/lib/accountingAudit.ts): the row is
 * written inside a transaction with the owning tenant supplied explicitly.
 *
 * Audit writes are mandatory, not best-effort: callers pass the transaction
 * that carries the submission write itself, so a failed audit insert
 * propagates and rolls back the enclosing write. A stored submission can
 * therefore never exist without its durable audit history.
 */

import type { Knex } from 'knex';
import { auditLog } from '@alga-psa/db';

/**
 * Catalog of submission audit operations. Every operation must declare who may
 * see it: `client` events are shown in the client portal history, `internal`
 * events (MSP-only, e.g. answer mapping) never reach the portal. Adding an
 * operation without declaring its audience does not compile.
 */
export const SERVICE_REQUEST_SUBMISSION_AUDIT_CATALOG = {
  service_request_submission_created: { audience: 'client' },
  service_request_submission_execution_succeeded: { audience: 'client' },
  service_request_submission_execution_failed: { audience: 'client' },
  // A checkout exists and the order is waiting for the customer to pay.
  service_request_submission_awaiting_payment: { audience: 'client' },
  // The checkout ended without payment; the customer can order again.
  service_request_submission_payment_not_completed: { audience: 'client' },
  // A request an MSP user retired: the requester sees it in their portal history.
  service_request_submission_cancelled: { audience: 'client' },
  // The row is gone, so this event only ever reads back through audit_logs itself.
  service_request_submission_deleted: { audience: 'internal' },
  service_request_submission_mapping_applied: { audience: 'internal' },
  service_request_submission_mapping_field_applied: { audience: 'internal' },
  service_request_submission_mapping_field_failed: { audience: 'internal' },
} as const satisfies Record<string, { audience: 'client' | 'internal' }>;

export type ServiceRequestSubmissionAuditOperation =
  keyof typeof SERVICE_REQUEST_SUBMISSION_AUDIT_CATALOG;

export type ClientVisibleSubmissionAuditOperation = {
  [K in ServiceRequestSubmissionAuditOperation]:
    (typeof SERVICE_REQUEST_SUBMISSION_AUDIT_CATALOG)[K]['audience'] extends 'client' ? K : never;
}[ServiceRequestSubmissionAuditOperation];

export const CLIENT_VISIBLE_SUBMISSION_AUDIT_OPERATIONS = (
  Object.keys(SERVICE_REQUEST_SUBMISSION_AUDIT_CATALOG) as ServiceRequestSubmissionAuditOperation[]
).filter(
  (operation): operation is ClientVisibleSubmissionAuditOperation =>
    SERVICE_REQUEST_SUBMISSION_AUDIT_CATALOG[operation].audience === 'client'
) as readonly ClientVisibleSubmissionAuditOperation[];

export interface ServiceRequestSubmissionAuditParams {
  submissionId: string;
  /** Acting user (the requester for portal submissions). */
  userId?: string | null;
  /** Column-level state captured by this event (e.g. execution_status). */
  changedData?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

/**
 * Writes one audit event. When `knex` is already a transaction the inner
 * `knex.transaction` call becomes a savepoint, so the event joins the caller's
 * transaction and a failure rolls the whole write back. Throws on failure —
 * never swallow this from a submission write path.
 */
export async function recordServiceRequestSubmissionAudit(
  knex: Knex,
  tenant: string,
  operation: ServiceRequestSubmissionAuditOperation,
  params: ServiceRequestSubmissionAuditParams
): Promise<void> {
  await knex.transaction(async (trx) => {
    await auditLog(trx, {
      tenant: tenant,
      userId: params.userId ?? undefined,
      operation,
      tableName: 'service_request_submissions',
      recordId: params.submissionId,
      changedData: params.changedData ?? {},
      details: {
        tenant,
        ...params.details,
      },
    });
  });
}
