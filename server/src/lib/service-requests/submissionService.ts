import type { Knex } from 'knex';
import { v5 as uuidv5 } from 'uuid';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { publishWorkflowEvent, type WorkflowActor } from '@alga-psa/event-bus/publishers';
import { buildServiceRequestSubmittedPayload } from '@alga-psa/workflow-streams';
import {
  getVisiblePublishedServiceRequestDefinitionDetail,
  type ServiceRequestPortalDefinitionDetail,
} from './portalDetail';
import { getServiceRequestExecutionProvider } from './providers/registry';
import {
  collectElementVisibilityRules,
  computeVisibleFieldKeys,
  parseVisibilityRules,
  type VisibilityContext,
} from './formVisibility';
import { collectFormFieldIssues, type FormFieldIssue } from './formValidation';
import { describeFieldValidationIssue } from '@alga-psa/ui/form-fields';
import type {
  ServiceRequestExecutionResult,
  ServiceRequestSubmissionDeleteBlockedReasonCode,
} from './providers/contracts';
import { publishServiceRequestSubmissionSearchEvent } from './searchEvents';
import { recordServiceRequestSubmissionAudit } from './submissionAudit';
import { isUniqueViolationOnIndex } from './pgUniqueConstraint';
import type { ServiceRequestRequester } from './requester';

export interface ServiceRequestSubmissionAttachmentInput {
  fieldKey: string;
  fileId: string;
  fileName?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
}

export interface SubmitPortalServiceRequestInput {
  knex: Knex;
  tenant: string;
  definitionId: string;
  /**
   * The requester's portal user; null when the requester (a client contact) has
   * no portal login. Never the MSP technician filing on their behalf.
   */
  requesterUserId: ServiceRequestRequester['requesterUserId'];
  /**
   * The MSP user who filed this on the requester's behalf. Omit/null when the
   * requester filed it themselves (client portal).
   */
  submittedByUserId?: ServiceRequestRequester['submittedByUserId'];
  clientId: string;
  contactId?: string | null;
  payload: Record<string, unknown>;
  attachments?: ServiceRequestSubmissionAttachmentInput[];
  /**
   * Opaque idempotency key generated once per rendered portal form attempt and
   * resubmitted unchanged on retries. Scoped per tenant + requester +
   * definition: a repeated key returns the already-created submission instead
   * of inserting a new row or re-running the execution provider. Optional so
   * callers without retry semantics keep their existing behavior.
   */
  clientSubmissionKey?: string | null;
}

/** Every value service_request_submissions_execution_status_check admits. */
export type ServiceRequestSubmissionExecutionStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface SubmitPortalServiceRequestResult {
  submissionId: string;
  /**
   * A fresh submission settles as pending/succeeded/failed; 'cancelled' only comes back
   * from an idempotent replay of a submission the MSP has since retired.
   */
  executionStatus: ServiceRequestSubmissionExecutionStatus;
  createdTicketId?: string;
  workflowExecutionId?: string;
  /**
   * Transient post-submit redirect target surfaced by the execution provider
   * (e.g. a Stripe Checkout URL). Not persisted on the submission.
   */
  redirectUrl?: string;
  /**
   * True when the client submission key matched an existing submission and
   * that submission's stored state was returned without executing the
   * provider again. Replays never carry a redirectUrl.
   */
  replayed?: boolean;
}

const CLIENT_SUBMISSION_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CLIENT_SUBMISSION_KEY_UNIQUE_INDEXES = [
  'service_request_submissions_client_key_unique',
  // Covers rows whose requester has no portal user (requester_user_id IS NULL).
  'service_request_submissions_submitter_client_key_unique',
];

const SERVICE_REQUEST_SUBMITTED_EVENT_NAMESPACE = '9e3f5b2a-7c4d-5e1a-8b9f-4a2c6d8e0f1b';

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

