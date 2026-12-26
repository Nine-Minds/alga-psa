import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamAssignmentError } from '@alga-psa/shared/services/tickets/teamAssignmentCore';

const state = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), transitions: vi.fn(), rollback: vi.fn(),
  capture: vi.fn(), lock: vi.fn(), publish: vi.fn(),
  row: {} as Record<string, unknown>,
  afterCommit: [] as Array<() => Promise<void>>,
}));
function trx(table: string): any {
  let locked = false;
  const query: any = {
    select: () => query,
    where: () => query,
    whereIn: async () => [],
    forUpdate: () => { locked = true; return query; },
    first: async () => {
      if (locked) await state.lock();
      return table === 'tickets' ? { ...state.row } : undefined;
    },
  };
  return query;
}
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: (conn: typeof trx) => ({ table: conn }),
  registerAfterCommit: (_trx: unknown, callback: () => Promise<void>) => state.afterCommit.push(callback),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => Promise<unknown>) => {
    try {
      const result = await fn(trx);
      for (const callback of state.afterCommit) await callback();
      return result;
    } catch (error) { state.rollback(); throw error; }
  },
}));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({ TicketModel: { createTicketWithRetry: state.create, updateTicket: state.update } }));
vi.mock('@alga-psa/shared/inboundWebhooks/externalEntityMappings', () => ({ lookupAlgaEntityByExternalId: async () => ({ algaEntityId: 'ticket' }) }));
vi.mock('@shared/lib/tickets/ticketLifecycleEvents', () => ({
  contactSuppressedTicketCreation: (publisher: unknown) => publisher,
  captureTicketTransitionSnapshot: state.capture,
  publishTicketTransitionsAfterCommit: state.transitions,
}));
vi.mock('@alga-psa/shared/workflow/adapters/workflowEventPublisher', () => ({ WorkflowEventPublisher: class {} }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: state.publish }));

import { ticketInboundActions } from './inboundActions';
const ctx = { tenant: 'tenant', webhookSlug: 'team-rule', deliveryId: 'delivery', headers: {}, rawBody: {}, idempotencyKey: null };

beforeEach(() => {
  vi.resetAllMocks();
  state.capture.mockResolvedValue({});
  state.afterCommit = [];
  state.row = { ticket_id: 'ticket', status_id: 'status', priority_id: 'priority',
    board_id: 'board', assigned_to: null, assigned_team_id: null };
});

describe('inbound team assignment refusals', () => {
  it('announces an applied team without addressing the client', async () => {
    state.update.mockResolvedValueOnce({ ticket_id: 'ticket', assigned_to: 'lead', assigned_team_id: 'team' });
    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle(ctx, { external_id: 'external', assigned_team_id: 'team' } as any)).toMatchObject({ success: true });
    // No publisher: this action never published TICKET_UPDATED, so a delivery
    // repeating stored values cannot mail the client, the resources or the watchers.
    expect(state.update).toHaveBeenCalledExactlyOnceWith(
      'ticket', { assigned_team_id: 'team' }, 'tenant', expect.anything(), expect.objectContaining({ source: 'api' }), { boardFieldPolicy: 'fallback' },
    );
    expect(state.transitions).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      publishAssignment: true,
      assignmentPayloadExtras: { suppressContactNotifications: true },
    }));
  });

  it('publishes no assignment of its own when a delivery applies no team', async () => {
    state.update.mockResolvedValueOnce({ ticket_id: 'ticket', assigned_to: 'lead', assigned_team_id: null });
    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle(ctx, { external_id: 'external', assigned_to: 'lead' } as any)).toMatchObject({ success: true });
    expect(state.update).toHaveBeenCalledExactlyOnceWith(
      'ticket', { assigned_to: 'lead' }, 'tenant', expect.anything(), expect.objectContaining({ source: 'api' }), { boardFieldPolicy: 'fallback' },
    );
    const [, params] = state.transitions.mock.calls[0];
    expect(params).not.toHaveProperty('publishAssignment');
    expect(params).not.toHaveProperty('assignmentPayloadExtras');
  });

  it.each(['createTicket', 'updateTicketByExternalId'])('%s reports the readable reason after transaction rollback', async name => {
    const error = new TeamAssignmentError('team_lead_missing');
    state.create.mockRejectedValue(error);
    state.update.mockRejectedValue(error);
    const action = ticketInboundActions.find(action => action.name === name)!;
    const result = await action.handle(ctx, { title: 'Team ticket', external_id: 'external', assigned_team_id: 'team' } as any);
    expect(result).toEqual({ success: false, entityType: 'ticket', externalId: 'external', message: 'Team lead not found', metadata: { code: 'VALIDATION_ERROR', reason: 'team_lead_missing' } });
    expect(state.rollback).toHaveBeenCalledTimes(1);
    expect(state.transitions).not.toHaveBeenCalled();
  });
});

