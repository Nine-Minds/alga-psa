import { publishEvent } from '@alga-psa/event-bus/publishers';

type ServiceRequestDefinitionSearchEventType =
  | 'SERVICE_REQUEST_DEFINITION_CREATED'
  | 'SERVICE_REQUEST_DEFINITION_UPDATED'
  | 'SERVICE_REQUEST_DEFINITION_DELETED';

export async function publishServiceRequestDefinitionSearchEvent(
  eventType: ServiceRequestDefinitionSearchEventType,
  tenant: string,
  definitionId: string,
  options: {
    userId?: string | null;
    lifecycleState?: string | null;
    changedFields?: string[];
  } = {},
): Promise<void> {
  try {
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        definitionId,
        userId: options.userId ?? undefined,
        lifecycleState: options.lifecycleState ?? undefined,
        changedFields: options.changedFields,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (eventError) {
    console.error(`[service-request-search] Failed to publish ${eventType}:`, eventError);
  }
}

export { publishServiceRequestSubmissionSearchEvent } from '@alga-psa/shared/lib/serviceRequests/submissionSearchEvents';