async function publishServiceRequestSubmittedWorkflowEvent(params: {
  tenant: string;
  submissionId: string;
  definitionDetail: Pick<
    ServiceRequestPortalDefinitionDetail,
    'definitionId' | 'title' | 'versionId' | 'versionNumber'
  >;
  clientId: string;
  contactId: string | null;
  requesterUserId: string | null;
  submittedByUserId: string | null;
  createdTicketId: string | null;
  executionStatus: 'succeeded' | 'failed';
  visiblePayload: Record<string, unknown>;
}): Promise<void> {
  const idempotencyKey = `service_request_submitted:${params.submissionId}`;
  const eventId = uuidv5(
    JSON.stringify([params.tenant, idempotencyKey]),
    SERVICE_REQUEST_SUBMITTED_EVENT_NAMESPACE,
  );
  const actor = resolveServiceRequestSubmissionWorkflowActor({
    submittedByUserId: params.submittedByUserId,
    requesterUserId: params.requesterUserId,
    contactId: params.contactId,
  });
  const payload = buildServiceRequestSubmittedPayload({
    submissionId: params.submissionId,
    definitionId: params.definitionDetail.definitionId,
    definitionName: params.definitionDetail.title,
    definitionVersionId: params.definitionDetail.versionId,
    definitionVersionNumber: params.definitionDetail.versionNumber,
    clientId: params.clientId,
    requester: {
      contactId: params.contactId,
      userId: params.requesterUserId,
    },
    submittedBy: {
      userId: params.submittedByUserId,
    },
    createdTicketId: params.createdTicketId,
    executionStatus: params.executionStatus,
    answers: params.visiblePayload,
  });

  try {
    await publishWorkflowEvent(
      {
        eventType: 'SERVICE_REQUEST_SUBMITTED',
        payload,
        ctx: {
          tenantId: params.tenant,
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
      `[service-request-submission] Failed to publish SERVICE_REQUEST_SUBMITTED for submission ${params.submissionId}:`,
      eventError,
    );
  }
}

interface ExistingSubmissionByClientKeyRow {
  submission_id: string;
  execution_status: ServiceRequestSubmissionExecutionStatus;
  created_ticket_id: string | null;
  workflow_execution_id: string | null;
}

function toReplayedSubmissionResult(
  row: ExistingSubmissionByClientKeyRow
): SubmitPortalServiceRequestResult {
  return {
    submissionId: row.submission_id,
    executionStatus: row.execution_status,
    createdTicketId: row.created_ticket_id ?? undefined,
    workflowExecutionId: row.workflow_execution_id ?? undefined,
    replayed: true,
  };
}

async function findSubmissionByClientKey(
  knex: Knex,
  tenant: string,
  scope: {
    requesterUserId: string | null;
    submittedByUserId: string | null;
    definitionId: string;
    clientSubmissionKey: string;
  }
): Promise<ExistingSubmissionByClientKeyRow | null> {
  const { requesterUserId, submittedByUserId } = scope;
  const row = await tenantDb(knex, tenant).table('service_request_submissions')
    .where({
      definition_id: scope.definitionId,
      client_submission_key: scope.clientSubmissionKey,
    })
    // A replay must hit whichever unique index the original row fell under:
    // the requester index, or - when the requester has no portal user - the
    // submitter index.
    .where((scopeQuery) => {
      if (requesterUserId) scopeQuery.orWhere('requester_user_id', requesterUserId);
      if (submittedByUserId) {
        scopeQuery.orWhere((submitterQuery) =>
          submitterQuery.whereNull('requester_user_id').where('submitted_by_user_id', submittedByUserId)
        );
      }
      if (!requesterUserId && !submittedByUserId) scopeQuery.whereRaw('false');
    })
    .first<ExistingSubmissionByClientKeyRow | undefined>(
      'submission_id',
      'execution_status',
      'created_ticket_id',
      'workflow_execution_id'
    );

  return row ?? null;
}

/**
 * Persists an execution-state transition and its audit event atomically: the
 * status update and the outcome audit row commit together or not at all, so a
 * submission's stored execution state can never diverge from its durable
 * history. An audit failure here propagates to the caller instead of being
 * swallowed.
 */
async function recordSubmissionExecutionOutcome(
  knex: Knex,
  tenant: string,
  args: {
    submissionId: string;
    /** The acting user: the submitter when filed on someone's behalf, else the requester. */
    actorUserId: string | null;
    executionProvider: string;
  } & (
    | {
        executionStatus: 'succeeded';
        createdTicketId?: string | null;
        workflowExecutionId?: string | null;
      }
    | {
        executionStatus: 'failed';
        errorSummary: string;
      }
  )
): Promise<void> {
  await knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);

    if (args.executionStatus === 'succeeded') {
      await db.table('service_request_submissions')
        .where({ submission_id: args.submissionId })
        .update({
          execution_status: 'succeeded',
          created_ticket_id: args.createdTicketId ?? null,
          workflow_execution_id: args.workflowExecutionId ?? null,
          execution_error_summary: null,
          updated_at: trx.fn.now(),
        });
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
      return;
    }

    await db.table('service_request_submissions')
      .where({ submission_id: args.submissionId })
      .update({
        execution_status: 'failed',
        execution_error_summary: args.errorSummary,
        updated_at: trx.fn.now(),
      });
    await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_execution_failed', {
      submissionId: args.submissionId,
      userId: args.actorUserId,
      changedData: { execution_status: 'failed' },
      details: { error_summary: args.errorSummary },
    });
  });
}