describe('inbound assignment transition snapshots', () => {
  beforeEach(async () => {
    // Keep the real snapshot, event decisions and after-commit publication;
    // only persistence and the competing transaction's commit are simulated.
    const lifecycle = await vi.importActual<typeof import('@shared/lib/tickets/ticketLifecycleEvents')>(
      '@shared/lib/tickets/ticketLifecycleEvents');
    state.capture.mockImplementation(lifecycle.captureTicketTransitionSnapshot);
    state.transitions.mockImplementation(lifecycle.publishTicketTransitionsAfterCommit);
  });

  it.each([null, 'lead'])('does not announce a concurrent team assignment during a title edit (previous assignee %s)', async assignedTo => {
    state.row.assigned_to = assignedTo;
    const commitConcurrentAssignment = () => {
      state.row.assigned_to = 'lead';
      state.row.assigned_team_id = 'team';
    };
    // A locking read waits for the other writer and sees its committed row.
    state.lock.mockImplementation(commitConcurrentAssignment);
    state.update.mockImplementation(async (_id, patch) => {
      // Without the action's lock, this is when the model would first wait,
      // leaving the earlier transition snapshot stale.
      commitConcurrentAssignment();
      Object.assign(state.row, patch);
      return { ...state.row };
    });

    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle(ctx, { external_id: 'external', title: 'New title' } as any)).toMatchObject({ success: true });
    expect(state.row).toMatchObject({ title: 'New title', assigned_to: 'lead', assigned_team_id: 'team' });
    expect(state.publish).not.toHaveBeenCalled();
    expect(state.lock).toHaveBeenCalledTimes(1);
    expect(state.lock.mock.invocationCallOrder[0]).toBeLessThan(state.capture.mock.invocationCallOrder[0]);
    expect(state.capture.mock.invocationCallOrder[0]).toBeLessThan(state.update.mock.invocationCallOrder[0]);
  });

  it('still publishes its own team assignment once after commit', async () => {
    state.update.mockImplementation(async (_id, patch) => {
      Object.assign(state.row, patch, { assigned_to: 'lead' });
      return { ...state.row };
    });
    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle(ctx, { external_id: 'external', assigned_team_id: 'team' } as any)).toMatchObject({ success: true });
    expect(state.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      eventType: 'TICKET_ASSIGNED',
      payload: expect.objectContaining({ userId: 'lead', assignedTeamId: 'team', suppressContactNotifications: true }),
    }));
  });

  it('publishes nothing for a delivery that repeats the stored routing', async () => {
    state.row.assigned_to = 'lead';
    state.row.assigned_team_id = 'team';
    state.update.mockImplementation(async (_id, patch) => {
      Object.assign(state.row, patch);
      return { ...state.row };
    });
    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle(ctx, { external_id: 'external', assigned_to: 'lead', assigned_team_id: 'team' } as any))
      .toMatchObject({ success: true });
    expect(state.publish).not.toHaveBeenCalled();
  });
});
