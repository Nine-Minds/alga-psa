import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamAssignmentError } from '@alga-psa/shared/services/tickets/teamAssignmentCore';

const state = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), transitions: vi.fn(), rollback: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => Promise<unknown>) => {
    try { return await fn({}); } catch (error) { state.rollback(); throw error; }
  },
}));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({ TicketModel: { createTicketWithRetry: state.create, updateTicket: state.update } }));
vi.mock('@alga-psa/shared/inboundWebhooks/externalEntityMappings', () => ({ lookupAlgaEntityByExternalId: async () => ({ algaEntityId: 'ticket' }) }));
vi.mock('@shared/lib/tickets/ticketLifecycleEvents', () => ({
  contactSuppressedTicketCreation: (publisher: unknown) => publisher,
  captureTicketTransitionSnapshot: async () => ({}),
  publishTicketTransitionsAfterCommit: state.transitions,
}));
vi.mock('@alga-psa/shared/workflow/adapters/workflowEventPublisher', () => ({ WorkflowEventPublisher: class {} }));

import { WorkflowEventPublisher } from '@alga-psa/shared/workflow/adapters/workflowEventPublisher';
import { ticketInboundActions } from './inboundActions';
const ctx = { tenant: 'tenant', webhookSlug: 'team-rule', deliveryId: 'delivery', headers: {}, rawBody: {}, idempotencyKey: null };

beforeEach(() => vi.clearAllMocks());

describe('inbound team assignment refusals', () => {
  it.each([{ assigned_team_id: 'team' }, { assigned_to: 'lead' }])('wires update and assignment publication in the transaction (%j)', async fields => {
    state.update.mockResolvedValueOnce({ ticket_id: 'ticket', assigned_to: 'lead', assigned_team_id: 'team' });
    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle(ctx, { external_id: 'external', ...fields } as any)).toMatchObject({ success: true });
    expect(state.update).toHaveBeenCalledExactlyOnceWith('ticket', fields, 'tenant', expect.anything(), {}, expect.any(WorkflowEventPublisher));
    expect(state.transitions).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      publishAssignment: true,
      assignmentPayloadExtras: { suppressInternalNotifications: true },
    }));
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
