import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushAfterCommitHooks, registerAfterCommit } from '../../../../../packages/db/src/lib/afterCommit';

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

const withTenantTransactionRetryReadOnlyMock = vi.hoisted(() => vi.fn());
const withTransactionMock = vi.hoisted(() => vi.fn());
const createTenantKnexMock = vi.hoisted(() => vi.fn());
const recordResolutionMock = vi.hoisted(() => vi.fn());
const startSlaForTicketMock = vi.hoisted(() => vi.fn());
const syncPauseStateMock = vi.hoisted(() => vi.fn());
const dispatchSlaBackendActionsMock = vi.hoisted(() => vi.fn());
const registerAfterCommitMock = vi.hoisted(() => vi.fn());
const publishWorkflowEventMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/core/logger', () => ({
  default: loggerMock,
}));

vi.mock('@alga-psa/db', () => ({
  registerAfterCommit: (...args: unknown[]) => registerAfterCommitMock(...args),
  createTenantKnex: (...args: unknown[]) => createTenantKnexMock(...args),
  runWithTenant: vi.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn()),
  withTransaction: (knex: unknown, callback: (trx: unknown) => Promise<unknown>) =>
    withTransactionMock(knex, callback),
  withTenantTransactionRetryReadOnly: (
    tenantId: string,
    callback: (trx: unknown) => Promise<unknown>
  ) => withTenantTransactionRetryReadOnlyMock(tenantId, callback),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => publishWorkflowEventMock(...args),
}));

vi.mock('@alga-psa/sla', () => ({
  startSlaForTicket: (...args: unknown[]) => startSlaForTicketMock(...args),
  recordFirstResponse: vi.fn(),
  recordResolution: (...args: unknown[]) => recordResolutionMock(...args),
  handlePriorityChange: vi.fn(),
  handlePolicyChange: vi.fn(),
  handleStatusChange: vi.fn(),
  handleResponseStateChange: vi.fn(),
  syncPauseState: (...args: unknown[]) => syncPauseStateMock(...args),
  dispatchSlaBackendActions: (...args: unknown[]) => dispatchSlaBackendActionsMock(...args),
}));

import { buildTicketResolutionSlaStageCompletionEvent } from '@alga-psa/shared/services/tickets/ticketSlaStageEvents';
import { __testHooks } from '../../../lib/eventBus/subscribers/slaSubscriber';

function createClosedTicketTrx(closedAt = '2026-04-28T22:24:44Z') {
  const chain = {
    where: vi.fn(),
    select: vi.fn(),
    first: vi.fn(async () => ({ closed_at: closedAt })),
  };
  chain.where.mockReturnValue(chain);
  chain.select.mockReturnValue(chain);

  return vi.fn((table: string) => {
    if (table !== 'tickets') {
      throw new Error(`Unexpected table ${table}`);
    }
    return chain;
  });
}

const TENANT_ID = '00000000-0000-0000-0000-000000000002';
const TICKET_ID = '00000000-0000-0000-0000-000000000003';
const USER_ID = '00000000-0000-0000-0000-000000000004';

function createCreatedTicketKnex() {
  const chain = {
    where: vi.fn(),
    select: vi.fn(),
    first: vi.fn(async () => ({
      client_id: '00000000-0000-0000-0000-000000000010',
      board_id: '00000000-0000-0000-0000-000000000011',
      priority_id: '00000000-0000-0000-0000-000000000012',
      entered_at: '2026-04-28T22:00:00Z',
    })),
  };
  chain.where.mockReturnValue(chain);
  chain.select.mockReturnValue(chain);

  return vi.fn((table: string) => {
    if (table !== 'tickets') {
      throw new Error(`Unexpected table ${table}`);
    }
    return chain;
  });
}

function createdEvent() {
  return {
    id: '00000000-0000-0000-0000-000000000006',
    eventType: 'TICKET_CREATED' as const,
    timestamp: '2026-04-28T22:00:01Z',
    payload: {
      tenantId: TENANT_ID,
      ticketId: TICKET_ID,
      userId: USER_ID,
    },
  };
}

const startAction = {
  kind: 'start',
  ticketId: TICKET_ID,
  policyId: '00000000-0000-0000-0000-000000000020',
  targets: [],
  schedule: {},
};