export function isClientSubmissionKeyConflict(error: unknown): boolean {
  return CLIENT_SUBMISSION_KEY_UNIQUE_INDEXES.some((index) => isUniqueViolationOnIndex(error, index));
}

/**
 * Recomputes which fields are visible for a submission, using the same shared
 * evaluator as the browser. Seeds from the definition's initial values overlaid with
 * the submitted payload. Never reads a client-supplied visible-key list.
 */
export function resolveSubmissionVisibility(
  detail: Pick<
    ServiceRequestPortalDefinitionDetail,
    'formSchema' | 'formBehaviorProvider' | 'formBehaviorConfig' | 'initialValues' | 'visibleFieldKeys'
  >,
  payload: Record<string, unknown>,
  context: VisibilityContext
): string[] {
  const fields = Array.isArray((detail.formSchema as any)?.fields)
    ? ((detail.formSchema as any).fields as any[])
    : [];
  const rules = [
    ...collectElementVisibilityRules(fields),
    ...(detail.formBehaviorProvider === 'advanced'
      ? (parseVisibilityRules(detail.formBehaviorConfig) ?? [])
      : []),
  ];
  if (rules.length === 0) {
    return detail.visibleFieldKeys;
  }
  return computeVisibleFieldKeys(fields, rules, { ...detail.initialValues, ...payload }, context);
}

export interface SubmissionValidationInput {
  formSchema: Record<string, unknown>;
  payload: Record<string, unknown>;
  attachments?: ServiceRequestSubmissionAttachmentInput[];
  visibleFieldKeys?: string[];
}

/**
 * The failures as data, so a caller that can reach a requester renders them in their language.
 * `validateSubmissionAgainstPublishedSchema` is the English rendering of the same list, kept
 * for the API and for callers with no locale to hand.
 */
export function collectSubmissionValidationIssues(
  input: SubmissionValidationInput
): FormFieldIssue[] {
  const fields = Array.isArray((input.formSchema as any)?.fields)
    ? ((input.formSchema as any).fields as any[])
    : [];
  const attachmentList = input.attachments ?? [];
  const visibleFieldKeySet = input.visibleFieldKeys ? new Set(input.visibleFieldKeys) : null;

  // The same rules the browser enforced, run again here: required-ness, per-field validation
  // rules, display blocks skipped (no answer), hidden fields skipped (never rendered).
  return collectFormFieldIssues({
    fields,
    values: input.payload,
    visibleFieldKeys: visibleFieldKeySet,
    fieldKeysWithFiles: new Set(
      attachmentList
        .map((attachment) => attachment.fieldKey)
        .filter((fieldKey): fieldKey is string => typeof fieldKey === 'string')
    ),
  });
}

/**
 * A submission the published schema rejected, with the failures still as data. The message is
 * the English rendering the API and the logs have always carried; a caller that can reach a
 * requester reads `issues` instead and says it in their language.
 */
export class ServiceRequestSubmissionValidationError extends Error {
  readonly issues: FormFieldIssue[];

  constructor(message: string, issues: FormFieldIssue[]) {
    super(message);
    this.name = 'ServiceRequestSubmissionValidationError';
    this.issues = issues;
  }
}

export function validateSubmissionAgainstPublishedSchema(
  input: SubmissionValidationInput
): string[] {
  const fields = Array.isArray((input.formSchema as any)?.fields)
    ? ((input.formSchema as any).fields as any[])
    : [];
  const issues = collectSubmissionValidationIssues(input);

  return issues.map((entry) => {
    // Messages reach the requester, so name the field by its label, not its internal key.
    if (entry.issue.rule === 'required') {
      const field = fields.find((candidate) => candidate?.key === entry.fieldKey);
      if (field?.type === 'file-upload') {
        return `Required file upload missing for "${entry.label}"`;
      }
    }
    return describeFieldValidationIssue(entry.issue, entry.label);
  });
}

