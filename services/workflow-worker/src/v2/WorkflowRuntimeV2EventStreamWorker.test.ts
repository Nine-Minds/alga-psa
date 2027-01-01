import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  redisInitializeMock,
  redisRegisterConsumerMock,
  redisCloseMock,
  workflowEventParseMock,
  initializeWorkflowRuntimeV2Mock,
  workflowRuntimeEventGetByIdMock,
  workflowRuntimeEventCreateMock,
  workflowRuntimeEventUpdateMock,
  workflowRunWaitListEventWaitCandidatesMock,
  workflowRunGetByIdMock,
  workflowDefinitionListMock,
  workflowDefinitionVersionListByWorkflowMock,
  launchPublishedWorkflowRunMock,
  signalWorkflowRuntimeV2EventMock,
  signalWorkflowRuntimeV2HumanTaskMock,
  resolveInputMappingMock,
  getAdminConnectionMock,
  schemaRegistryHasMock,
  schemaRegistryGetMock,
  loggerInfoMock,
  loggerWarnMock,
  loggerDebugMock,
  loggerErrorMock,
  insertOutboxRowMock,
  skipInsertManyMock
} = vi.hoisted(() => ({
  redisInitializeMock: vi.fn(async () => undefined),
  redisRegisterConsumerMock: vi.fn(),
  redisCloseMock: vi.fn(async () => undefined),
  workflowEventParseMock: vi.fn((value) => value),
  initializeWorkflowRuntimeV2Mock: vi.fn(),
  workflowRuntimeEventGetByIdMock: vi.fn(),
  workflowRuntimeEventCreateMock: vi.fn(),
  workflowRuntimeEventUpdateMock: vi.fn(async () => undefined),
  workflowRunWaitListEventWaitCandidatesMock: vi.fn(),
  workflowRunGetByIdMock: vi.fn(),
  workflowDefinitionListMock: vi.fn(),
  workflowDefinitionVersionListByWorkflowMock: vi.fn(),
  launchPublishedWorkflowRunMock: vi.fn(),
  signalWorkflowRuntimeV2EventMock: vi.fn(async () => undefined),
  signalWorkflowRuntimeV2HumanTaskMock: vi.fn(async () => undefined),
  resolveInputMappingMock: vi.fn(),
  getAdminConnectionMock: vi.fn(),
  schemaRegistryHasMock: vi.fn(),
  schemaRegistryGetMock: vi.fn(),
  loggerInfoMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  loggerDebugMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  insertOutboxRowMock: vi.fn(async () => undefined),
  skipInsertManyMock: vi.fn(async () => undefined)
}));

let registeredConsumer: ((event: unknown) => Promise<void>) | null = null;

vi.mock('@shared/core/logger.js', () => ({
  default: {
    info: (...args: unknown[]) => loggerInfoMock(...args),
    warn: (...args: unknown[]) => loggerWarnMock(...args),
    debug: (...args: unknown[]) => loggerDebugMock(...args),
    error: (...args: unknown[]) => loggerErrorMock(...args),
  }
}));

vi.mock('@shared/db/admin.js', () => ({
  getAdminConnection: (...args: unknown[]) => getAdminConnectionMock(...args)
}));

// Must match the worker's import specifier exactly, or the real
// RedisStreamClient is constructed and dials Redis.
vi.mock('@alga-psa/shared/workflow/streams/index.js', () => ({
  RedisStreamClient: class {
    async initialize() {
      return redisInitializeMock();
    }

    registerConsumer(stream: string, consumer: (event: unknown) => Promise<void>) {
      registeredConsumer = consumer;
      return redisRegisterConsumerMock(stream, consumer);
    }

    async close() {
      return redisCloseMock();
    }
  },
  WorkflowEventBaseSchema: {
    parse: (...args: unknown[]) => workflowEventParseMock(...args)
  }
}));

vi.mock('@alga-psa/workflows/runtime/core', () => ({
  initializeWorkflowRuntimeV2: (...args: unknown[]) => initializeWorkflowRuntimeV2Mock(...args),
  getSchemaRegistry: () => ({
    has: (...args: unknown[]) => schemaRegistryHasMock(...args),
    get: (...args: unknown[]) => schemaRegistryGetMock(...args)
  }),
  isWorkflowEventTrigger: (trigger: any) => Boolean(trigger && typeof trigger === 'object' && trigger.type === 'event' && typeof trigger.eventName === 'string'),
  resolveInputMapping: (...args: unknown[]) => resolveInputMappingMock(...args),
  createSecretResolverFromProvider: vi.fn((resolver: unknown) => resolver)
}));

vi.mock('@alga-psa/workflows/persistence', () => ({
  listPublishedWorkflowDefinitions: async (knex: unknown, tenantId: string) => {
    const workflows = (await workflowDefinitionListMock(knex, tenantId)) as any[];
    const results = await Promise.all(
      workflows
        .filter((workflow) => workflow.status === 'published')
        .map(async (workflow) => {
          const [latestVersion] = (await workflowDefinitionVersionListByWorkflowMock(knex, workflow.workflow_id)) as any[];
          return latestVersion ? { workflow, latestVersion, definition: latestVersion.definition_json ?? null } : null;
        })
    );
    return results.filter((result) => result !== null);
  },
  WorkflowDefinitionModelV2: {
    list: (...args: unknown[]) => workflowDefinitionListMock(...args)
  },
  WorkflowDefinitionVersionModelV2: {
    listByWorkflow: (...args: unknown[]) => workflowDefinitionVersionListByWorkflowMock(...args)
  },
  WorkflowEventLaunchSkipModelV2: {
    insertMany: (...args: unknown[]) => skipInsertManyMock(...args)
  },
  WorkflowRuntimeEventModelV2: {
    getById: (...args: unknown[]) => workflowRuntimeEventGetByIdMock(...args),
    create: (...args: unknown[]) => workflowRuntimeEventCreateMock(...args),
    update: (...args: unknown[]) => workflowRuntimeEventUpdateMock(...args)
  },
  WorkflowRunWaitModelV2: {
    listEventWaitCandidates: (...args: unknown[]) => workflowRunWaitListEventWaitCandidatesMock(...args)
  },
  WorkflowRunModelV2: {
    getById: (...args: unknown[]) => workflowRunGetByIdMock(...args)
  }
}));

vi.mock('@alga-psa/workflows/lib/workflowRunLauncher', () => ({
  launchPublishedWorkflowRun: (...args: unknown[]) => launchPublishedWorkflowRunMock(...args)
}));

vi.mock('@alga-psa/workflows/lib/workflowRuntimeV2Temporal', () => ({
  signalWorkflowRuntimeV2Event: (...args: unknown[]) => signalWorkflowRuntimeV2EventMock(...args),
  signalWorkflowRuntimeV2HumanTask: (...args: unknown[]) => signalWorkflowRuntimeV2HumanTaskMock(...args)
}));

vi.mock('@alga-psa/workflows/secrets', () => ({
  createTenantSecretProvider: vi.fn(() => ({
    getValue: vi.fn(async () => null)
  }))
}));

vi.mock('../../../../shared/services/email/inboundEmailDurableStore', () => ({
  insertOutboxRow: (...args: unknown[]) => insertOutboxRowMock(...args)
}));

