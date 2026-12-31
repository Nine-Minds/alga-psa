import { buildServiceRequestSubmittedPayload } from '@alga-psa/workflow-streams';
import type { EmitterContracts } from '../registryTypes';
import { IDS, NOW } from '../fixtures';

const SUBMISSION_ID = '44444444-4444-4444-8444-444444444441';
const DEFINITION_ID = '44444444-4444-4444-8444-444444444442';
const DEFINITION_VERSION_ID = '44444444-4444-4444-8444-444444444443';

export const serviceRequestContracts = {
  SERVICE_REQUEST_SUBMITTED: {
    status: 'covered',
    cases: [
      {
        site: 'server/src/lib/service-requests/submissionService.ts (succeeded)',
        ctx: { occurredAt: NOW },
        build: () =>
          buildServiceRequestSubmittedPayload({
            submissionId: SUBMISSION_ID,
            definitionId: DEFINITION_ID,
            definitionName: 'New Employee Onboarding',
            definitionVersionId: DEFINITION_VERSION_ID,
            definitionVersionNumber: 1,
            clientId: IDS.client,
            requester: {
              contactId: IDS.contact,
              userId: IDS.user,
            },
            submittedBy: {
              userId: null,
            },
            createdTicketId: IDS.ticket,
            executionStatus: 'succeeded',
            answers: {
              manager_contact_id: IDS.contact,
              employee_name: 'Jane Doe',
            },
          }),
      },
      {
        site: 'server/src/lib/service-requests/submissionService.ts (failed, on behalf)',
        ctx: { occurredAt: NOW },
        build: () =>
          buildServiceRequestSubmittedPayload({
            submissionId: SUBMISSION_ID,
            definitionId: DEFINITION_ID,
            definitionName: 'New Employee Onboarding',
            definitionVersionId: DEFINITION_VERSION_ID,
            definitionVersionNumber: 2,
            clientId: IDS.client,
            requester: {
              contactId: IDS.contact,
              userId: null,
            },
            submittedBy: {
              userId: IDS.user,
            },
            createdTicketId: null,
            executionStatus: 'failed',
            answers: {
              manager_contact_id: IDS.contact,
            },
          }),
      },
    ],
  },
} satisfies Pick<EmitterContracts, 'SERVICE_REQUEST_SUBMITTED'>;