export async function submitPortalServiceRequest(
  input: SubmitPortalServiceRequestInput
): Promise<SubmitPortalServiceRequestResult> {
  const {
    knex,
    tenant,
    definitionId,
    requesterUserId,
    submittedByUserId = null,
    clientId,
    contactId = null,
    payload,
    attachments = [],
    clientSubmissionKey = null,
  } = input;
  const actorUserId = submittedByUserId ?? requesterUserId;

  if (clientSubmissionKey !== null && !CLIENT_SUBMISSION_KEY_PATTERN.test(clientSubmissionKey)) {
    throw new Error('Client submission key must be a UUID');
  }

  // Idempotent replay: a repeated key from the same requester for the same
  // definition returns the stored submission (terminal or still pending) and
  // never re-runs validation, persistence, or the execution provider.
  if (clientSubmissionKey) {
    const existingSubmission = await findSubmissionByClientKey(knex, tenant, {
      requesterUserId,
      submittedByUserId,
      definitionId,
      clientSubmissionKey,
    });
    if (existingSubmission) {
      return toReplayedSubmissionResult(existingSubmission);
    }
  }

  const definitionDetail = await getVisiblePublishedServiceRequestDefinitionDetail(
    knex,
    {
      tenant,
      requesterUserId,
      clientId,
      contactId,
    },
    definitionId
  );

  if (!definitionDetail) {
    throw new Error('Service request is not visible or not published');
  }

  // Visibility is recomputed from the payload being submitted; nothing the client
  // claims about visibility is read. Hidden answers are dropped here, before the
  // insert, so persisted data, replays, and the execution provider only ever see
  // visible answers.
  const visibleFieldKeys = resolveSubmissionVisibility(definitionDetail, payload, {
    requesterUserId,
    clientId,
    contactId,
  });
  const visibleFieldKeySet = new Set(visibleFieldKeys);
  const visiblePayload = Object.fromEntries(
    Object.entries(payload).filter(([key]) => visibleFieldKeySet.has(key))
  );
  const visibleAttachments = attachments.filter((attachment) =>
    visibleFieldKeySet.has(attachment.fieldKey)
  );

  const validationInput = {
    formSchema: definitionDetail.formSchema,
    payload: visiblePayload,
    attachments: visibleAttachments,
    visibleFieldKeys,
  };
  const validationErrors = validateSubmissionAgainstPublishedSchema(validationInput);
  if (validationErrors.length > 0) {
    throw new ServiceRequestSubmissionValidationError(
      `Submission validation failed: ${validationErrors.join('; ')}`,
      collectSubmissionValidationIssues(validationInput)
    );
  }

  if (visibleAttachments.length > 0) {
    const db = tenantDb(knex, tenant);
    const attachmentFileIds = [...new Set(visibleAttachments.map((attachment) => attachment.fileId))];
    const existingFileRows = await db.table('external_files')
      .where({ is_deleted: false })
      .whereIn('file_id', attachmentFileIds)
      .select('file_id');
    const existingFileIds = new Set(existingFileRows.map((row) => row.file_id as string));
    const missingFileIds = attachmentFileIds.filter((fileId) => !existingFileIds.has(fileId));
    if (missingFileIds.length > 0) {
      throw new Error(`Submission attachments reference unknown files: ${missingFileIds.join(', ')}`);
    }
  }

  let submissionId: string;
  try {
    submissionId = await knex.transaction(async (trx) => {
      const db = tenantDb(trx, tenant);
      const [submissionRow] = await db.table('service_request_submissions')
        .insert({
          tenant,
          definition_id: definitionDetail.definitionId,
          definition_version_id: definitionDetail.versionId,
          requester_user_id: requesterUserId,
          submitted_by_user_id: submittedByUserId,
          client_id: clientId,
          contact_id: contactId,
          request_name: definitionDetail.title,
          submitted_payload: visiblePayload,
          execution_status: 'pending',
          client_submission_key: clientSubmissionKey,
        })
        .returning('submission_id');

      const submissionId: string = submissionRow.submission_id;

      if (visibleAttachments.length > 0) {
        await db.table('service_request_submission_attachments').insert(
          visibleAttachments.map((attachment) => ({
            tenant,
            submission_id: submissionId,
            field_key: attachment.fieldKey,
            file_id: attachment.fileId,
            file_name: attachment.fileName ?? null,
            mime_type: attachment.mimeType ?? null,
            file_size:
              typeof attachment.fileSize === 'number'
                ? Math.max(0, Math.floor(attachment.fileSize))
                : null,
          }))
        );
      }

      // The created audit event shares this transaction: a submission that
      // cannot record its durable history must not persist at all.
      await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_created', {
        submissionId,
        userId: actorUserId,
        changedData: { execution_status: 'pending' },
        details: {
          requester_user_id: requesterUserId,
          contact_id: contactId,
          submitted_by_user_id: submittedByUserId,
          definition_id: definitionDetail.definitionId,
          definition_version_id: definitionDetail.versionId,
          client_id: clientId,
          execution_provider: definitionDetail.executionProvider,
        },
      });

      return submissionId;
    });
  } catch (error) {
    // Concurrent same-key retry: another request won the unique index between
    // the pre-insert lookup and this insert. The transaction above (a
    // savepoint when a caller passed an outer transaction) has rolled back,
    // so load and return the winning row instead of executing the provider a
    // second time.
    if (clientSubmissionKey && isClientSubmissionKeyConflict(error)) {
      const winningSubmission = await findSubmissionByClientKey(knex, tenant, {
        requesterUserId,
        submittedByUserId,
        definitionId,
        clientSubmissionKey,
      });
      if (winningSubmission) {
        return toReplayedSubmissionResult(winningSubmission);
      }
    }
    throw error;
  }

  await publishServiceRequestSubmissionSearchEvent(
    'SERVICE_REQUEST_SUBMISSION_CREATED',
    tenant,
    submissionId,
    {
      definitionId: definitionDetail.definitionId,
      clientId,
      requesterUserId: actorUserId ?? undefined,
      executionStatus: 'pending',
      changedFields: ['request_name', 'submitted_payload', 'execution_status'],
    },
  );

  const executionProvider = getServiceRequestExecutionProvider(definitionDetail.executionProvider);
  if (!executionProvider) {
    const errorSummary = `Execution provider "${definitionDetail.executionProvider}" is not registered.`;
    await recordSubmissionExecutionOutcome(knex, tenant, {
      submissionId,
      actorUserId,
      executionProvider: definitionDetail.executionProvider,
      executionStatus: 'failed',
      errorSummary,
    });
    await publishServiceRequestSubmissionSearchEvent(
      'SERVICE_REQUEST_SUBMISSION_UPDATED',
      tenant,
      submissionId,
      {
        definitionId: definitionDetail.definitionId,
        clientId,
        requesterUserId: actorUserId ?? undefined,
        executionStatus: 'failed',
        changedFields: ['execution_status', 'execution_error_summary'],
      },
    );
    await publishServiceRequestSubmittedWorkflowEvent({
      tenant,
      submissionId,
      definitionDetail,
      clientId,
      contactId,
      requesterUserId,
      submittedByUserId,
      createdTicketId: null,
      executionStatus: 'failed',
      visiblePayload,
    });
    return {
      submissionId,
      executionStatus: 'failed',
    };
  }

  // Only the provider call itself is guarded: a provider error becomes a
  // failed outcome, but a failure while persisting the outcome (status update
  // + its mandatory audit event) must propagate to the caller rather than be
  // relabeled as a provider failure.
  let executionResult: ServiceRequestExecutionResult;
  try {
    executionResult = await executionProvider.execute({
      knex,
      tenant,
      definitionId: definitionDetail.definitionId,
      definitionVersionId: definitionDetail.versionId,
      submissionId,
      requesterUserId,
      submittedByUserId,
      clientId,
      contactId,
      payload: visiblePayload,
      formSchema: definitionDetail.formSchema,
      config: definitionDetail.executionConfig,
    });
  } catch (error) {
    executionResult = {
      status: 'failed',
      errorSummary: error instanceof Error ? error.message : 'Execution failed.',
    };
  }

  if (executionResult.status === 'succeeded') {
    await recordSubmissionExecutionOutcome(knex, tenant, {
      submissionId,
      actorUserId,
      executionProvider: definitionDetail.executionProvider,
      executionStatus: 'succeeded',
      createdTicketId: executionResult.createdTicketId ?? null,
      workflowExecutionId: executionResult.workflowExecutionId ?? null,
    });

    await publishServiceRequestSubmissionSearchEvent(
      'SERVICE_REQUEST_SUBMISSION_UPDATED',
      tenant,
      submissionId,
      {
        definitionId: definitionDetail.definitionId,
        clientId,
        requesterUserId: actorUserId ?? undefined,
        executionStatus: 'succeeded',
        changedFields: [
          'execution_status',
          'created_ticket_id',
          'workflow_execution_id',
          'execution_error_summary',
        ],
      },
    );

    await publishServiceRequestSubmittedWorkflowEvent({
      tenant,
      submissionId,
      definitionDetail,
      clientId,
      contactId,
      requesterUserId,
      submittedByUserId,
      createdTicketId: executionResult.createdTicketId ?? null,
      executionStatus: 'succeeded',
      visiblePayload,
    });

    return {
      submissionId,
      executionStatus: 'succeeded',
      createdTicketId: executionResult.createdTicketId,
      workflowExecutionId: executionResult.workflowExecutionId,
      redirectUrl: executionResult.redirectUrl,
    };
  }

  await recordSubmissionExecutionOutcome(knex, tenant, {
    submissionId,
    actorUserId,
    executionProvider: definitionDetail.executionProvider,
    executionStatus: 'failed',
    errorSummary: executionResult.errorSummary ?? 'Execution failed.',
  });
  await publishServiceRequestSubmissionSearchEvent(
    'SERVICE_REQUEST_SUBMISSION_UPDATED',
    tenant,
    submissionId,
    {
      definitionId: definitionDetail.definitionId,
      clientId,
      requesterUserId: actorUserId ?? undefined,
      executionStatus: 'failed',
      changedFields: ['execution_status', 'execution_error_summary'],
    },
  );
  await publishServiceRequestSubmittedWorkflowEvent({
    tenant,
    submissionId,
    definitionDetail,
    clientId,
    contactId,
    requesterUserId,
    submittedByUserId,
    createdTicketId: executionResult.createdTicketId ?? null,
    executionStatus: 'failed',
    visiblePayload,
  });
  return {
    submissionId,
    executionStatus: 'failed',
    createdTicketId: executionResult.createdTicketId,
    workflowExecutionId: executionResult.workflowExecutionId,
  };
}

