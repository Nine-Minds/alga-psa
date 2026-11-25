import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketModel } from '../ticketModel';
import { assertHumanWorkAssignee } from '../../lib/humanWork/assertHumanWorkAssignee';
import { assertActorMayAssign } from '../../lib/humanWork/seatAssigneeAudience';
import { recordTicketAssigneeChange } from '@alga-psa/db';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any) => ({ table: conn, tenantJoin: (query: any) => query }),
  recordTicketAssigneeChange: vi.fn(),
  recordSeatTicketCreated: vi.fn(),
  releaseSeatTicketOnMove: async () => ({ assigneeCleared: false }),
}));
vi.mock('../../../packages/db/src/lib/tenantDb', () => ({
  tenantDb: (conn: any) => ({ table: conn }),
}));
vi.mock('../../lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('../../lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));

vi.mock('../../services/numberingService', () => ({ SharedNumberingService: { getNextNumber: async () => 'TIC-1' } }));
vi.mock('../../lib/tickets/boardDefaultWatchers', () => ({ applyBoardDefaultWatchers: async () => ({}) }));
vi.mock('../../lib/ticketChecklists', () => ({ applyMatchingChecklistTemplates: vi.fn() }));
vi.mock('../../lib/ticketRequesterDisplay', () => ({
  loadTicketRequesterIdentity: async () => ({}), resolveTicketRequesterLabel: () => undefined,
}));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ticketId = id(1), teamId = id(2), lead = id(3), member = id(4), explicit = id(5), inactive = id(6);

// Runs the real model and core. Rollback and foreign keys are integration coverage.
function fixture() {
  const rows: Record<string, any[]> = {
    tickets: [{ ticket_id: ticketId, assigned_to: null, assigned_team_id: null, title: 'Before' }],
    teams: [{ team_id: teamId, manager_id: lead }],
    team_members: [lead, member, inactive].map(user_id => ({ user_id, team_id: teamId, is_inactive: user_id === inactive })),
    ticket_resources: [], boards: [],
  };
  const writes: Array<{ table: string; data: any }> = [];
  const trx: any = (table: string) => {
    let selected = rows[table] ?? [];
    const builder: any = {
      where(criteria: any, value?: any) {
        const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
        selected = selected.filter(row => entries.every(([key, val]) => row[String(key).split('.').pop()!] === val));
        return builder;
      },
      andWhere: (key: string, value: any) => builder.where(key, value),
      whereIn(key: string, values: any[]) { selected = selected.filter(row => values.includes(row[key])); return builder; },
      first: async () => selected[0] ? { ...selected[0] } : undefined,
      select: async () => selected.map(row => ({ ...row })),
      insert(data: any) { rows[table].push(...(Array.isArray(data) ? data : [data])); return Promise.resolve(); },
      delete() { rows[table] = rows[table].filter(row => !selected.includes(row)); return Promise.resolve(); },
      update(data: any) {
        if (table === 'tickets' && 'assigned_to' in data) {
          for (const ticket of selected) {
            if (ticket.assigned_to !== data.assigned_to && rows.ticket_resources.some(resource =>
              resource.ticket_id === ticket.ticket_id && resource.assigned_to === ticket.assigned_to)) {
              throw new Error('ticket_resources composite foreign key violation');
            }
          }
        }
        writes.push({ table, data });
        selected.forEach(row => Object.assign(row, data));
        return { returning: async () => selected.map(row => ({ ...row })) };
      },
    };
    return builder;
  };
  trx.fn = { now: () => new Date() };
  return { trx, rows, writes };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertHumanWorkAssignee).mockResolvedValue(undefined);
  vi.mocked(assertActorMayAssign).mockResolvedValue(undefined);
});