describe('slaSubscriber TICKET_CREATED handling', () => {
  beforeEach(() => {
    loggerMock.info.mockReset();
    loggerMock.error.mockReset();
    startSlaForTicketMock.mockReset();
    syncPauseStateMock.mockReset();
    dispatchSlaBackendActionsMock.mockReset();
    registerAfterCommitMock.mockReset();
    publishWorkflowEventMock.mockReset();
    createTenantKnexMock.mockResolvedValue({ knex: createCreatedTicketKnex() });
    withTransactionMock.mockImplementation(async (_knex, callback) => callback('trx'));
  });

  it('applies the creation status pause configuration', async () => {
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: startAction.policyId,
      sla_started_at: new Date('2026-04-28T22:00:00Z'),
      sla_response_due_at: null,
      sla_resolution_due_at: null,
      created_in_closed_status: false,
      backendActions: [startAction],
    });
    const pauseAction = { kind: 'pause', ticketId: TICKET_ID, reason: 'status_pause' };
    syncPauseStateMock.mockResolvedValue({
      success: true,
      was_paused: false,
      is_now_paused: true,
      backendActions: [pauseAction],
    });

    await __testHooks.handleTicketCreatedEvent(createdEvent());

    expect(syncPauseStateMock).toHaveBeenCalledWith('trx', TENANT_ID, TICKET_ID, USER_ID, {
      replayPausedState: true,
    });
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledWith([startAction, pauseAction]);
  });

  it.each(['policy lookup failed', undefined])(
    'rejects an unsuccessful SLA start (%s) so the event bus can retry',
    async (error) => {
      startSlaForTicketMock.mockResolvedValue({
        success: false,
        sla_policy_id: null,
        sla_started_at: null,
        sla_response_due_at: null,
        sla_resolution_due_at: null,
        error,
      });
      const rolledBack = vi.fn();
      withTransactionMock.mockImplementation(async (_knex, callback) => {
        try {
          return await callback('trx');
        } catch (failure) {
          rolledBack();
          throw failure;
        }
      });

      await expect(__testHooks.handleTicketCreatedEvent(createdEvent()))
        .rejects.toThrow(error || 'startSlaForTicket failed');

      expect(rolledBack).toHaveBeenCalledOnce();
      expect(syncPauseStateMock).not.toHaveBeenCalled();
      expect(registerAfterCommitMock).not.toHaveBeenCalled();
      expect(publishWorkflowEventMock).not.toHaveBeenCalled();
      expect(dispatchSlaBackendActionsMock).not.toHaveBeenCalled();
    }
  );

  it.each(['pause lookup failed', undefined])('rolls back a failed creation pause (%s)', async error => {
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: startAction.policyId,
      backendActions: [startAction],
    });
    syncPauseStateMock.mockResolvedValue({ success: false, error });
    const rolledBack = vi.fn();
    withTransactionMock.mockImplementation(async (_knex, callback) => {
      try {
        return await callback('trx');
      } catch (failure) {
        rolledBack();
        throw failure;
      }
    });

    await expect(__testHooks.handleTicketCreatedEvent(createdEvent()))
      .rejects.toThrow(error || 'syncPauseState failed');
    expect(rolledBack).toHaveBeenCalledOnce();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(dispatchSlaBackendActionsMock).not.toHaveBeenCalled();
  });

  it('treats a successful lookup with no policy as untracked, not a retryable failure', async () => {
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: null,
      sla_started_at: null,
      sla_response_due_at: null,
      sla_resolution_due_at: null,
    });

    await expect(__testHooks.handleTicketCreatedEvent(createdEvent())).resolves.toBeUndefined();

    expect(syncPauseStateMock).not.toHaveBeenCalled();
    expect(registerAfterCommitMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledWith([]);
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it.each([
    {},
    {
      workflowRunId: '00000000-0000-0000-0000-000000000030',
      workflowLineage: ['00000000-0000-0000-0000-000000000031', '00000000-0000-0000-0000-000000000032'],
    },
  ])('publishes the actual SLA deadline after commit with provenance %j, then dispatches its timer', async provenance => {
    const startedAt = new Date('2026-04-28T22:00:00Z');
    const resolutionDueAt = new Date('2026-04-29T22:00:00Z');
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: startAction.policyId,
      sla_started_at: startedAt,
      sla_response_due_at: new Date('2026-04-28T23:00:00Z'),
      sla_resolution_due_at: resolutionDueAt,
      backendActions: [startAction],
    });
    syncPauseStateMock.mockResolvedValue({ success: true, is_now_paused: false });
    const order: string[] = [];
    withTransactionMock.mockImplementation(async (_knex, callback) => {
      const actions = await callback('trx');
      expect(publishWorkflowEventMock).not.toHaveBeenCalled();
      expect(dispatchSlaBackendActionsMock).not.toHaveBeenCalled();
      order.push('commit');
      return actions;
    });
    publishWorkflowEventMock.mockImplementation(async () => { order.push('stage'); });
    dispatchSlaBackendActionsMock.mockImplementation(async () => { order.push('timer'); });

    const event = createdEvent();
    await __testHooks.handleTicketCreatedEvent({ ...event, payload: { ...event.payload, ...provenance } });

    expect(startSlaForTicketMock).toHaveBeenCalledWith(
      'trx', TENANT_ID, TICKET_ID,
      '00000000-0000-0000-0000-000000000010',
      '00000000-0000-0000-0000-000000000011',
      '00000000-0000-0000-0000-000000000012', startedAt
    );
    expect(registerAfterCommitMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'TICKET_SLA_STAGE_ENTERED',
      payload: expect.objectContaining({
        ticketId: TICKET_ID,
        slaPolicyId: startAction.policyId,
        stage: 'resolution',
        enteredAt: startedAt.toISOString(),
        targetAt: resolutionDueAt.toISOString(),
        ...provenance,
      }),
      ctx: expect.objectContaining({ tenantId: TENANT_ID }),
    }), { strict: true });
    const payload = publishWorkflowEventMock.mock.calls[0][0].payload;
    expect(payload.workflowRunId).toEqual(provenance.workflowRunId);
    expect(payload.workflowLineage).toEqual(provenance.workflowLineage);
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledWith([startAction]);
    expect(order).toEqual(['commit', 'stage', 'timer']);
  });

  it('T317: propagates a post-commit stage publication failure, keeps the timer, and retries with the same idempotency key', async () => {
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: startAction.policyId,
      sla_started_at: new Date('2026-04-28T22:00:00Z'),
      sla_resolution_due_at: new Date('2026-04-29T22:00:00Z'),
      backendActions: [startAction],
    });
    syncPauseStateMock.mockResolvedValue({ success: true, is_now_paused: false });
    // Use the real hook queue: its flush deliberately swallows failures. A mock that simply
    // awaited each hook would incorrectly make the old subscriber appear to propagate them.
    registerAfterCommitMock.mockImplementation(registerAfterCommit);
    let commits = 0;
    withTransactionMock.mockImplementation(async (_knex, callback) => {
      const trx = {};
      const result = await callback(trx);
      commits++;
      await flushAfterCommitHooks(trx);
      return result;
    });
    publishWorkflowEventMock.mockImplementationOnce(async () => {
      expect(commits).toBe(1);
      throw new Error('stage publication unavailable');
    }).mockImplementationOnce(async () => { expect(commits).toBe(2); });

    await expect(__testHooks.handleTicketCreatedEvent(createdEvent()))
      .rejects.toThrow('stage publication unavailable');
    expect(commits).toBe(1);
    // The SLA is committed, so its timer is dispatched even though the stage event could not be
    // published; the failure is raised afterwards, so delivery recovery still redelivers (F155).
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledExactlyOnceWith([startAction]);

    await __testHooks.handleTicketCreatedEvent(createdEvent());
    expect(publishWorkflowEventMock).toHaveBeenCalledTimes(2);
    const [first, retry] = publishWorkflowEventMock.mock.calls.map(([event]) => event);
    expect(first.idempotencyKey).toBe(`ticket:${TICKET_ID}:sla:resolution:entered:2026-04-28T22:00:00.000Z`);
    expect(retry).toEqual(first);
    // The redelivery dispatches the same start for the same ticket, which the Temporal backend
    // treats as already started (see ee/server/src/lib/sla/__tests__/TemporalSlaBackend.test.ts),
    // so no second workflow is started.
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledTimes(2);
    expect(dispatchSlaBackendActionsMock.mock.calls.every(([actions]) => actions === undefined || JSON.stringify(actions) === JSON.stringify([startAction]))).toBe(true);
  });

  it('T278: publishes no stage or timer when committing the SLA transaction fails', async () => {
    startSlaForTicketMock.mockResolvedValue({
      success: true, sla_policy_id: startAction.policyId,
      sla_started_at: new Date('2026-04-28T22:00:00Z'),
      sla_resolution_due_at: new Date('2026-04-29T22:00:00Z'),
      backendActions: [startAction],
    });
    syncPauseStateMock.mockResolvedValue({ success: true, is_now_paused: false });
    withTransactionMock.mockImplementation(async (_knex, callback) => {
      await callback('trx');
      throw new Error('commit failed');
    });
    await expect(__testHooks.handleTicketCreatedEvent(createdEvent())).rejects.toThrow('commit failed');
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
    expect(dispatchSlaBackendActionsMock).not.toHaveBeenCalled();
  });

  it('does not start or pause a timer for a ticket created closed', async () => {
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: startAction.policyId,
      sla_started_at: new Date('2026-04-28T22:00:00Z'),
      sla_response_due_at: null,
      sla_resolution_due_at: null,
      created_in_closed_status: true,
    });

    await __testHooks.handleTicketCreatedEvent(createdEvent());

    expect(syncPauseStateMock).not.toHaveBeenCalled();
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledWith([]);
  });

  it('dispatches only the start action for a normal status', async () => {
    startSlaForTicketMock.mockResolvedValue({
      success: true,
      sla_policy_id: startAction.policyId,
      sla_started_at: new Date('2026-04-28T22:00:00Z'),
      sla_response_due_at: null,
      sla_resolution_due_at: null,
      created_in_closed_status: false,
      backendActions: [startAction],
    });
    syncPauseStateMock.mockResolvedValue({
      success: true,
      was_paused: false,
      is_now_paused: false,
    });

    await __testHooks.handleTicketCreatedEvent(createdEvent());

    expect(syncPauseStateMock).toHaveBeenCalledTimes(1);
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledWith([startAction]);
  });
});