interface SubmissionLifecycleRow {
  definition_id: string;
  client_id: string | null;
  requester_user_id: string | null;
  execution_status: string;
  workflow_execution_id: string | null;
  /** From the version the submission was filed against, not the current draft. */
  execution_provider: string;
  execution_config: Record<string, unknown> | null;
}

async function findSubmissionLifecycleRow(
  knex: Knex,
  tenant: string,
  submissionId: string
): Promise<SubmissionLifecycleRow | null> {
  const db = tenantDb(knex, tenant);
  const query = db.table('service_request_submissions as submission');
  db.tenantJoin(
    query,
    'service_request_definition_versions as version',
    'version.version_id',
    'submission.definition_version_id',
    { rootTenantColumn: 'submission.tenant' }
  );
  const row = await query
    .where({ 'submission.submission_id': submissionId })
    .first<SubmissionLifecycleRow | undefined>(
      'submission.definition_id',
      'submission.client_id',
      'submission.requester_user_id',
      'submission.execution_status',
      'submission.workflow_execution_id',
      'version.execution_provider',
      'version.execution_config'
    );

  return row ?? null;
}

/**
 * Raised when the submission's execution provider refuses to let the row be destroyed. The
 * caller shows the MSP user `reasonCode` in their own language and keeps `reason` for logs;
 * cancel stays available.
 */
