import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
vi.mock('../../../services/tickets/teamAssignmentCore', () => {
  class TeamAssignmentError extends Error {
    constructor(readonly kind: 'ticket_not_found' | 'team_not_found' | 'team_lead_missing') {
      super(kind);
    }
  }
  return { TeamAssignmentError };
});

import { tenantDb } from '@alga-psa/db';
import { prepareBoardDefaultTeam, resolveBoardDefaultRouting } from '../boardDefaultRouting';
import { TeamAssignmentError } from '../../../services/tickets/teamAssignmentCore';

describe('prepareBoardDefaultTeam', () => {
  beforeEach(() => vi.clearAllMocks());

  it('logs and skips a deleted default team without failing ticket creation', async () => {
    const prepare = vi.fn().mockRejectedValue(new TeamAssignmentError('team_not_found'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(prepareBoardDefaultTeam(prepare, { tenant: 'tenant', teamId: 'deleted-team', boardId: 'board' }))
      .resolves.toBeUndefined();
    expect(warning).toHaveBeenCalledWith(
      'Ignoring stale board default team during ticket creation',
      expect.objectContaining({ teamId: 'deleted-team', reason: 'team_not_found' }),
    );
    warning.mockRestore();
  });
  it('soft-fails a default team without a lead', async () => {
    const prepare = vi.fn().mockRejectedValue(new TeamAssignmentError('team_lead_missing'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(prepareBoardDefaultTeam(prepare, { tenant: 'tenant', teamId: 'team', boardId: 'board' })).resolves.toBeUndefined();
      expect(warning).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reason: 'team_lead_missing' }));
    } finally { warning.mockRestore(); }
  });

  it('does not replace an explicit team lead with the board default user', async () => {
    vi.mocked(tenantDb).mockReturnValue({ table: () => ({ where: () => ({ first: async () => ({ default_assigned_to: 'board-user', default_assigned_team_id: 'board-team' }) }) }) } as any);
    await expect(resolveBoardDefaultRouting({} as any, 'tenant', { board_id: 'board', assigned_team_id: 'explicit-team' })).resolves.toEqual({});
  });

});
