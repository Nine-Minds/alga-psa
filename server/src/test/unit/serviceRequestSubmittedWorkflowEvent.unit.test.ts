import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import {
  buildWorkflowPayload,
  serviceRequestSubmittedEventPayloadSchema,
} from '@alga-psa/event-schemas';

const mocks = vi.hoisted(() => ({
  getVisiblePublishedServiceRequestDefinitionDetail: vi.fn(),
  getServiceRequestExecutionProvider: vi.fn(),
  publishServiceRequestSubmissionSearchEvent: vi.fn(),
  recordServiceRequestSubmissionAudit: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  findInvalidLookupAnswers: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (knex: any) => ({
    table: (tableName: string) => knex(tableName),
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => mocks.publishWorkflowEvent(...args),
}));

vi.mock('../../lib/service-requests/portalDetail', () => ({
  getVisiblePublishedServiceRequestDefinitionDetail: (...args: unknown[]) =>
    mocks.getVisiblePublishedServiceRequestDefinitionDetail(...args),
}));

vi.mock('../../lib/service-requests/providers/registry', () => ({
  getServiceRequestExecutionProvider: (...args: unknown[]) =>
    mocks.getServiceRequestExecutionProvider(...args),
}));

vi.mock('../../lib/service-requests/searchEvents', () => ({
  publishServiceRequestSubmissionSearchEvent: (...args: unknown[]) =>
    mocks.publishServiceRequestSubmissionSearchEvent(...args),
}));

// The manager picker is a lookup: its answer is re-checked against the requester's client in the
// database. The fake knex holds no contacts, so the check itself is stubbed and asserted on.
vi.mock('../../lib/service-requests/lookupFields', () => ({
  findInvalidLookupAnswers: (...args: unknown[]) => mocks.findInvalidLookupAnswers(...args),
}));

vi.mock('../../lib/service-requests/submissionAudit', () => ({
  recordServiceRequestSubmissionAudit: (...args: unknown[]) =>
    mocks.recordServiceRequestSubmissionAudit(...args),
}));

import { submitPortalServiceRequest } from '../../lib/service-requests/submissionService';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const DEFINITION_ID = '22222222-2222-4222-8222-222222222222';
const VERSION_ID = '33333333-3333-4333-8333-333333333333';
const SUBMISSION_ID = '44444444-4444-4444-8444-444444444444';
const CLIENT_ID = '55555555-5555-4555-8555-555555555555';
const CONTACT_ID = '66666666-6666-4666-8666-666666666666';
const REQUESTER_USER_ID = '77777777-7777-4777-8777-777777777777';
const SUBMITTER_USER_ID = '88888888-8888-4888-8888-888888888888';
const MANAGER_CONTACT_ID = '99999999-9999-4999-8999-999999999999';
const CREATED_TICKET_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_SUBMISSION_KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeDefinitionDetail(overrides: Record<string, unknown> = {}) {
  return {
    definitionId: DEFINITION_ID,
    versionId: VERSION_ID,
    versionNumber: 3,
    title: 'New Employee Onboarding',
    description: 'Onboard a new hire',
    icon: null,
    formSchema: {
      fields: [
        { key: 'employee_name', label: 'Employee Name', type: 'text', required: true },
        {
          key: 'manager_contact_id',
          label: 'Manager',
          type: 'lookup',
          lookup: { entity: 'contact', scope: 'requester-client' },
          required: true,
        },
        {
          key: 'secret_admin_note',
          label: 'Secret Note',
          type: 'text',
          visibleWhen: { fieldKey: 'employee_name', operator: 'equals', value: '__never__' },
        },
      ],
    },
    initialValues: {},
    visibleFieldKeys: ['employee_name', 'manager_contact_id'],
    executionProvider: 'ticket',
    executionConfig: {},
    formBehaviorProvider: 'basic',
    formBehaviorConfig: {},
    ...overrides,
  };
}

function makeFakeKnex(options: {
  existingByClientKey?: Record<string, unknown> | null;
  insertError?: unknown;
  existingAfterConflict?: Record<string, unknown> | null;
} = {}) {
  let lookupCount = 0;
  const queryBuilder = () => {
    const qb: Record<string, any> = {
      where: () => qb,
      orWhere: () => qb,
      whereNull: () => qb,
      forUpdate: () => qb,
      whereRaw: () => qb,
      whereIn: () => qb,
      select: async () => [],
      first: async () => {
        lookupCount += 1;
        if (lookupCount === 1) return options.existingByClientKey ?? undefined;
        return options.existingAfterConflict ?? undefined;
      },
      insert: () => ({
        returning: async () => {
          if (options.insertError) throw options.insertError;
          return [{ submission_id: SUBMISSION_ID }];
        },
      }),
      update: async () => 1,
    };
    return qb;
  };

  const knexFn: any = () => queryBuilder();
  knexFn.fn = { now: () => 'NOW()' };
  knexFn.raw = () => 'RAW';
  knexFn.transaction = async (cb: (trx: any) => Promise<unknown>) => cb(knexFn);
  return knexFn as Knex;
}

describe('SERVICE_REQUEST_SUBMITTED workflow event emission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getVisiblePublishedServiceRequestDefinitionDetail.mockResolvedValue(makeDefinitionDetail());
    mocks.publishServiceRequestSubmissionSearchEvent.mockResolvedValue(undefined);
    mocks.recordServiceRequestSubmissionAudit.mockResolvedValue(undefined);
    mocks.publishWorkflowEvent.mockResolvedValue(undefined);
    mocks.findInvalidLookupAnswers.mockResolvedValue([]);
  });

  it('emits SERVICE_REQUEST_SUBMITTED once after succeeded settlement with visible answers only and valid schema payload', async () => {
    const callOrder: string[] = [];
    mocks.recordServiceRequestSubmissionAudit.mockImplementation(async (_trx, _tenant, eventType) => {
      callOrder.push(`audit:${eventType}`);
    });
    mocks.publishServiceRequestSubmissionSearchEvent.mockImplementation(async (eventType) => {
      callOrder.push(`search:${eventType}`);
    });
    mocks.publishWorkflowEvent.mockImplementation(async () => {
      callOrder.push('workflow:SERVICE_REQUEST_SUBMITTED');
    });
    mocks.getServiceRequestExecutionProvider.mockReturnValue({
      execute: vi.fn().mockImplementation(async () => {
        callOrder.push('provider:execute');
        return { status: 'succeeded', createdTicketId: CREATED_TICKET_ID };
      }),
    });

    const result = await submitPortalServiceRequest({
      knex: makeFakeKnex(),
      tenant: TENANT_ID,
      definitionId: DEFINITION_ID,
      requesterUserId: REQUESTER_USER_ID,
      clientId: CLIENT_ID,
      contactId: CONTACT_ID,
      payload: {
        employee_name: 'Jane Doe',
        manager_contact_id: MANAGER_CONTACT_ID,
        secret_admin_note: 'should-be-stripped',
        injected_extra: 'also-stripped',
      },
    });

    expect(result).toEqual({
      submissionId: SUBMISSION_ID,
      executionStatus: 'succeeded',
      createdTicketId: CREATED_TICKET_ID,
      workflowExecutionId: undefined,
      redirectUrl: undefined,
    });

    // Ordering: insert + created search -> execute -> outcome audit -> updated search -> workflow event
    expect(callOrder).toEqual([
      'audit:service_request_submission_created',
      'search:SERVICE_REQUEST_SUBMISSION_CREATED',
      'provider:execute',
      'audit:service_request_submission_execution_succeeded',
      'search:SERVICE_REQUEST_SUBMISSION_UPDATED',
      'workflow:SERVICE_REQUEST_SUBMITTED',
    ]);

    // The chosen manager is a contact id, validated for the requester's own client before it is stored.
    expect(mocks.findInvalidLookupAnswers).toHaveBeenCalledTimes(1);
    const [, lookupTenant, , lookupPayload, lookupRequester] = mocks.findInvalidLookupAnswers.mock.calls[0];
    expect(lookupTenant).toBe(TENANT_ID);
    expect(lookupPayload).toMatchObject({ manager_contact_id: MANAGER_CONTACT_ID });
    expect(lookupRequester).toEqual({ clientId: CLIENT_ID, contactId: CONTACT_ID });

    expect(mocks.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    const [params, options] = mocks.publishWorkflowEvent.mock.calls[0];
    expect(params.eventType).toBe('SERVICE_REQUEST_SUBMITTED');
    expect(params.idempotencyKey).toBe(`service_request_submitted:${SUBMISSION_ID}`);
    expect(params.ctx.tenantId).toBe(TENANT_ID);
    expect(params.ctx.actor).toEqual({ actorType: 'USER', actorUserId: REQUESTER_USER_ID });
    expect(options?.eventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );

    expect(params.payload).toEqual({
      submissionId: SUBMISSION_ID,
      definitionId: DEFINITION_ID,
      definitionName: 'New Employee Onboarding',
      definitionVersionId: VERSION_ID,
      definitionVersionNumber: 3,
      clientId: CLIENT_ID,
      requester: {
        contactId: CONTACT_ID,
        userId: REQUESTER_USER_ID,
      },
      submittedBy: {
        userId: null,
      },
      createdTicketId: CREATED_TICKET_ID,
      executionStatus: 'succeeded',
      answers: {
        employee_name: 'Jane Doe',
        manager_contact_id: MANAGER_CONTACT_ID,
      },
    });

    // Validate assembled workflow payload against canonical Zod schema
    const fullPayload = buildWorkflowPayload(params.payload, params.ctx);
    expect(serviceRequestSubmittedEventPayloadSchema.safeParse(fullPayload).success).toBe(true);
  });

  it('emits SERVICE_REQUEST_SUBMITTED with failed status when execution provider throws or returns failed', async () => {
    mocks.getServiceRequestExecutionProvider.mockReturnValue({
      execute: vi.fn().mockRejectedValue(new Error('downstream timeout')),
    });

    const result = await submitPortalServiceRequest({
      knex: makeFakeKnex(),
      tenant: TENANT_ID,
      definitionId: DEFINITION_ID,
      requesterUserId: null,
      submittedByUserId: SUBMITTER_USER_ID,
      clientId: CLIENT_ID,
      contactId: CONTACT_ID,
      payload: {
        employee_name: 'John Smith',
        manager_contact_id: MANAGER_CONTACT_ID,
      },
    });

    expect(result).toMatchObject({
      submissionId: SUBMISSION_ID,
      executionStatus: 'failed',
    });

    expect(mocks.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    const [params] = mocks.publishWorkflowEvent.mock.calls[0];
    expect(params.ctx.actor).toEqual({ actorType: 'USER', actorUserId: SUBMITTER_USER_ID });
    expect(params.payload).toMatchObject({
      submissionId: SUBMISSION_ID,
      executionStatus: 'failed',
      createdTicketId: null,
      requester: { contactId: CONTACT_ID, userId: null },
      submittedBy: { userId: SUBMITTER_USER_ID },
      answers: {
        employee_name: 'John Smith',
        manager_contact_id: MANAGER_CONTACT_ID,
      },
    });
    expect(
      serviceRequestSubmittedEventPayloadSchema.safeParse(
        buildWorkflowPayload(params.payload, params.ctx)
      ).success
    ).toBe(true);
  });

  it('emits SERVICE_REQUEST_SUBMITTED with failed status when execution provider is unregistered and derives CONTACT / SYSTEM actor fallback', async () => {
    mocks.getServiceRequestExecutionProvider.mockReturnValue(undefined);

    const contactOnlyResult = await submitPortalServiceRequest({
      knex: makeFakeKnex(),
      tenant: TENANT_ID,
      definitionId: DEFINITION_ID,
      requesterUserId: null,
      clientId: CLIENT_ID,
      contactId: CONTACT_ID,
      payload: {
        employee_name: 'Contact Only',
        manager_contact_id: MANAGER_CONTACT_ID,
      },
    });
    expect(contactOnlyResult.executionStatus).toBe('failed');
    expect(mocks.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    expect(mocks.publishWorkflowEvent.mock.calls[0][0].ctx.actor).toEqual({
      actorType: 'CONTACT',
      actorContactId: CONTACT_ID,
    });
    expect(mocks.publishWorkflowEvent.mock.calls[0][0].payload).toMatchObject({
      executionStatus: 'failed',
      createdTicketId: null,
    });

    mocks.publishWorkflowEvent.mockClear();
    await submitPortalServiceRequest({
      knex: makeFakeKnex(),
      tenant: TENANT_ID,
      definitionId: DEFINITION_ID,
      requesterUserId: null,
      clientId: CLIENT_ID,
      contactId: null,
      payload: {
        employee_name: 'System Fallback',
        manager_contact_id: MANAGER_CONTACT_ID,
      },
    });
    expect(mocks.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    expect(mocks.publishWorkflowEvent.mock.calls[0][0].ctx.actor).toEqual({
      actorType: 'SYSTEM',
    });
  });

  it('does not re-emit SERVICE_REQUEST_SUBMITTED or search events on idempotent clientSubmissionKey replay', async () => {
    const result = await submitPortalServiceRequest({
      knex: makeFakeKnex({
        existingByClientKey: {
          submission_id: SUBMISSION_ID,
          execution_status: 'succeeded',
          created_ticket_id: CREATED_TICKET_ID,
          workflow_execution_id: null,
        },
      }),
      tenant: TENANT_ID,
      definitionId: DEFINITION_ID,
      requesterUserId: REQUESTER_USER_ID,
      clientId: CLIENT_ID,
      contactId: CONTACT_ID,
      clientSubmissionKey: CLIENT_SUBMISSION_KEY,
      payload: {
        employee_name: 'Jane Doe',
        manager_contact_id: MANAGER_CONTACT_ID,
      },
    });

    expect(result).toEqual({
      submissionId: SUBMISSION_ID,
      executionStatus: 'succeeded',
      createdTicketId: CREATED_TICKET_ID,
      workflowExecutionId: undefined,
      replayed: true,
    });
    expect(mocks.publishWorkflowEvent).not.toHaveBeenCalled();
    expect(mocks.publishServiceRequestSubmissionSearchEvent).not.toHaveBeenCalled();
  });

  it('does not corrupt or fail an already-committed submission when workflow event publishing throws', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getServiceRequestExecutionProvider.mockReturnValue({
      execute: vi.fn().mockResolvedValue({
        status: 'succeeded',
        createdTicketId: CREATED_TICKET_ID,
      }),
    });
    mocks.publishWorkflowEvent.mockRejectedValue(new Error('Redis stream unavailable'));

    try {
      const result = await submitPortalServiceRequest({
        knex: makeFakeKnex(),
        tenant: TENANT_ID,
        definitionId: DEFINITION_ID,
        requesterUserId: REQUESTER_USER_ID,
        clientId: CLIENT_ID,
        contactId: CONTACT_ID,
        payload: {
          employee_name: 'Jane Doe',
          manager_contact_id: MANAGER_CONTACT_ID,
        },
      });

      expect(result).toMatchObject({
        submissionId: SUBMISSION_ID,
        executionStatus: 'succeeded',
        createdTicketId: CREATED_TICKET_ID,
      });
      expect(consoleErrorSpy).toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