export class ServiceRequestSubmissionDeleteBlockedError extends Error {
  constructor(
    readonly reason: string,
    readonly providerKey: string,
    readonly reasonCode: ServiceRequestSubmissionDeleteBlockedReasonCode
  ) {
    super(reason);
    this.name = 'ServiceRequestSubmissionDeleteBlockedError';
  }
}

/**
 * Asks the provider that executed the submission whether the row may go. A provider that
 * left state elsewhere — a Stripe checkout still to be correlated, an issued license whose
 * claim code lives on the submission — refuses here, before anything is deleted.
 */
async function assertSubmissionIsDeletable(
  tenant: string,
  submissionId: string,
  existing: SubmissionLifecycleRow
): Promise<void> {
  const provider = getServiceRequestExecutionProvider(existing.execution_provider);
  if (!provider?.getSubmissionDeleteBlocker) {
    return;
  }

  const blocker = await provider.getSubmissionDeleteBlocker({
    tenant,
    submissionId,
    executionStatus: existing.execution_status,
    workflowExecutionId: existing.workflow_execution_id,
    config: existing.execution_config ?? {},
  });

  if (blocker) {
    throw new ServiceRequestSubmissionDeleteBlockedError(
      blocker.reason,
      existing.execution_provider,
      blocker.reasonCode
    );
  }
}