describe('slaSubscriber TICKET_CLOSED handling', () => {
  it('T317: rejects a failed completion publication, still signals completion, and reuses the idempotency key on redelivery', async () => {
    const stageCompletionEvent = buildTicketResolutionSlaStageCompletionEvent({
      tenantId: TENANT_ID, ticketId: TICKET_ID, slaPolicyId: startAction.policyId,
      slaStartedAt: '2026-04-28T20:00:00.000Z', slaResolutionDueAt: '2026-04-28T23:00:00.000Z',
      closedAt: '2026-04-28T22:24:44.000Z',
    });
    recordResolutionMock.mockResolvedValue({ success: true, met: true, recorded_at: new Date('2026-04-28T22:24:44.000Z'), stageCompletionEvent });
    withTenantTransactionRetryReadOnlyMock.mockImplementation(async (_tenantId, callback) => callback(createClosedTicketTrx()));
    publishWorkflowEventMock.mockRejectedValueOnce(new Error('event delivery unavailable')).mockResolvedValueOnce(undefined);
    const event = { ...createdEvent(), eventType: 'TICKET_CLOSED' };
    await expect(__testHooks.handleTicketClosedEvent(event)).rejects.toThrow('event delivery unavailable');
    // The resolution is committed, so the clock is told regardless of the publish (F155).
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledOnce();
    await __testHooks.handleTicketClosedEvent(event);
    expect(publishWorkflowEventMock.mock.calls.map(([published]) => published.idempotencyKey)).toEqual([stageCompletionEvent!.idempotencyKey, stageCompletionEvent!.idempotencyKey]);
    // The completion signal of the redelivery is the same signal for the same ticket.
    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledTimes(2);
  });

  it.each(['TICKET_SLA_STAGE_MET', 'TICKET_SLA_STAGE_BREACHED'] as const)('publishes %s once after resolution commits, independent of the close producer', async eventType => {
    publishWorkflowEventMock.mockReset();
    dispatchSlaBackendActionsMock.mockReset();
    const closedAt = '2026-04-28T22:24:44.000Z';
    const stageCompletionEvent = buildTicketResolutionSlaStageCompletionEvent({
      tenantId: TENANT_ID, ticketId: TICKET_ID, slaPolicyId: startAction.policyId,
      slaStartedAt: '2026-04-28T20:00:00.000Z',
      slaResolutionDueAt: eventType === 'TICKET_SLA_STAGE_MET' ? '2026-04-28T23:00:00.000Z' : '2026-04-28T21:00:00.000Z',
      closedAt,
    });
    const order: string[] = [];
    recordResolutionMock.mockResolvedValue({ success: true, met: eventType === 'TICKET_SLA_STAGE_MET', recorded_at: new Date(closedAt), stageCompletionEvent });
    withTenantTransactionRetryReadOnlyMock.mockImplementation(async (_tenantId, callback) => {
      const result = await callback(createClosedTicketTrx(closedAt));
      expect(publishWorkflowEventMock).not.toHaveBeenCalled();
      order.push('commit');
      return result;
    });
    publishWorkflowEventMock.mockImplementation(async () => { order.push('stage'); });
    dispatchSlaBackendActionsMock.mockImplementation(async () => { order.push('timer'); });
    await __testHooks.handleTicketClosedEvent({ ...createdEvent(), eventType: 'TICKET_CLOSED' });
    expect(publishWorkflowEventMock).toHaveBeenCalledOnce();
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(expect.objectContaining({ eventType, payload: stageCompletionEvent!.payload, idempotencyKey: stageCompletionEvent!.idempotencyKey }), { strict: true });
    expect(order).toEqual(['commit', 'stage', 'timer']);
  });

  beforeEach(() => {
    loggerMock.info.mockReset();
    loggerMock.error.mockReset();
    loggerMock.warn.mockReset();
    loggerMock.debug.mockReset();
    recordResolutionMock.mockReset();
    publishWorkflowEventMock.mockReset();
    withTenantTransactionRetryReadOnlyMock.mockReset();
    dispatchSlaBackendActionsMock.mockReset();
  });

  it('rethrows recordResolution failures so the event bus can retry', async () => {
    const trx = createClosedTicketTrx();
    withTenantTransactionRetryReadOnlyMock.mockImplementation(async (_tenantId, callback) => callback(trx));
    recordResolutionMock.mockResolvedValue({
      success: false,
      met: null,
      recorded_at: new Date('2026-04-28T22:24:44Z'),
      error: 'transient failure',
    });

    const event = {
      id: '00000000-0000-0000-0000-000000000001',
      eventType: 'TICKET_CLOSED' as const,
      timestamp: '2026-04-28T22:24:45Z',
      payload: {
        tenantId: '00000000-0000-0000-0000-000000000002',
        ticketId: '00000000-0000-0000-0000-000000000003',
        userId: '00000000-0000-0000-0000-000000000004',
      },
    };

    await expect(__testHooks.handleTicketClosedEvent(event)).rejects.toThrow('transient failure');
    expect(loggerMock.error).toHaveBeenCalledWith(
      '[SlaSubscriber] recordResolution returned failure',
      expect.objectContaining({
        tenantId: '00000000-0000-0000-0000-000000000002',
        ticketId: '00000000-0000-0000-0000-000000000003',
        error: 'transient failure',
      })
    );
    // Nothing committed, so no backend action may be dispatched.
    expect(dispatchSlaBackendActionsMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });

  it('dispatches backend actions only after the transaction resolves', async () => {
    const trx = createClosedTicketTrx();
    const callOrder: string[] = [];
    withTenantTransactionRetryReadOnlyMock.mockImplementation(async (_tenantId, callback) => {
      const result = await callback(trx);
      callOrder.push('transaction-resolved');
      return result;
    });
    dispatchSlaBackendActionsMock.mockImplementation(async () => {
      callOrder.push('dispatch');
    });

    const backendActions = [
      { kind: 'complete', ticketId: '00000000-0000-0000-0000-000000000003', type: 'resolution', met: true },
    ];
    recordResolutionMock.mockResolvedValue({
      success: true,
      met: true,
      recorded_at: new Date('2026-04-28T22:24:44Z'),
      backendActions,
    });

    const event = {
      id: '00000000-0000-0000-0000-000000000005',
      eventType: 'TICKET_CLOSED' as const,
      timestamp: '2026-04-28T22:24:45Z',
      payload: {
        tenantId: '00000000-0000-0000-0000-000000000002',
        ticketId: '00000000-0000-0000-0000-000000000003',
        userId: '00000000-0000-0000-0000-000000000004',
      },
    };

    await __testHooks.handleTicketClosedEvent(event);

    expect(dispatchSlaBackendActionsMock).toHaveBeenCalledWith(backendActions);
    expect(callOrder).toEqual(['transaction-resolved', 'dispatch']);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });
});
