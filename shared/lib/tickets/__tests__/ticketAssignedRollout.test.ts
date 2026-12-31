import { describe, expect, it } from 'vitest';
import { buildTicketAssignedPayload, buildTicketTeamAssignedPayload, readAssignedTeamId } from '../ticketWorkflowEventPayloads';

// Rolling-deploy safety (alga0002106): pods still running the previous ticketEmailSubscriber cast
// `changes.assigned_team_id` to a string for a uuid query, so the key must not be emitted at all.
describe('TICKET_ASSIGNED team payload rollout safety', () => {
  const payload = buildTicketTeamAssignedPayload({ ticketId: 't1', assignedByUserId: 'u1', teamId: 'team-1' }) as Record<string, any>;

  it('never carries changes.assigned_team_id (old subscribers would crash on a non-string)', () => {
    expect(payload.changes?.assigned_team_id).toBeUndefined();
  });

  it('carries the team as top-level assignedTeamId and readAssignedTeamId reads it', () => {
    expect(payload.assignedTeamId).toBe('team-1');
    expect(readAssignedTeamId(payload)).toBe('team-1');
  });

  it('still reads the team from events emitted by earlier builds', () => {
    expect(readAssignedTeamId({ changes: { assigned_team_id: 'team-2' } })).toBe('team-2');
    expect(readAssignedTeamId({ changes: { assigned_team_id: { old: null, new: 'team-3' } } })).toBe('team-3');
  });

  it('strips structured team changes from generic assignment events without mutating update changes', () => {
    const changes = {
      assigned_team_id: { old: 'team-1', new: 'team-2' },
      assigned_to: { old: null, new: 'lead-2' },
      priority_id: { old: 'low', new: 'high' },
    };
    const genericPayload = buildTicketAssignedPayload({
      ticketId: 't1', userId: 'lead-2', assignedTeamId: 'team-2', changes,
    }) as Record<string, any>;

    expect(genericPayload.changes).not.toHaveProperty('assigned_team_id');
    expect(genericPayload.changes).toEqual({ assigned_to: changes.assigned_to, priority_id: changes.priority_id });
    expect(readAssignedTeamId(genericPayload)).toBe('team-2');
    expect(changes.assigned_team_id).toEqual({ old: 'team-1', new: 'team-2' });
  });
});