/**
 * Retires a submission without destroying it: the answers, the attachments and the
 * history all stay, the execution status becomes terminal. The status update and its
 * client-visible audit event share one transaction, so a cancelled submission can never
 * exist without the history row that explains it. Returns false when the submission is
 * gone; a submission that is already cancelled is a no-op (true, nothing rewritten).
 */
export async function cancelServiceRequestSubmission(input: {
  knex: Knex;
  tenant: string;
  submissionId: string;
  cancelledBy?: string | null;
}): Promise<boolean> {
  const { knex, tenant, submissionId, cancelledBy = null } = input;

  const existing = await findSubmissionLifecycleRow(knex, tenant, submissionId);
  if (!existing) {
    return false;
  }
  if (existing.execution_status === 'cancelled') {
    return true;
  }

  await knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    await db.table('service_request_submissions')
      .where({ submission_id: submissionId })
      .update({
        execution_status: 'cancelled',
        updated_at: trx.fn.now(),
      });

    await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_cancelled', {
      submissionId,
      userId: cancelledBy,
      changedData: { execution_status: 'cancelled' },
      details: { previous_execution_status: existing.execution_status },
    });
  });

  await publishServiceRequestSubmissionSearchEvent(
    'SERVICE_REQUEST_SUBMISSION_UPDATED',
    tenant,
    submissionId,
    {
      definitionId: existing.definition_id,
      clientId: existing.client_id,
      requesterUserId: cancelledBy ?? existing.requester_user_id ?? undefined,
      executionStatus: 'cancelled',
      changedFields: ['execution_status'],
    },
  );

  return true;
}

/**
 * Removes one uploaded file: the object in the storage provider and the external_files row
 * it is recorded in. Injectable so a test can observe the decision without a provider.
 */
export type ServiceRequestSubmissionFileRemover = (
  tenant: string,
  fileId: string,
  removedBy: string
) => Promise<void>;

const removeSubmissionFileFromStorage: ServiceRequestSubmissionFileRemover = (
  tenant,
  fileId,
  removedBy
) => runWithTenant(tenant, () => StorageService.deleteFile(fileId, removedBy));

/** Enumerate FK references to external_files so a new owning relationship fails closed too. */
async function externalFileReferences(
  knex: Knex
): Promise<Array<{ table_name: string; column_name: string }>> {
  const result = await knex.raw(
    `SELECT DISTINCT cl.relname AS table_name, a.attname AS column_name
     FROM pg_constraint c JOIN pg_class cl ON cl.oid=c.conrelid
     JOIN LATERAL unnest(c.conkey, c.confkey) AS k(local_key, remote_key) ON true
     JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.local_key
     JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=k.remote_key
     WHERE c.contype='f' AND c.confrelid='external_files'::regclass AND b.attname <> 'tenant'`
  );
  return result.rows as Array<{ table_name: string; column_name: string }>;
}

/**
 * Reclaims the files a deleted submission carried. The submission and its attachment rows
 * are already gone, so anything still pointing at a file belongs to someone else and keeps
 * it: another submission's attachment (that column has no FK of its own), a document, a
 * sibling external_files row on the same stored object, or any FK reference to
 * external_files. Best effort per file — the rows are committed, and a storage provider
 * that refuses must not turn a completed delete into an error.
 */