import { convertToWorkflowEvent } from '../../../../packages/event-schemas/src/schemas/eventBusSchema';
import { parseStreamEvent } from '../../../../packages/event-schemas/src/schemas/workflowEventSchema';
import { workflowEventPayloadSchemas } from '../../../../packages/event-schemas/src/schemas/domain/workflowEventPayloadSchemas';
import { InboundEmailOutboxEventPublisher } from '../../../../shared/workflow/adapters/inboundEmailOutboxEventPublisher';
import { WorkflowRuntimeV2EventStreamWorker } from './WorkflowRuntimeV2EventStreamWorker';

let catalogSchemaRef = 'payload.WorkflowEvent.v1';

const knexMock: any = (table: string) => {
  if (table === 'event_catalog' || table === 'system_event_catalog') {
    return {
      where: vi.fn().mockReturnThis(),
      first: vi.fn(async () => ({ payload_schema_ref: catalogSchemaRef })),
    };
  }

  throw new Error(`Unexpected table access: ${table}`);
};

describe('WorkflowRuntimeV2EventStreamWorker', () => {
  beforeEach(() => {
    delete process.env.WORKFLOW_RUNTIME_V2_EVENT_CORRELATION_PATHS_JSON;
    registeredConsumer = null;
    catalogSchemaRef = 'payload.WorkflowEvent.v1';
    insertOutboxRowMock.mockClear();
    skipInsertManyMock.mockReset();
    skipInsertManyMock.mockResolvedValue(undefined);

    redisInitializeMock.mockReset();
    redisRegisterConsumerMock.mockReset();
    redisCloseMock.mockReset();
    workflowEventParseMock.mockReset();
    initializeWorkflowRuntimeV2Mock.mockReset();
    workflowRuntimeEventGetByIdMock.mockReset();
    workflowRuntimeEventCreateMock.mockReset();
    workflowRuntimeEventUpdateMock.mockReset();
    workflowRunWaitListEventWaitCandidatesMock.mockReset();
    workflowRunGetByIdMock.mockReset();
    workflowDefinitionListMock.mockReset();
    workflowDefinitionVersionListByWorkflowMock.mockReset();
    launchPublishedWorkflowRunMock.mockReset();
    signalWorkflowRuntimeV2EventMock.mockReset();
    signalWorkflowRuntimeV2HumanTaskMock.mockReset();
    resolveInputMappingMock.mockReset();
    getAdminConnectionMock.mockReset();
    schemaRegistryHasMock.mockReset();
    schemaRegistryGetMock.mockReset();
    loggerInfoMock.mockReset();
    loggerWarnMock.mockReset();
    loggerDebugMock.mockReset();
    loggerErrorMock.mockReset();

    workflowEventParseMock.mockImplementation((value) => value);
    workflowRuntimeEventGetByIdMock.mockResolvedValue(null);
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-1' });
    workflowDefinitionListMock.mockResolvedValue([
      {
        workflow_id: 'workflow-1',
        status: 'published',
        trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1' }
      }
    ]);
    workflowDefinitionVersionListByWorkflowMock.mockResolvedValue([
      {
        version: 7,
        definition_json: {
          id: 'workflow-1',
          version: 7,
          payloadSchemaRef: 'payload.WorkflowEvent.v1',
          trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1' },
          steps: []
        }
      }
    ]);
    launchPublishedWorkflowRunMock.mockResolvedValue({ runId: 'run-1', workflowVersion: 7 });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([
      {
        wait_id: 'wait-1',
        run_id: 'run-wait-1',
        wait_type: 'event',
        payload: null,
      },
      {
        wait_id: 'wait-2',
        run_id: 'run-wait-2',
        wait_type: 'event',
        payload: null,
      }
    ]);
    workflowRunGetByIdMock.mockResolvedValue({ engine: 'temporal' });
    getAdminConnectionMock.mockResolvedValue(knexMock);
    schemaRegistryHasMock.mockReturnValue(true);
    schemaRegistryGetMock.mockReturnValue({
      safeParse: () => ({ success: true })
    });
    resolveInputMappingMock.mockResolvedValue({});
  });

  it('T031: starts the stream consumer and ingests matching events into workflow launches', async () => {
    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');

    await worker.start();

    expect(initializeWorkflowRuntimeV2Mock).toHaveBeenCalledTimes(1);
    expect(redisInitializeMock).toHaveBeenCalledTimes(1);
    expect(redisRegisterConsumerMock).toHaveBeenCalledWith('global', expect.any(Function));
    expect(registeredConsumer).not.toBeNull();

    await registeredConsumer?.({
      event_id: 'event-1',
      event_type: 'PING',
      workflow_correlation_key: 'corr-1',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(workflowRuntimeEventCreateMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({
        event_id: 'event-1',
        tenant: 'tenant-1',
        event_name: 'PING',
        correlation_key: 'corr-1',
        payload: { foo: 'bar' },
        payload_schema_ref: 'payload.WorkflowEvent.v1'
      })
    );
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({
        workflowId: 'workflow-1',
        workflowVersion: 7,
        tenantId: 'tenant-1',
        payload: { foo: 'bar' },
        triggerType: 'event',
        eventType: 'PING',
        sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1',
        triggerMappingApplied: false
      })
    );
    expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
      knexMock,
      'event-1',
      expect.objectContaining({
        matched_run_id: 'run-wait-1'
      })
   ,
      'tenant-1'
    );
    expect(workflowRunWaitListEventWaitCandidatesMock).toHaveBeenCalledWith(
      knexMock,
      'PING',
      'corr-1',
      'tenant-1',
      ['event', 'human']
    );
    expect(signalWorkflowRuntimeV2EventMock).toHaveBeenCalledTimes(2);
    expect(signalWorkflowRuntimeV2EventMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        runId: 'run-wait-1',
        eventId: 'event-1',
        eventName: 'PING',
        correlationKey: 'corr-1',
      })
    );
    expect(signalWorkflowRuntimeV2EventMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        runId: 'run-wait-2',
        eventId: 'event-1',
        eventName: 'PING',
        correlationKey: 'corr-1',
      })
    );

    await worker.stop();
    expect(redisCloseMock).toHaveBeenCalledTimes(1);
  });

  describe('workflow lineage guard', () => {
    const fire = async (payload: Record<string, unknown>) => {
      const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
      await worker.start();
      await registeredConsumer?.({
        event_id: 'event-1',
        event_type: 'PING',
        workflow_correlation_key: 'corr-1',
        tenant: 'tenant-1',
        payload,
      });
      await worker.stop();
    };

    it('skips a workflow whose id is already in the event lineage and warns', async () => {
      workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
      await fire({ foo: 'bar', workflowLineage: ['workflow-1'] });

      expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
      expect(loggerWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('already in the event lineage'),
        expect.objectContaining({ workflowId: 'workflow-1', workflowLineage: ['workflow-1'] })
      );
      expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
        knexMock,
        'event-1',
        expect.objectContaining({
          error_message: expect.stringContaining('workflow is already in the event lineage (trigger loop guard)'),
        }),
        'tenant-1'
      );
    });

    it('still launches a workflow that is not in the lineage and records the lineage on the run', async () => {
      await fire({ foo: 'bar', workflowLineage: ['workflow-upstream'] });

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
        knexMock,
        expect.objectContaining({
          workflowId: 'workflow-1',
          triggerMetadata: expect.objectContaining({ workflowLineage: ['workflow-upstream'] }),
        })
      );
    });

    it('adds no workflowLineage to trigger metadata for events without one', async () => {
      await fire({ foo: 'bar' });

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
      const arg = launchPublishedWorkflowRunMock.mock.calls[0][1];
      expect(arg.triggerMetadata).not.toHaveProperty('workflowLineage');
    });
  });

  it('ignores duplicate ingested events without relaunching workflows', async () => {
    workflowRuntimeEventGetByIdMock.mockResolvedValueOnce({ event_id: 'event-1' });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-1',
      event_type: 'PING',
      workflow_correlation_key: 'corr-1',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(workflowRuntimeEventCreateMock).not.toHaveBeenCalled();
    expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
    expect(signalWorkflowRuntimeV2EventMock).not.toHaveBeenCalled();
  });

  it('launches once when conversation publication recovery resends a stable event ID', async () => {
    const eventName = 'TICKET_CONVERSATION_MESSAGE_ADDED';
    const id = '11111111-1111-4111-8111-111111111111';
    catalogSchemaRef = 'payload.TicketConversationMessageAdded.v1';
    const trigger = { type: 'event', eventName };
    workflowDefinitionListMock.mockResolvedValue([{ workflow_id: 'workflow-1', status: 'published', trigger }]);
    workflowDefinitionVersionListByWorkflowMock.mockResolvedValue([{
      version: 7,
      definition_json: { id: 'workflow-1', version: 7, payloadSchemaRef: catalogSchemaRef, trigger, steps: [] },
    }]);
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
    schemaRegistryGetMock.mockImplementation((ref: string) => workflowEventPayloadSchemas[ref]);
    workflowRuntimeEventCreateMock.mockImplementation(async () => {
      workflowRuntimeEventGetByIdMock.mockResolvedValue({ event_id: id });
      return { event_id: id };
    });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();
    const event = {
      event_id: id, event_type: eventName, tenant: id,
      payload: {
        tenantId: id, occurredAt: '2026-12-27T12:00:00.000Z',
        ticketId: id, conversationId: id, messageId: id, threadId: id,
        kind: 'internal', direction: 'internal', audience: 'organization_private', authorType: 'internal',
      },
    };
    await registeredConsumer?.(event);
    await registeredConsumer?.(event);

    expect(workflowRuntimeEventCreateMock).toHaveBeenCalledTimes(1);
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
    await worker.stop();
  });

  describe('workflow self-trigger guard', () => {
    const baseEvent = {
      event_id: 'event-1',
      event_type: 'PING',
      workflow_correlation_key: 'corr-1',
      tenant: 'tenant-1',
      payload: { foo: 'bar' },
    };

    async function deliver(event: Record<string, unknown>) {
      workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
      const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
      await worker.start();
      await registeredConsumer?.({ ...baseEvent, ...event });
      await worker.stop();
    }

    it('does not launch a workflow from an event published by its own run', async () => {
      workflowRunGetByIdMock.mockResolvedValue({ run_id: 'run-origin', workflow_id: 'workflow-1', trigger_metadata_json: null });

      await deliver({ execution_id: 'run-origin' });

      expect(workflowRunGetByIdMock).toHaveBeenCalledWith(knexMock, 'run-origin', 'tenant-1');
      expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
      expect(loggerWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('Skipping workflow launch'),
        expect.objectContaining({ workflowId: 'workflow-1', reason: 'self_trigger' })
      );
      expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
        knexMock,
        'event-1',
        expect.objectContaining({
          error_message: expect.stringContaining('published by a run of this same workflow'),
        }),
        'tenant-1'
      );
    });

    it('launches a workflow for another definition and carries causationDepth in trigger metadata', async () => {
      workflowRunGetByIdMock.mockResolvedValue({
        run_id: 'run-origin',
        workflow_id: 'other-workflow',
        trigger_metadata_json: { causationDepth: 2 },
      });

      await deliver({ execution_id: 'run-origin' });

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
        knexMock,
        expect.objectContaining({
          workflowId: 'workflow-1',
          triggerMetadata: expect.objectContaining({ causationDepth: 3 }),
        })
      );
    });

    it('refuses chains deeper than the causation cap', async () => {
      workflowRunGetByIdMock.mockResolvedValue({
        run_id: 'run-origin',
        workflow_id: 'other-workflow',
        trigger_metadata_json: { causationDepth: 5 },
      });

      await deliver({ execution_id: 'run-origin' });

      expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
      expect(loggerWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('Skipping workflow launch'),
        expect.objectContaining({ reason: 'causation_depth_exceeded', causationDepth: 6 })
      );
      expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
        knexMock,
        'event-1',
        expect.objectContaining({
          error_message: expect.stringContaining('deeper than the causation limit (depth 6'),
        }),
        'tenant-1'
      );
    });

    it('launches normally without an origin run and omits causationDepth', async () => {
      await deliver({});

      expect(workflowRunGetByIdMock).not.toHaveBeenCalled();
      const args = launchPublishedWorkflowRunMock.mock.calls[0][1];
      expect(args.triggerMetadata).not.toHaveProperty('causationDepth');
    });

    it('launches when the origin run id is unknown', async () => {
      workflowRunGetByIdMock.mockResolvedValue(null);

      await deliver({ execution_id: 'ghost-run' });

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
    });
  });

  it('derives correlation key from configured payload paths when explicit key is absent', async () => {
    process.env.WORKFLOW_RUNTIME_V2_EVENT_CORRELATION_PATHS_JSON = JSON.stringify({
      PING: ['ticket.id']
    });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-2',
      event_type: 'PING',
      tenant: 'tenant-1',
      payload: { workflowCorrelationKey: 'wrong-key', ticket: { id: 'ticket-42' } }
    });

    expect(workflowRuntimeEventCreateMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({
        event_id: 'event-2',
        correlation_key: 'ticket-42'
      })
    );
    expect(workflowRunWaitListEventWaitCandidatesMock).toHaveBeenCalledWith(
      knexMock,
      'PING',
      'ticket-42',
      'tenant-1',
      ['event', 'human']
    );
    expect(signalWorkflowRuntimeV2EventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 'event-2',
        correlationKey: 'ticket-42'
      })
    );
  });

  it('records a clear audit error and skips wait routing when correlation cannot be resolved', async () => {
    process.env.WORKFLOW_RUNTIME_V2_EVENT_CORRELATION_PATHS_JSON = JSON.stringify({
      PING: ['ticket.id']
    });
    workflowDefinitionListMock.mockResolvedValue([]);
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-3' });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-3',
      event_type: 'PING',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(workflowRunWaitListEventWaitCandidatesMock).not.toHaveBeenCalled();
    expect(signalWorkflowRuntimeV2EventMock).not.toHaveBeenCalled();
    expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
      knexMock,
      'event-3',
      expect.objectContaining({
        error_message: expect.stringContaining('Missing workflow correlation key')
      })
   ,
      'tenant-1'
    );
  });

  it('does not persist a correlation error when wait routing is skipped but the event still starts matching workflows', async () => {
    process.env.WORKFLOW_RUNTIME_V2_EVENT_CORRELATION_PATHS_JSON = JSON.stringify({
      PING: ['ticket.id']
    });
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-4' });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-4',
      event_type: 'PING',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(workflowRunWaitListEventWaitCandidatesMock).not.toHaveBeenCalled();
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
    expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
      knexMock,
      'event-4',
      expect.objectContaining({
        matched_run_id: 'run-1'
      })
   ,
      'tenant-1'
    );
    expect(
      workflowRuntimeEventUpdateMock.mock.calls.some(([, eventId, patch]) => {
        return eventId === 'event-4' && patch && typeof patch === 'object' && 'error_message' in (patch as Record<string, unknown>);
      })
    ).toBe(false);
  });

  it('logs and persists payload validation failures before skipping workflow launch', async () => {
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-validation' });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
    workflowDefinitionListMock.mockResolvedValue([
      {
        workflow_id: 'workflow-1',
        key: 'workflow-key',
        status: 'published',
        trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1' }
      }
    ]);
    schemaRegistryGetMock.mockReturnValue({
      safeParse: () => ({
        success: false,
        error: {
          issues: [
            {
              path: ['occurredAt'],
              code: 'invalid_type',
              message: 'Required',
            },
          ],
        },
      }),
    });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-validation',
      event_type: 'PING',
      workflow_correlation_key: 'corr-validation',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      '[WorkflowRuntimeV2EventStreamWorker] Payload validation failed; skipping workflow launch',
      expect.objectContaining({
        eventType: 'PING',
        workflowId: 'workflow-1',
        workflowKey: 'workflow-key',
        payloadSchemaRef: 'payload.WorkflowEvent.v1',
        issues: [
          {
            path: 'occurredAt',
            code: 'invalid_type',
            message: 'Required',
          },
        ],
      })
    );
    expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
      knexMock,
      'event-validation',
      expect.objectContaining({
        error_message: expect.stringContaining('Payload validation failed for workflow workflow-key'),
      }),
      'tenant-1'
    );
  });

  it('persists a schema-mismatch skip onto the event row instead of skipping silently (alga-2026-0002379)', async () => {
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-mismatch' });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
    workflowDefinitionListMock.mockResolvedValue([
      {
        workflow_id: 'workflow-mismatch',
        key: 'workflow-mismatch-key',
        status: 'published',
        trigger: { type: 'event', eventName: 'PING' }
      }
    ]);
    workflowDefinitionVersionListByWorkflowMock.mockResolvedValue([
      {
        version: 1,
        definition_json: {
          id: 'workflow-mismatch',
          version: 1,
          payloadSchemaRef: 'payload.Other.v1',
          trigger: { type: 'event', eventName: 'PING' },
          steps: []
        }
      }
    ]);
    schemaRegistryHasMock.mockReturnValue(true);

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-mismatch',
      event_type: 'PING',
      workflow_correlation_key: 'corr-mismatch',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
    expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
      knexMock,
      'event-mismatch',
      expect.objectContaining({
        error_message: expect.stringContaining('workflow-mismatch-key'),
      }),
      'tenant-1'
    );
  });

  it('launches a published TICKET_CREATED workflow for an inbound-email ticket (alga-2026-0002379)', async () => {
    catalogSchemaRef = 'payload.TicketCreated.v1';
    const tenant = '91a53464-0b67-4e3f-ae88-922d9c5af6ed';
    const ticketId = '7fa265ac-3a50-4ad6-9454-4a860d884996';

    // Real durable-inbound publisher -> row payload the dispatcher replays -> the
    // conversion EventBus.publish applies before XADD to workflow:events:global.
    await new InboundEmailOutboxEventPublisher({ trx: {} as any, tenantId: tenant, inboxId: 'inbox-1' })
      .publishTicketCreated({ tenantId: tenant, ticketId, metadata: { source: 'email' } });
    const row = (insertOutboxRowMock.mock.calls[0] as unknown[])[1] as { event_type: string; payload: Record<string, unknown> };
    const streamed = convertToWorkflowEvent({
      eventType: row.event_type,
      payload: row.payload,
      id: 'c9f1f8d4-7c1f-4a0c-9b0e-5a2f1f7f3a11',
      timestamp: new Date().toISOString()
    } as any);

    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: streamed.event_id });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
    workflowDefinitionListMock.mockResolvedValue([
      {
        workflow_id: 'workflow-new-ticket-email',
        key: 'new-ticket-email',
        status: 'published',
        trigger: { type: 'event', eventName: 'TICKET_CREATED' }
      }
    ]);
    workflowDefinitionVersionListByWorkflowMock.mockResolvedValue([
      {
        version: 3,
        definition_json: {
          id: 'workflow-new-ticket-email',
          version: 3,
          payloadSchemaRef: 'payload.TicketCreated.v1',
          trigger: { type: 'event', eventName: 'TICKET_CREATED' },
          steps: []
        }
      }
    ]);
    schemaRegistryHasMock.mockReturnValue(true);
    schemaRegistryGetMock.mockImplementation((ref: string) => workflowEventPayloadSchemas[ref]);

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();
    await registeredConsumer?.({
      event_id: streamed.event_id,
      event_type: streamed.event_type,
      tenant: streamed.tenant,
      payload: streamed.payload
    });

    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({
        workflowId: 'workflow-new-ticket-email',
        tenantId: tenant,
        payload: expect.objectContaining({ ticketId, tenantId: tenant, occurredAt: expect.any(String) })
      })
    );
  });

  describe('occurredAt consumer-boundary normalisation (alga-2026-0002379)', () => {
    const tenant = '91a53464-0b67-4e3f-ae88-922d9c5af6ed';
    const ticketId = '7fa265ac-3a50-4ad6-9454-4a860d884996';
    const eventId = 'c9f1f8d4-7c1f-4a0c-9b0e-5a2f1f7f3a11';
    const envelopeTimestamp = '2026-10-19T14:03:22.000Z';
    // The exact key set of every payload rejected in production.
    const productionPayload = {
      source: 'email',
      userId: ticketId,
      board_id: '11111111-1111-4111-8111-111111111111',
      tenantId: tenant,
      ticketId,
      client_id: '22222222-2222-4222-8222-222222222222',
      priority_id: '33333333-3333-4333-8333-333333333333',
    };

    const setUpTicketCreatedWorkflow = async () => {
      catalogSchemaRef = 'payload.TicketCreated.v1';
      workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: eventId });
      workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
      workflowDefinitionListMock.mockResolvedValue([
        { workflow_id: 'wf-tc', key: 'tc', status: 'published', trigger: { type: 'event', eventName: 'TICKET_CREATED' } },
      ]);
      workflowDefinitionVersionListByWorkflowMock.mockResolvedValue([
        {
          version: 3,
          definition_json: {
            id: 'wf-tc',
            version: 3,
            payloadSchemaRef: 'payload.TicketCreated.v1',
            trigger: { type: 'event', eventName: 'TICKET_CREATED' },
            steps: [],
          },
        },
      ]);
      schemaRegistryHasMock.mockReturnValue(true);
      schemaRegistryGetMock.mockImplementation((ref: string) => workflowEventPayloadSchemas[ref]);
      const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
      await worker.start();
    };

    const deliverEnvelope = (payload: unknown) =>
      registeredConsumer!({
        event_id: eventId,
        event_type: 'TICKET_CREATED',
        tenant,
        timestamp: envelopeTimestamp,
        payload,
      });

    it('(a) fills occurredAt from the envelope timestamp for the production inbound-email payload and launches', async () => {
      await setUpTicketCreatedWorkflow();
      await deliverEnvelope({ ...productionPayload });

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
      expect(launchPublishedWorkflowRunMock.mock.calls[0]![1]).toMatchObject({
        workflowId: 'wf-tc',
        payload: expect.objectContaining({ ticketId, occurredAt: envelopeTimestamp }),
      });
      expect(skipInsertManyMock.mock.calls.flatMap((call: any[]) => call[2] as unknown[])).toHaveLength(0);
      expect(workflowRuntimeEventCreateMock.mock.calls[0]![1]).toMatchObject({
        payload: expect.objectContaining({ occurredAt: envelopeTimestamp }),
      });
      expect(loggerWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('defaulted from envelope timestamp'),
        expect.objectContaining({
          eventId,
          eventType: 'TICKET_CREATED',
          tenant,
          payloadKeys: Object.keys(productionPayload).sort(),
        })
      );
    });

    it('(b) preserves an occurredAt the producer already stamped and does not warn', async () => {
      await setUpTicketCreatedWorkflow();
      const stamped = '2026-10-19T14:03:20.500Z';
      await deliverEnvelope({ ...productionPayload, occurredAt: stamped });

      expect(launchPublishedWorkflowRunMock.mock.calls[0]![1]).toMatchObject({
        payload: expect.objectContaining({ occurredAt: stamped }),
      });
      expect(loggerWarnMock).not.toHaveBeenCalledWith(
        expect.stringContaining('defaulted from envelope timestamp'),
        expect.anything()
      );
    });

    it('(c) a JSON-string payload_json on the wire is parsed by the real envelope parser, then normalised and launched', async () => {
      await setUpTicketCreatedWorkflow();
      // How the payload really travels: payload_json is a JSON string in the Redis stream message.
      const parsed = parseStreamEvent({
        id: '1-0',
        message: {
          event_id: eventId,
          execution_id: '',
          event_name: 'TICKET_CREATED',
          event_type: 'TICKET_CREATED',
          tenant,
          timestamp: envelopeTimestamp,
          user_id: '',
          from_state: '',
          to_state: '',
          payload_json: JSON.stringify(productionPayload),
        },
      } as any);
      await registeredConsumer!(parsed);

      expect(launchPublishedWorkflowRunMock.mock.calls[0]![1]).toMatchObject({
        payload: expect.objectContaining({ occurredAt: envelopeTimestamp }),
      });
    });

    it('(c) a double-encoded string payload never reaches the worker: the stream envelope parser rejects it loudly', () => {
      expect(() =>
        parseStreamEvent({
          id: '1-0',
          message: {
            event_id: eventId,
            event_name: 'TICKET_CREATED',
            event_type: 'TICKET_CREATED',
            tenant,
            timestamp: envelopeTimestamp,
            payload_json: JSON.stringify(JSON.stringify(productionPayload)),
          },
        } as any)
      ).toThrow(/Failed to parse workflow event/);
    });

    it('leaves the payload alone (validation still fails loudly) when the envelope has no timestamp, and never uses the clock', async () => {
      await setUpTicketCreatedWorkflow();
      await registeredConsumer!({ event_id: eventId, event_type: 'TICKET_CREATED', tenant, payload: { ...productionPayload } });

      expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
      expect(workflowRuntimeEventCreateMock.mock.calls[0]![1].payload).not.toHaveProperty('occurredAt');
      const rows = skipInsertManyMock.mock.calls[0]![2] as any[];
      expect(rows[0]).toMatchObject({ reason: 'payload_validation_failed' });
    });

    it('payload_validation_failed skip details carry eventId and sorted payloadKeys', async () => {
      await setUpTicketCreatedWorkflow();
      const { ticketId: _omitted, ...withoutTicketId } = productionPayload;
      await deliverEnvelope(withoutTicketId);

      expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
      const rows = skipInsertManyMock.mock.calls[0]![2] as any[];
      expect(rows[0].reason).toBe('payload_validation_failed');
      expect(rows[0].details).toMatchObject({
        eventId,
        payloadKeys: [...Object.keys(withoutTicketId), 'occurredAt'].sort(),
        workflowPayloadSchemaRef: 'payload.TicketCreated.v1',
        issues: [expect.objectContaining({ path: 'ticketId' })],
      });
    });
  });

  it('does not stamp a validation error when the event still launches another workflow', async () => {
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-fanout' });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
    workflowDefinitionListMock.mockResolvedValue([
      {
        workflow_id: 'workflow-bad',
        key: 'workflow-bad-key',
        status: 'published',
        trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.Bad.v1' }
      },
      {
        workflow_id: 'workflow-good',
        key: 'workflow-good-key',
        status: 'published',
        trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1' }
      }
    ]);
    workflowDefinitionVersionListByWorkflowMock.mockImplementation(async (_knex: unknown, workflowId: string) => ([
      {
        version: 7,
        definition_json: {
          id: workflowId,
          version: 7,
          payloadSchemaRef: workflowId === 'workflow-bad' ? 'payload.Bad.v1' : 'payload.WorkflowEvent.v1',
          trigger: {
            type: 'event',
            eventName: 'PING',
            sourcePayloadSchemaRef: workflowId === 'workflow-bad' ? 'payload.Bad.v1' : 'payload.WorkflowEvent.v1'
          },
          steps: []
        }
      }
    ]));
    schemaRegistryGetMock.mockImplementation((ref: string) => ({
      safeParse: () => ref === 'payload.Bad.v1'
        ? {
            success: false,
            error: { issues: [{ path: ['occurredAt'], code: 'invalid_type', message: 'Required' }] },
          }
        : { success: true },
    }));

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-fanout',
      event_type: 'PING',
      workflow_correlation_key: 'corr-fanout',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({ workflowId: 'workflow-good' })
    );
    expect(loggerWarnMock).toHaveBeenCalledWith(
      '[WorkflowRuntimeV2EventStreamWorker] Payload validation failed; skipping workflow launch',
      expect.objectContaining({ workflowId: 'workflow-bad' })
    );
    for (const call of workflowRuntimeEventUpdateMock.mock.calls) {
      expect(call[2]).not.toHaveProperty('error_message');
    }
  });

  it('persists Temporal delivery failures onto the event row without blocking other deliveries', async () => {
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-5' });
    signalWorkflowRuntimeV2EventMock.mockRejectedValueOnce(new Error('temporal signal failed'));

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-5',
      event_type: 'PING',
      workflow_correlation_key: 'corr-5',
      tenant: 'tenant-1',
      payload: { foo: 'bar' }
    });

    expect(signalWorkflowRuntimeV2EventMock).toHaveBeenCalledTimes(2);
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({ workflowId: 'workflow-1' })
    );
    expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
      knexMock,
      'event-5',
      expect.objectContaining({
        error_message: expect.stringContaining('temporal signal failed')
      }),
      'tenant-1'
    );
  });

  describe('fan-out across matching workflows', () => {
    const pingVersion = (workflowId: string) => [{
      version: 7,
      definition_json: {
        id: workflowId,
        version: 7,
        payloadSchemaRef: 'payload.WorkflowEvent.v1',
        trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1' },
        steps: []
      }
    }];
    const pingWorkflow = (workflowId: string, extra: Record<string, unknown> = {}) => ({
      workflow_id: workflowId,
      status: 'published',
      trigger: { type: 'event', eventName: 'PING', sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1' },
      ...extra
    });

    beforeEach(() => {
      workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-fan' });
      workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
      workflowDefinitionVersionListByWorkflowMock.mockImplementation(
        async (_knex: unknown, workflowId: string) => pingVersion(workflowId)
      );
    });

    const deliver = async () => {
      const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
      await worker.start();
      await registeredConsumer?.({
        event_id: 'event-fan',
        event_type: 'PING',
        workflow_correlation_key: 'corr-fan',
        tenant: 'tenant-1',
        payload: { foo: 'bar' }
      });
    };

    it('skips a paused workflow without blocking the workflows after it or recording an error', async () => {
      workflowDefinitionListMock.mockResolvedValue([
        pingWorkflow('workflow-paused', { is_paused: true }),
        pingWorkflow('workflow-after')
      ]);
      launchPublishedWorkflowRunMock.mockResolvedValue({ runId: 'run-after', workflowVersion: 7 });

      await deliver();

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
        knexMock,
        expect.objectContaining({ workflowId: 'workflow-after' })
      );
      expect(loggerDebugMock).toHaveBeenCalledWith(
        '[WorkflowRuntimeV2EventStreamWorker] Event processed',
        expect.objectContaining({ startedRuns: 1, skipStats: expect.objectContaining({ paused: 1 }) })
      );
      expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
        knexMock,
        'event-fan',
        expect.objectContaining({ matched_run_id: 'run-after' }),
        'tenant-1'
      );
      for (const call of workflowRuntimeEventUpdateMock.mock.calls) {
        expect(call[2]).not.toHaveProperty('error_message');
      }
    });

    it('keeps launching later workflows when one launch fails and records every failure', async () => {
      workflowDefinitionListMock.mockResolvedValue([
        pingWorkflow('workflow-limited'),
        pingWorkflow('workflow-after'),
        pingWorkflow('workflow-down')
      ]);
      launchPublishedWorkflowRunMock.mockImplementation(async (_knex: unknown, request: { workflowId: string }) => {
        if (request.workflowId === 'workflow-limited') throw new Error('Workflow concurrency limit reached');
        if (request.workflowId === 'workflow-down') throw new Error('Failed to connect before the deadline');
        return { runId: 'run-after', workflowVersion: 7 };
      });

      await deliver();

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(3);
      expect(workflowRuntimeEventUpdateMock).toHaveBeenCalledWith(
        knexMock,
        'event-fan',
        expect.objectContaining({ matched_run_id: 'run-after' }),
        'tenant-1'
      );
      const errorUpdate = workflowRuntimeEventUpdateMock.mock.calls.find((call) => 'error_message' in (call[2] as object));
      expect(errorUpdate?.[2]).toEqual(expect.objectContaining({
        error_message: expect.stringMatching(/workflow-limited: Workflow concurrency limit reached[\s\S]*workflow-down: Failed to connect/)
      }));
    });

    describe('mixed outcomes (alga-2026-0002379)', () => {
      const deliverFrom = async (executionId: string, candidates: unknown[] = []) => {
        workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue(candidates);
        const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
        await worker.start();
        await registeredConsumer?.({
          event_id: 'event-fan',
          event_type: 'PING',
          workflow_correlation_key: 'corr-fan',
          tenant: 'tenant-1',
          execution_id: executionId,
          payload: { foo: 'bar' }
        });
      };
      const originatedBy = (workflowId: string) =>
        workflowRunGetByIdMock.mockResolvedValue({ run_id: 'run-origin', workflow_id: workflowId, trigger_metadata_json: null });
      const finalUpdates = () => workflowRuntimeEventUpdateMock.mock.calls.filter((c) => c[1] === 'event-fan');

      const persistedSkips = () => skipInsertManyMock.mock.calls.flatMap((call: any[]) => call[2] as Array<Record<string, unknown>>);

      it('persists the self-trigger skip alongside a started run without marking the event as an error', async () => {
        workflowDefinitionListMock.mockResolvedValue([pingWorkflow('workflow-a', { key: 'a' }), pingWorkflow('workflow-b')]);
        originatedBy('workflow-a');
        launchPublishedWorkflowRunMock.mockResolvedValue({ runId: 'run-b', workflowVersion: 7 });

        await deliverFrom('run-origin');

        expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
        expect(persistedSkips()).toEqual([
          expect.objectContaining({ workflow_id: 'workflow-a', reason: 'self_trigger_guard' }),
        ]);
        expect(finalUpdates()).toHaveLength(1);
        expect(finalUpdates()[0][2]).toEqual(expect.objectContaining({
          matched_run_id: 'run-b',
          processed_at: expect.any(String),
        }));
        expect(finalUpdates()[0][2]).not.toHaveProperty('error_message');
        expect(finalUpdates()[0][3]).toBe('tenant-1');
      });

      it('stamps the self-trigger skip on the event when nothing launched', async () => {
        workflowDefinitionListMock.mockResolvedValue([pingWorkflow('workflow-a', { key: 'a' })]);
        originatedBy('workflow-a');

        await deliverFrom('run-origin');

        expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
        expect(finalUpdates()).toHaveLength(1);
        expect(finalUpdates()[0][2]).toEqual(expect.objectContaining({
          processed_at: expect.any(String),
          error_message: 'Skipped workflow a (workflow-a): event was published by a run of this same workflow (trigger loop guard)',
        }));
        expect(finalUpdates()[0][2]).not.toHaveProperty('matched_run_id');
      });

      it('persists a lineage skip alongside a signaled wait and matches the signaled run without an error', async () => {
        workflowDefinitionListMock.mockResolvedValue([pingWorkflow('workflow-a')]);
        originatedBy('other-workflow');

        await deliverFrom('run-origin', [{ wait_id: 'wait-1', run_id: 'run-wait-1', wait_type: 'event', payload: null }]);
        workflowRuntimeEventUpdateMock.mockClear();
        launchPublishedWorkflowRunMock.mockClear();

        // Same event, but the matching workflow is in the lineage and a wait is signaled.
        workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([
          { wait_id: 'wait-1', run_id: 'run-wait-1', wait_type: 'event', payload: null },
        ]);
        const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
        await worker.start();
        await registeredConsumer?.({
          event_id: 'event-fan',
          event_type: 'PING',
          workflow_correlation_key: 'corr-fan',
          tenant: 'tenant-1',
          payload: { foo: 'bar', workflowLineage: ['workflow-a'] }
        });

        expect(launchPublishedWorkflowRunMock).not.toHaveBeenCalled();
        expect(persistedSkips()).toContainEqual(
          expect.objectContaining({ workflow_id: 'workflow-a', reason: 'lineage_loop_guard' })
        );
        expect(finalUpdates()).toHaveLength(1);
        expect(finalUpdates()[0][2]).toEqual(expect.objectContaining({
          matched_run_id: 'run-wait-1',
          processed_at: expect.any(String),
        }));
        expect(finalUpdates()[0][2]).not.toHaveProperty('error_message');
      });

      it('combines delivery errors with skip diagnostics, delivery first', async () => {
        workflowDefinitionListMock.mockResolvedValue([pingWorkflow('workflow-a'), pingWorkflow('workflow-down')]);
        originatedBy('workflow-a');
        launchPublishedWorkflowRunMock.mockRejectedValue(new Error('Failed to connect before the deadline'));

        await deliverFrom('run-origin');

        expect(finalUpdates()).toHaveLength(1);
        const message = (finalUpdates()[0][2] as { error_message: string }).error_message;
        expect(message).toMatch(/Failed to connect before the deadline[\s\S]*published by a run of this same workflow/);
        expect(finalUpdates()[0][2]).not.toHaveProperty('matched_run_id');
        expect(finalUpdates()[0][3]).toBe('tenant-1');
      });

      it('keeps a paused workflow silent next to a started run', async () => {
        workflowDefinitionListMock.mockResolvedValue([pingWorkflow('workflow-paused', { is_paused: true }), pingWorkflow('workflow-b')]);
        launchPublishedWorkflowRunMock.mockResolvedValue({ runId: 'run-b', workflowVersion: 7 });

        await deliverFrom('');

        expect(finalUpdates()).toHaveLength(1);
        expect(finalUpdates()[0][2]).toEqual(expect.objectContaining({ matched_run_id: 'run-b' }));
        expect(finalUpdates()[0][2]).not.toHaveProperty('error_message');
      });
    });
  });

  it('routes temporal human waits from the stream worker', async () => {
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-6' });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([
      {
        wait_id: 'wait-human-1',
        run_id: 'run-human-1',
        wait_type: 'human',
        payload: { taskId: 'task-1' },
      }
    ]);

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-6',
      event_type: 'HUMAN_TASK_COMPLETED',
      workflow_correlation_key: 'corr-6',
      tenant: 'tenant-1',
      payload: { approved: true }
    });

    expect(signalWorkflowRuntimeV2HumanTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-human-1',
        taskId: 'task-1',
        eventName: 'HUMAN_TASK_COMPLETED',
        payload: { approved: true }
      })
    );
  });

  it('applies trigger payload mapping in the stream worker before launching', async () => {
    workflowRuntimeEventCreateMock.mockResolvedValue({ event_id: 'event-7' });
    workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
    workflowDefinitionListMock.mockResolvedValue([
      {
        workflow_id: 'workflow-map-1',
        status: 'published',
        trigger: {
          type: 'event',
          eventName: 'PING',
          sourcePayloadSchemaRef: 'payload.SourceEvent.v1',
          payloadMapping: {
            'payload.ticketId': { $expr: 'event.payload.ticket.id' }
          }
        },
        payload_schema_ref: 'payload.WorkflowEvent.v1'
      }
    ]);
    workflowDefinitionVersionListByWorkflowMock.mockResolvedValue([
      {
        version: 3,
        definition_json: {
          id: 'workflow-map-1',
          version: 3,
          payloadSchemaRef: 'payload.WorkflowEvent.v1',
          trigger: {
            type: 'event',
            eventName: 'PING',
            sourcePayloadSchemaRef: 'payload.SourceEvent.v1',
            payloadMapping: {
              'payload.ticketId': { $expr: 'event.payload.ticket.id' }
            }
          },
          steps: []
        }
      }
    ]);
    resolveInputMappingMock.mockResolvedValue({ 'payload.ticketId': 'ticket-42' });

    const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1');
    await worker.start();

    await registeredConsumer?.({
      event_id: 'event-7',
      event_type: 'PING',
      workflow_correlation_key: 'corr-7',
      tenant: 'tenant-1',
      payload: { ticket: { id: 'ticket-42' } }
    });

    expect(resolveInputMappingMock).toHaveBeenCalled();
    expect(launchPublishedWorkflowRunMock).toHaveBeenCalledWith(
      knexMock,
      expect.objectContaining({
        workflowId: 'workflow-map-1',
        payload: { payload: { ticketId: 'ticket-42' } },
        sourcePayloadSchemaRef: 'payload.SourceEvent.v1',
        triggerMappingApplied: true
      })
    );
  });
  describe('structured launch skips (alga0002106)', () => {
    type SkipRow = Record<string, any>;
    const metrics = { recordLaunchSkip: vi.fn(), recordLaunch: vi.fn() };

    const definition = (overrides: Record<string, unknown> = {}, trigger: Record<string, unknown> = { type: 'event', eventName: 'PING' }) => ({
      version: 3,
      definition_json: { id: 'wf', version: 3, payloadSchemaRef: 'payload.WorkflowEvent.v1', trigger, steps: [], ...overrides },
    });

    const setWorkflows = (workflows: Array<{ id: string; key?: string | null; paused?: boolean; version: ReturnType<typeof definition> }>) => {
      workflowDefinitionListMock.mockResolvedValue(
        workflows.map((w) => ({ workflow_id: w.id, key: w.key === undefined ? `${w.id}-key` : w.key, status: 'published', is_paused: w.paused ?? false, trigger: { type: 'event', eventName: 'PING' } }))
      );
      workflowDefinitionVersionListByWorkflowMock.mockImplementation(async (_k: unknown, id: string) => [
        workflows.find((w) => w.id === id)!.version,
      ]);
    };

    const deliver = async (payload: Record<string, unknown> = { foo: 'bar' }, extra: Record<string, unknown> = {}) => {
      workflowRunWaitListEventWaitCandidatesMock.mockResolvedValue([]);
      const worker = new WorkflowRuntimeV2EventStreamWorker('worker-1', metrics);
      await worker.start();
      await registeredConsumer?.({
        event_id: 'event-s',
        event_type: 'PING',
        workflow_correlation_key: 'corr-s',
        tenant: 'tenant-1',
        payload,
        ...extra,
      });
      await worker.stop();
    };

    const persisted = (): SkipRow[] => skipInsertManyMock.mock.calls.flatMap((call: any[]) => call[2] as SkipRow[]);

    const expectSingleSkip = (reason: string, intentional: boolean) => {
      const rows = persisted();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenant: 'tenant-1',
        event_id: 'event-s',
        workflow_id: 'wf-1',
        workflow_version: 3,
        event_name: 'PING',
        reason,
        intentional,
      });
      expect(typeof rows[0].message).toBe('string');
      expect(rows[0].message.length).toBeGreaterThan(0);
      expect(metrics.recordLaunchSkip).toHaveBeenCalledTimes(1);
      expect(metrics.recordLaunchSkip).toHaveBeenCalledWith({
        tenant: 'tenant-1',
        workflowId: 'wf-1',
        eventName: 'PING',
        reason,
        intentional,
      });
      expect(metrics.recordLaunch).not.toHaveBeenCalled();
      return rows[0];
    };

    beforeEach(() => {
      metrics.recordLaunchSkip.mockReset();
      metrics.recordLaunch.mockReset();
      setWorkflows([{ id: 'wf-1', version: definition() }]);
    });

    it('missing_schema_ref', async () => {
      setWorkflows([{ id: 'wf-1', version: definition({ payloadSchemaRef: undefined }) }]);
      await deliver();
      const row = expectSingleSkip('missing_schema_ref', false);
      expect(row.message).toContain('No payload schema reference is set');
    });

    it('unknown_schema_ref', async () => {
      schemaRegistryHasMock.mockReturnValue(false);
      await deliver();
      const row = expectSingleSkip('unknown_schema_ref', false);
      expect(row.details).toMatchObject({ workflowPayloadSchemaRef: 'payload.WorkflowEvent.v1' });
    });

    it('missing_source_schema', async () => {
      catalogSchemaRef = null as any;
      await deliver();
      const row = expectSingleSkip('missing_source_schema', false);
      expect(row.message).toContain('No source payload schema is known');
    });

    it('schema_mismatch', async () => {
      setWorkflows([{ id: 'wf-1', version: definition({ payloadSchemaRef: 'payload.Other.v1' }) }]);
      await deliver();
      const row = expectSingleSkip('schema_mismatch', false);
      expect(row.details).toMatchObject({
        workflowPayloadSchemaRef: 'payload.Other.v1',
        sourcePayloadSchemaRef: 'payload.WorkflowEvent.v1',
      });
    });

    it('payload_mapping_failed', async () => {
      setWorkflows([
        { id: 'wf-1', version: definition({}, { type: 'event', eventName: 'PING', payloadMapping: { a: { $expr: 'x' } } }) },
      ]);
      resolveInputMappingMock.mockRejectedValue(new Error('boom'));
      await deliver();
      const row = expectSingleSkip('payload_mapping_failed', false);
      expect(row.message).toContain('Trigger payload mapping failed: boom');
      expect(row.details).toMatchObject({ error: 'boom' });
    });

    it('payload_mapping_failed with a plain-object resolver error reports its message and path, never [object Object]', async () => {
      setWorkflows([
        { id: 'wf-1', version: definition({}, { type: 'event', eventName: 'PING', payloadMapping: { a: { $expr: 'x' } } }) },
      ]);
      resolveInputMappingMock.mockRejectedValue({ category: 'ValidationError', message: 'Unknown field clientName', path: '/clientName' });
      await deliver();
      const row = expectSingleSkip('payload_mapping_failed', false);
      expect(row.message).toBe('Trigger payload mapping failed at /clientName: Unknown field clientName');
      expect(row.message).not.toContain('[object Object]');
      expect(row.details).toMatchObject({ error: 'Unknown field clientName', path: '/clientName' });
    });

    describe('key = null workflows', () => {
      const UUID = '77d392e6-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
      const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

      it('stores skip messages without workflow ids, while the event error_message keeps the labelled legacy text', async () => {
        setWorkflows([{ id: UUID, key: null, version: definition({ payloadSchemaRef: 'payload.Other.v1' }) }]);
        await deliver();
        const rows = persisted();
        expect(rows).toHaveLength(1);
        expect(rows[0].reason).toBe('schema_mismatch');
        expect(rows[0].message).not.toMatch(UUID_RE);
        expect(rows[0].message).toBe(
          'Event payload schema payload.WorkflowEvent.v1 differs from workflow schema payload.Other.v1 and no payload mapping is configured'
        );
        const errorUpdate = workflowRuntimeEventUpdateMock.mock.calls.find(([, , patch]) => 'error_message' in (patch as object));
        expect((errorUpdate![2] as any).error_message).toBe(
          `Skipped workflow ${UUID} (${UUID}): event payload schema payload.WorkflowEvent.v1 differs from workflow schema payload.Other.v1 and no payload mapping is configured`
        );
      });

      it.each([
        ['paused', () => setWorkflows([{ id: UUID, key: null, paused: true, version: definition() }]), {}],
        ['lineage', () => setWorkflows([{ id: UUID, key: null, version: definition() }]), { workflowLineage: [UUID] }],
        ['missing schema ref', () => setWorkflows([{ id: UUID, key: null, version: definition({ payloadSchemaRef: undefined }) }]), {}],
        ['unknown schema ref', () => { setWorkflows([{ id: UUID, key: null, version: definition() }]); schemaRegistryHasMock.mockReturnValue(false); }, {}],
      ])('has no uuid in the %s skip message', async (_name, arrange, extraPayload) => {
        arrange();
        await deliver({ foo: 'bar', ...extraPayload });
        const rows = persisted();
        expect(rows).toHaveLength(1);
        expect(rows[0].message).not.toMatch(UUID_RE);
      });

      it('has no uuid in the payload validation skip message but keeps the legacy label', async () => {
        setWorkflows([{ id: UUID, key: null, version: definition() }]);
        schemaRegistryGetMock.mockReturnValue({
          safeParse: () => ({ success: false, error: { issues: [{ path: ['a'], code: 'invalid_type', message: 'Required' }] } }),
        });
        await deliver();
        expect(persisted()[0].message).not.toMatch(UUID_RE);
        const errorUpdate = workflowRuntimeEventUpdateMock.mock.calls.find(([, , patch]) => 'error_message' in (patch as object));
        expect((errorUpdate![2] as any).error_message).toContain(`Payload validation failed for workflow ${UUID} (${UUID})`);
      });
    });

    it('payload_validation_failed', async () => {
      schemaRegistryGetMock.mockReturnValue({
        safeParse: () => ({ success: false, error: { issues: [{ path: ['a', 'b'], code: 'invalid_type', message: 'Required' }] } }),
      });
      await deliver();
      const row = expectSingleSkip('payload_validation_failed', false);
      expect(row.details).toMatchObject({ issues: [{ path: 'a.b', code: 'invalid_type', message: 'Required' }] });
    });

    it('launch_failed', async () => {
      launchPublishedWorkflowRunMock.mockRejectedValue(new Error('temporal down'));
      await deliver();
      const row = expectSingleSkip('launch_failed', false);
      expect(row.message).toContain('temporal down');
    });

    it('paused', async () => {
      setWorkflows([{ id: 'wf-1', paused: true, version: definition() }]);
      await deliver();
      expectSingleSkip('paused', true);
      // paused must not stamp an error on the event row
      expect(workflowRuntimeEventUpdateMock.mock.calls.some(([, , patch]) => 'error_message' in (patch as object))).toBe(false);
    });

    it('lineage_loop_guard', async () => {
      await deliver({ foo: 'bar', workflowLineage: ['wf-1'] });
      const row = expectSingleSkip('lineage_loop_guard', true);
      expect(row.details).toMatchObject({ workflowLineage: ['wf-1'] });
    });

    it('self_trigger_guard', async () => {
      workflowRunGetByIdMock.mockResolvedValue({ run_id: 'run-origin', workflow_id: 'wf-1', trigger_metadata_json: null });
      await deliver({ foo: 'bar' }, { execution_id: 'run-origin' });
      const row = expectSingleSkip('self_trigger_guard', true);
      expect(row.details).toMatchObject({ guardReason: 'self_trigger' });
    });

    it('causation_depth_exceeded', async () => {
      workflowRunGetByIdMock.mockResolvedValue({
        run_id: 'run-origin',
        workflow_id: 'other-workflow',
        trigger_metadata_json: { causationDepth: 5 },
      });
      await deliver({ foo: 'bar' }, { execution_id: 'run-origin' });
      const row = expectSingleSkip('causation_depth_exceeded', true);
      expect(row.details).toMatchObject({ guardReason: 'causation_depth_exceeded' });
    });

    it('persists a partial skip while the event row error_message stays unset', async () => {
      setWorkflows([
        { id: 'wf-a', version: definition() },
        { id: 'wf-b', version: definition({ payloadSchemaRef: 'payload.Other.v1' }) },
      ]);
      launchPublishedWorkflowRunMock.mockResolvedValue({ runId: 'run-a', workflowVersion: 3 });
      await deliver();

      expect(launchPublishedWorkflowRunMock).toHaveBeenCalledTimes(1);
      const rows = persisted();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ workflow_id: 'wf-b', reason: 'schema_mismatch', intentional: false });
      expect(workflowRuntimeEventUpdateMock.mock.calls.some(([, , patch]) => 'error_message' in (patch as object))).toBe(false);
      expect(metrics.recordLaunch).toHaveBeenCalledWith({ tenant: 'tenant-1', workflowId: 'wf-a', eventName: 'PING' });
      expect(metrics.recordLaunchSkip).toHaveBeenCalledWith(expect.objectContaining({ workflowId: 'wf-b', reason: 'schema_mismatch' }));
    });

    it('increments the launches counter on a successful launch and persists nothing', async () => {
      await deliver();
      expect(metrics.recordLaunch).toHaveBeenCalledWith({ tenant: 'tenant-1', workflowId: 'wf-1', eventName: 'PING' });
      expect(metrics.recordLaunchSkip).not.toHaveBeenCalled();
      expect(persisted()).toHaveLength(0);
    });

    it('propagates skip persistence failures instead of swallowing them', async () => {
      setWorkflows([{ id: 'wf-1', paused: true, version: definition() }]);
      skipInsertManyMock.mockRejectedValue(new Error('db down'));
      await expect(deliver()).rejects.toThrow('db down');
      expect(metrics.recordLaunchSkip).not.toHaveBeenCalled();
    });
  });
});