describe('model team column enforcement', () => {
  it('refuses an implicit lead assignment on a sync_updates child before any write or event', async () => {
    const { trx, rows, writes } = fixture();
    rows.tickets[0].master_ticket_id = id(30);
    rows.ticket_bundle_settings = [{ master_ticket_id: id(30), mode: 'sync_updates' }];
    const publishTicketUpdated = vi.fn();
    await expect(TicketModel.updateTicket(ticketId, { assigned_team_id: teamId, title: 'Changed' }, id(20), trx, {}, { publishTicketUpdated } as any))
      .rejects.toThrow('This ticket is bundled; workflow fields are locked (assigned_to). Update the master ticket instead.');
    expect(rows.tickets[0]).toMatchObject({ title: 'Before', assigned_to: null, assigned_team_id: null });
    expect(writes).toEqual([]);
    expect(rows.ticket_resources).toEqual([]);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
    expect(publishTicketUpdated).not.toHaveBeenCalled();
  });

  it.each(['link_only', null, undefined])('allows implicit assignment for an unlocked child (mode %s)', async mode => {
    const { trx, rows } = fixture();
    rows.tickets[0].master_ticket_id = id(30);
    rows.ticket_bundle_settings = mode === undefined ? [] : [{ master_ticket_id: id(30), mode }];
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    expect(rows.tickets[0]).toMatchObject({ assigned_team_id: teamId, assigned_to: lead });
    expect(rows.ticket_resources).toEqual([expect.objectContaining({ additional_user_id: member, role: 'team_member' })]);
    expect(recordTicketAssigneeChange).toHaveBeenCalledTimes(1);
  });

  it('keeps an existing principal when setting a team on a sync_updates child', async () => {
    const { trx, rows } = fixture();
    Object.assign(rows.tickets[0], { master_ticket_id: id(30), assigned_to: explicit });
    rows.ticket_bundle_settings = [{ master_ticket_id: id(30), mode: 'sync_updates' }];
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    expect(rows.tickets[0]).toMatchObject({ assigned_team_id: teamId, assigned_to: explicit });
    expect(rows.ticket_resources.map(row => row.additional_user_id)).toEqual([lead, member]);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  });

  it.each([explicit, member])('re-keys team resources on a later principal-only update (%s)', async nextAssignee => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    const publishTicketUpdated = vi.fn();
    await TicketModel.updateTicket(ticketId, { assigned_to: nextAssignee }, id(20), trx, {}, { publishTicketUpdated } as any);
    expect(rows.tickets[0]).toMatchObject({ assigned_team_id: teamId, assigned_to: nextAssignee });
    expect(rows.ticket_resources).toEqual(nextAssignee === explicit
      ? [expect.objectContaining({ additional_user_id: member, assigned_to: explicit, role: 'team_member' })]
      : []);
    expect(publishTicketUpdated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      changes: expect.objectContaining({ assigned_to: { old: lead, new: nextAssignee } }),
    }));
  });
  it('restores the guarded lead when clearing a principal while retaining its team', async () => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId, assigned_to: explicit }, id(20), trx);
    const publishTicketUpdated = vi.fn();
    await TicketModel.updateTicket(ticketId, { assigned_to: null }, id(20), trx, {}, { publishTicketUpdated } as any);
    expect(rows.tickets[0]).toMatchObject({ assigned_team_id: teamId, assigned_to: lead });
    expect(rows.ticket_resources).toEqual([expect.objectContaining({ additional_user_id: member, assigned_to: lead })]);
    expect(publishTicketUpdated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      changes: expect.objectContaining({ assigned_to: { old: explicit, new: lead } }),
    }));
  });

  it('allows clearing both the team and principal together', async () => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    await TicketModel.updateTicket(ticketId, { assigned_team_id: null, assigned_to: null }, id(20), trx);
    expect(rows.tickets[0]).toMatchObject({ assigned_team_id: null, assigned_to: null });
  });

  it('refuses principal clearing if the retained team no longer has a lead', async () => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    rows.teams[0].manager_id = null;
    const publishTicketUpdated = vi.fn();
    await expect(TicketModel.updateTicket(ticketId, { assigned_to: null }, id(20), trx, {}, { publishTicketUpdated } as any))
      .rejects.toMatchObject({ kind: 'team_lead_missing' });
    expect(publishTicketUpdated).not.toHaveBeenCalled();
  });

  it.each([null, explicit])('resolves a team patch with assignee %s before publishing', async (assignedTo) => {
    const { trx, rows, writes } = fixture();
    const publishTicketUpdated = vi.fn(async () => {
      expect(rows.tickets[0].assigned_to).toBe(assignedTo ?? lead);
      expect(rows.ticket_resources.map(row => row.additional_user_id)).toEqual(assignedTo ? [lead, member] : [member]);
    });
    const result = await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId, assigned_to: assignedTo }, id(20), trx, {}, { publishTicketUpdated } as any);
    expect(result).toMatchObject({ assigned_team_id: teamId, assigned_to: assignedTo ?? lead });
    expect(writes[0].data).not.toHaveProperty('assigned_team_id');
    expect(publishTicketUpdated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      changes: expect.objectContaining({ assigned_to: { old: null, new: assignedTo ?? lead } }),
    }));
    expect(recordTicketAssigneeChange).toHaveBeenCalledTimes(1);
    expect(assertActorMayAssign).toHaveBeenCalled();
    expect(rows.ticket_resources.some(row => row.additional_user_id === inactive)).toBe(false);
  });

  it('rejects a leadless team before storing the team or publishing', async () => {
    const { trx, rows } = fixture();
    rows.teams[0].manager_id = null;
    const publishTicketUpdated = vi.fn();
    await expect(TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx, {}, { publishTicketUpdated } as any))
      .rejects.toMatchObject({ kind: 'team_lead_missing', message: 'Team lead not found' });
    expect(rows.tickets[0].assigned_team_id).toBeNull();
    expect(rows.ticket_resources).toEqual([]);
    expect(publishTicketUpdated).not.toHaveBeenCalled();
  });

  it('propagates the human-work guard refusal before assigning the lead', async () => {
    const { trx, rows } = fixture();
    const refusal = new Error('Seat technician cannot work this ticket');
    vi.mocked(assertHumanWorkAssignee).mockRejectedValueOnce(refusal);
    await expect(TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx)).rejects.toBe(refusal);
    expect(rows.tickets[0].assigned_team_id).toBeNull();
    expect(rows.ticket_resources).toEqual([]);
  });

  it('switches additively and clears with keep_all, retaining assignee and resources', async () => {
    const { trx, rows } = fixture();
    rows.tickets[0].assigned_to = explicit;
    rows.tickets[0].assigned_team_id = id(9);
    rows.ticket_resources.push({ ticket_id: ticketId, additional_user_id: id(10), assigned_to: explicit });
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    expect(rows.ticket_resources.map(row => row.additional_user_id)).toEqual([id(10), lead, member]);
    await TicketModel.updateTicket(ticketId, { assigned_team_id: null }, id(20), trx);
    expect(rows.tickets[0]).toMatchObject({ assigned_team_id: null, assigned_to: explicit });
    expect(rows.ticket_resources).toHaveLength(3);
  });
  it.each([undefined, explicit])('creates with resolved team routing before TICKET_CREATED (%s)', async assignedTo => {
    const { trx, rows } = fixture();
    const business = vi.spyOn(TicketModel, 'validateBusinessRules').mockResolvedValue({ valid: true });
    const billing = vi.spyOn(TicketModel, 'resolveTicketBillingProfileId').mockResolvedValue(null);
    const publishTicketCreated = vi.fn(async ({ ticketId: createdId }) => {
      expect(rows.tickets.find(row => row.ticket_id === createdId)).toMatchObject({ assigned_to: assignedTo ?? lead, assigned_team_id: teamId });
      expect(rows.ticket_resources).toHaveLength(assignedTo ? 2 : 1);
    });
    try {
      const created = await TicketModel.createTicket({ title: 'Team create', client_id: id(11), board_id: id(12), status_id: id(13), priority_id: id(14), assigned_team_id: teamId, assigned_to: assignedTo }, id(20), trx, {}, { publishTicketCreated } as any);
      expect(rows.tickets.find(row => row.ticket_id === created.ticket_id)).toMatchObject({ assigned_to: assignedTo ?? lead, assigned_team_id: teamId });
      expect(rows.ticket_resources).toHaveLength(assignedTo ? 2 : 1);
      expect(publishTicketCreated).toHaveBeenCalledTimes(1);
    } finally { business.mockRestore(); billing.mockRestore(); }
  });

});
