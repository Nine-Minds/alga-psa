import { z } from 'zod';
import { BaseDomainEventPayloadSchema, entityIdSchema, uuidSchema } from './commonEventPayloadSchemas';

export const serviceRequestSubmittedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  submissionId: uuidSchema('Service request submission ID'),
  definitionId: uuidSchema('Service request definition ID'),
  definitionName: z.string().min(1).describe('Service request definition title'),
  definitionVersionId: uuidSchema('Service request definition version ID'),
  definitionVersionNumber: z.number().int().positive().describe('Service request definition version number'),
  clientId: entityIdSchema('Client ID', 'client'),
  requester: z
    .object({
      contactId: entityIdSchema('Requester contact ID', 'contact').nullable(),
      userId: entityIdSchema('Requester user ID', 'user').nullable(),
    })
    .describe('Requester identity'),
  submittedBy: z
    .object({
      userId: entityIdSchema('Submitter user ID', 'user').nullable(),
    })
    .describe('MSP user who submitted the request on the requester\'s behalf, if any'),
  createdTicketId: entityIdSchema('Created ticket ID', 'ticket').nullable().optional(),
  executionStatus: z.enum(['succeeded', 'failed']).describe('Settled execution status of the submission'),
  answers: z
    .record(z.string(), z.unknown())
    .describe('Visible submitted form answers keyed by field key; lookup fields carry entity IDs'),
});

export type ServiceRequestSubmittedEventPayload = z.infer<typeof serviceRequestSubmittedEventPayloadSchema>;
