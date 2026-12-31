import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildWorkflowPayload,
  serviceRequestSubmittedEventPayloadSchema,
  workflowEventPayloadSchemas,
} from '@alga-psa/event-schemas';
import {
  WORKFLOW_BUNDLE_FORMAT,
  WORKFLOW_BUNDLE_FORMAT_VERSION_V1,
  assertWorkflowBundleWorkflowKey,
  type WorkflowBundleV1,
} from '../../bundle/workflowBundleV1';
import { workflowDefinitionSchema, type WorkflowDefinition } from '../types';
import { registerDefaultNodes } from '../nodes/registerDefaultNodes';
import { getNodeTypeRegistry } from '../registries/nodeTypeRegistry';
import { getActionRegistryV2 } from '../registries/actionRegistry';
import { registerEmailActions } from '../actions/businessOperations/email';
import { validateWorkflowDefinition } from '../validation/publishValidation';
import { simulateWorkflowDefinition } from '../simulation/simulator';

const repoRoot = path.resolve(__dirname, '../../../../');
const bundlePath = path.join(
  repoRoot,
  'ee/test-data/workflow-bundles/service-request-email-selected-manager.v1.json',
);

const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8')) as WorkflowBundleV1;

const TARGET_DEFINITION_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_DEFINITION_ID = '00000000-0000-4000-8000-000000000002';
const MANAGER_CONTACT_ID = '11111111-1111-4111-8111-111111111111';
const SUBMISSION_ID = '22222222-2222-4222-8222-222222222222';
const VERSION_ID = '33333333-3333-4333-8333-333333333333';
const CLIENT_ID = '44444444-4444-4444-8444-444444444444';
const REQUESTER_CONTACT_ID = '55555555-5555-4555-8555-555555555555';
const REQUESTER_USER_ID = '66666666-6666-4666-8666-666666666666';
const TICKET_ID = '77777777-7777-4777-8777-777777777777';
const TENANT_ID = '88888888-8888-4888-8888-888888888888';

describe('service-request-email-selected-manager.v1.json workflow bundle', () => {
  beforeAll(() => {
    if (!getNodeTypeRegistry().get('action.call')) {
      registerDefaultNodes();
    }
    if (!getActionRegistryV2().get('email.send', 1)) {
      registerEmailActions();
    }
  });

  it('conforms to the v1 workflow bundle structure and passes workflow definition + publish validation', () => {
    expect(bundle.format).toBe(WORKFLOW_BUNDLE_FORMAT);
    expect(bundle.formatVersion).toBe(WORKFLOW_BUNDLE_FORMAT_VERSION_V1);
    expect(bundle.workflows).toHaveLength(1);

    const wf = bundle.workflows[0];
    assertWorkflowBundleWorkflowKey(wf.key);
    expect(wf.metadata.name).toBe('Email the selected manager');
    expect(wf.metadata.trigger).toEqual({ type: 'event', eventName: 'SERVICE_REQUEST_SUBMITTED' });
    expect(wf.metadata.payloadSchemaRef).toBe('payload.ServiceRequestSubmitted.v1');
    expect(workflowEventPayloadSchemas['payload.ServiceRequestSubmitted.v1']).toBeDefined();

    const parsedDefinition = workflowDefinitionSchema.parse(wf.draft.definition);
    const publishValidation = validateWorkflowDefinition(parsedDefinition);
    expect(publishValidation.errors).toEqual([]);
    expect(publishValidation.ok).toBe(true);
  });

  it('simulates cleanly for a matching definitionId and targets payload.answers.manager_contact_id via email.send contacts', async () => {
    const definition = workflowDefinitionSchema.parse(bundle.workflows[0].draft.definition) as WorkflowDefinition;
    const payload = buildWorkflowPayload(
      {
        submissionId: SUBMISSION_ID,
        definitionId: TARGET_DEFINITION_ID,
        definitionName: 'New Employee Onboarding',
        definitionVersionId: VERSION_ID,
        definitionVersionNumber: 1,
        clientId: CLIENT_ID,
        requester: {
          contactId: REQUESTER_CONTACT_ID,
          userId: REQUESTER_USER_ID,
        },
        submittedBy: {
          userId: null,
        },
        createdTicketId: TICKET_ID,
        executionStatus: 'succeeded',
        answers: {
          manager_contact_id: MANAGER_CONTACT_ID,
          summary: 'Provision laptop and M365 license for Jane Doe',
        },
      },
      {
        tenantId: TENANT_ID,
        occurredAt: '2026-12-07T07:00:00.000Z',
        actor: { actorType: 'USER', actorUserId: REQUESTER_USER_ID },
      },
    );

    expect(serviceRequestSubmittedEventPayloadSchema.safeParse(payload).success).toBe(true);

    const simulation = await simulateWorkflowDefinition({
      definition,
      payload,
    });

    expect(simulation.status).toBe('completed');
    expect(simulation.errors).toEqual([]);

    const branchEntry = simulation.trace.find((entry) => entry.stepId === 'if-target-definition');
    expect(branchEntry?.branchTaken).toBe('then');

    const emailEntry = simulation.trace.find((entry) => entry.stepId === 'email-selected-manager');
    expect(emailEntry).toBeDefined();
    expect(emailEntry?.evaluatedInput).toEqual({
      contacts: [MANAGER_CONTACT_ID],
      subject: 'Service request submitted: New Employee Onboarding',
      text: `A service request (New Employee Onboarding) was submitted with status succeeded (Ticket ID: ${TICKET_ID}). Details: Provision laptop and M365 license for Jane Doe`,
      on_no_recipients: 'skip',
      idempotency_key: `service-request-email-selected-manager:${SUBMISSION_ID}`,
    });

    // Confirm resolved input passes email.send's Zod inputSchema as well.
    const emailAction = getActionRegistryV2().get('email.send', 1)!;
    expect(emailAction.inputSchema.safeParse(emailEntry?.evaluatedInput).success).toBe(true);
  });

  it('skips sending when definitionId does not match the configured form', async () => {
    const definition = workflowDefinitionSchema.parse(bundle.workflows[0].draft.definition) as WorkflowDefinition;
    const payload = buildWorkflowPayload(
      {
        submissionId: SUBMISSION_ID,
        definitionId: OTHER_DEFINITION_ID,
        definitionName: 'Unrelated Form',
        definitionVersionId: VERSION_ID,
        definitionVersionNumber: 1,
        clientId: CLIENT_ID,
        requester: {
          contactId: REQUESTER_CONTACT_ID,
          userId: REQUESTER_USER_ID,
        },
        submittedBy: {
          userId: null,
        },
        createdTicketId: null,
        executionStatus: 'succeeded',
        answers: {
          manager_contact_id: MANAGER_CONTACT_ID,
        },
      },
      {
        tenantId: TENANT_ID,
        occurredAt: '2026-12-07T07:00:00.000Z',
        actor: { actorType: 'USER', actorUserId: REQUESTER_USER_ID },
      },
    );

    const simulation = await simulateWorkflowDefinition({
      definition,
      payload,
    });

    expect(simulation.status).toBe('completed');
    expect(simulation.errors).toEqual([]);
    const branchEntry = simulation.trace.find((entry) => entry.stepId === 'if-target-definition');
    expect(branchEntry?.branchTaken).toBe('else');
    expect(simulation.trace.some((entry) => entry.stepId === 'email-selected-manager')).toBe(false);
  });
});
