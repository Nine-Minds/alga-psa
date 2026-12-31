import { builtWorkflowPayload } from '@alga-psa/event-schemas';
import type { z } from 'zod';
import type { serviceRequestSubmittedEventPayloadSchema } from '@alga-psa/event-schemas';

export type ServiceRequestSubmittedPayloadParams = Omit<
  z.infer<typeof serviceRequestSubmittedEventPayloadSchema>,
  'tenantId' | 'occurredAt'
>;

export const buildServiceRequestSubmittedPayload = (params: ServiceRequestSubmittedPayloadParams) =>
  builtWorkflowPayload('SERVICE_REQUEST_SUBMITTED', { ...params });