async function removeUnreferencedSubmissionFiles(input: {
  knex: Knex;
  tenant: string;
  fileIds: string[];
  removedBy?: string | null;
  removeFile: ServiceRequestSubmissionFileRemover;
}): Promise<void> {
  const { knex, tenant, fileIds, removedBy, removeFile } = input;
  if (fileIds.length === 0) {
    return;
  }

  const db = tenantDb(knex, tenant);
  const fileRefs = await externalFileReferences(knex);

  for (const fileId of new Set(fileIds)) {
    try {
      const file = await db.table('external_files')
        .where({ file_id: fileId })
        .first<{ storage_path: string; is_deleted: boolean; uploaded_by_id: string } | undefined>(
          'storage_path',
          'is_deleted',
          'uploaded_by_id'
        );
      if (!file || file.is_deleted) {
        continue;
      }

      const stillAttached = await db.table('service_request_submission_attachments')
        .where({ file_id: fileId })
        .first();
      if (stillAttached) {
        continue;
      }

      const sharesStoredObject = await db.table('external_files')
        .where({ storage_path: file.storage_path, is_deleted: false })
        .whereNot('file_id', fileId)
        .first();
      if (sharesStoredObject) {
        continue;
      }

      const document = await db.table('documents')
        .where((builder) => {
          builder
            .where('file_id', fileId)
            .orWhere('preview_file_id', fileId)
            .orWhere('thumbnail_file_id', fileId);
        })
        .first();
      if (document) {
        continue;
      }

      let referenced = false;
      for (const ref of fileRefs) {
        if (await db.table(ref.table_name).where(ref.column_name, fileId).first()) {
          referenced = true;
          break;
        }
      }
      if (referenced) {
        continue;
      }

      await removeFile(tenant, fileId, removedBy ?? file.uploaded_by_id);
    } catch (error) {
      console.error(
        `[service-request-submission] Failed to remove file ${fileId} of a deleted submission:`,
        error,
      );
    }
  }
}

export async function deleteServiceRequestSubmission(input: {
  knex: Knex;
  tenant: string;
  submissionId: string;
  deletedBy?: string;
  /** Overridable for tests; defaults to the storage provider + external_files removal. */
  removeFile?: ServiceRequestSubmissionFileRemover;
}): Promise<boolean> {
  const {
    knex,
    tenant,
    submissionId,
    deletedBy,
    removeFile = removeSubmissionFileFromStorage,
  } = input;

  const existing = await findSubmissionLifecycleRow(knex, tenant, submissionId);

  if (!existing) {
    return false;
  }

  await assertSubmissionIsDeletable(tenant, submissionId, existing);

  let deleted = 0;
  let attachedFileIds: string[] = [];
  await knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);

    // Citus has no ON DELETE CASCADE, so every child row is removed explicitly, deepest
    // first: the per-rule results hang off the apply run, not off the submission.
    const applicationIds = await db.table('service_request_submission_applications')
      .where({ submission_id: submissionId })
      .pluck('application_id');
    if (applicationIds.length > 0) {
      await db.table('service_request_submission_application_results')
        .whereIn('application_id', applicationIds)
        .delete();
      await db.table('service_request_submission_applications')
        .where({ submission_id: submissionId })
        .delete();
    }

    // The uploads the requester made are reclaimed after the commit; their ids have to be
    // read while the attachment rows that name them are still here.
    attachedFileIds = await db.table('service_request_submission_attachments')
      .where({ submission_id: submissionId })
      .pluck<string[]>('file_id');
    await db.table('service_request_submission_attachments')
      .where({ submission_id: submissionId })
      .delete();

    const deletedRows = await db.table('service_request_submissions')
      .where({ submission_id: submissionId })
      .delete();

    deleted = Number(deletedRows ?? 0);

    if (deleted > 0) {
      // audit_logs is append-only forensics: the submission's existing history rows stay,
      // and this internal event records who removed the row they describe.
      await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_deleted', {
        submissionId,
        userId: deletedBy ?? null,
        changedData: { execution_status: existing.execution_status },
        details: {
          definition_id: existing.definition_id,
          client_id: existing.client_id,
          requester_user_id: existing.requester_user_id,
        },
      });
    }
  });

  if (deleted > 0) {
    await removeUnreferencedSubmissionFiles({
      knex,
      tenant,
      fileIds: attachedFileIds,
      removedBy: deletedBy,
      removeFile,
    });

    await publishServiceRequestSubmissionSearchEvent(
      'SERVICE_REQUEST_SUBMISSION_DELETED',
      tenant,
      submissionId,
      {
        definitionId: existing.definition_id,
        clientId: existing.client_id,
        requesterUserId: deletedBy ?? existing.requester_user_id ?? undefined,
        executionStatus: existing.execution_status,
      },
    );
  }

  return deleted > 0;
}
