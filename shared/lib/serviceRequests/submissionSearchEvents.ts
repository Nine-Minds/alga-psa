import { publishEvent } from '@alga-psa/event-bus/publishers';

type ServiceRequestSubmissionSearchEventType =
  | 'SERVICE_REQUEST_SUBMISSION_CREATED'
  | 'SERVICE_REQUEST_SUBMISSION_UPDATED'
  | 'SERVICE_REQUEST_SUBMISSION_DELETED';

/** Never throws: the write it announces is already committed. */
export async function publishServiceRequestSubmissionSearchEvent(
  eventType: ServiceRequestSubmissionSearchEventType,
  tenant: string,
  submissionId: string,
  options: {
    definitionId?: string;
    clientId?: string | null;
    requesterUserId?: string;
    executionStatus?: string;
    changedFields?: string[];
  } = {},
): Promise<void> {
  try {
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        submissionId,
        definitionId: options.definitionId,
        clientId: options.clientId ?? undefined,
        requesterUserId: options.requesterUserId,
        executionStatus: options.executionStatus,
        changedFields: options.changedFields,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (eventError) {
    console.error(`[service-request-search] Failed to publish ${eventType}:`, eventError);
  }
}
