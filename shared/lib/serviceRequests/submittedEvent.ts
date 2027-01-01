import { v5 as uuidv5 } from 'uuid';
import { publishWorkflowEvent, type WorkflowActor } from '@alga-psa/event-bus/publishers';
import { buildServiceRequestSubmittedPayload } from '../../workflow/streams/domainEventBuilders/serviceRequestEventBuilders';

const SERVICE_REQUEST_SUBMITTED_EVENT_NAMESPACE = '9e3f5b2a-7c4d-5e1a-8b9f-4a2c6d8e0f1b';

export interface SubmittedServiceRequest {
  tenant: string;
  submissionId: string;
  definition: {
    definitionId: string;
    versionId: string;
    versionNumber: number;
    title: string;
  };
  requesterUserId: string | null;
  submittedByUserId: string | null;
  clientId: string;
  contactId: string | null;
  payload: Record<string, unknown>;
}

function resolveActor(submission: SubmittedServiceRequest): WorkflowActor {
  if (submission.submittedByUserId) {
    return { actorType: 'USER', actorUserId: submission.submittedByUserId };
  }
  if (submission.requesterUserId) {
    return { actorType: 'USER', actorUserId: submission.requesterUserId };
  }
  if (submission.contactId) {
    return { actorType: 'CONTACT', actorContactId: submission.contactId };
  }
  return { actorType: 'SYSTEM' };
}

/**
 * SERVICE_REQUEST_SUBMITTED. The event id is fixed per submission, so publishing
 * it again does not announce the request twice. Never throws.
 */
export async function publishServiceRequestSubmittedWorkflowEvent(
  submission: SubmittedServiceRequest,
  executionStatus: 'succeeded' | 'failed',
  createdTicketId: string | null
): Promise<void> {
  const { tenant, submissionId, definition } = submission;
  const idempotencyKey = `service_request_submitted:${submissionId}`;
  const eventId = uuidv5(
    JSON.stringify([tenant, idempotencyKey]),
    SERVICE_REQUEST_SUBMITTED_EVENT_NAMESPACE,
  );

  try {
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
    await publishWorkflowEvent(
      {
        eventType: 'SERVICE_REQUEST_SUBMITTED',
        payload,
        ctx: {
          tenantId: tenant,
          occurredAt: new Date().toISOString(),
          actor: resolveActor(submission),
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
