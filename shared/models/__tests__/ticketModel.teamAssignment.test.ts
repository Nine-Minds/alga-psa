import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketModel } from '../ticketModel';
import { removeTeamFromTicketCore } from '../../services/tickets/teamAssignmentCore';
import { assertHumanWorkAssignee } from '../../lib/humanWork/assertHumanWorkAssignee';
import { assertActorMayAssign } from '../../lib/humanWork/seatAssigneeAudience';
import { recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { handCoManagedSeatTicketToClientIt, handCoManagedSeatTicketToMsp } from '../../../packages/co-managed/src/seatTicketHandoff';
import { endCoManagedSeatArrangement } from '../../../packages/co-managed/src/seatArrangementEnd';
import { releaseCoManagedSeatAllocation } from '@alga-psa/licensing';
import { releaseSeatTicketOnMove as releaseSeatTicketOnMoveCore, recordTicketAssigneeChange as recordTicketAssigneeChangeCore } from '../../../packages/db/src/lib/seatTicketWork';
import { announceCoManagedSeatHandoff } from '../../../packages/co-managed/src/seatNotifications';
import { dispatchTicketLifecycle } from '@alga-psa/tickets/lib/ticketLifecycleHooks';

vi.mock('@alga-psa/licensing', () => ({ lockCoManagedSponsorPool: vi.fn(), releaseCoManagedSeatAllocation: vi.fn(async () => ({ seats: 2 })) }));
vi.mock('@alga-psa/core/capability', () => ({ isCapabilityServed: async () => true }));
vi.mock('../../../packages/co-managed/src/seatNotifications', () => ({ announceCoManagedSeatHandoff: vi.fn() }));
vi.mock('@alga-psa/tickets/lib/ticketLifecycleHooks', () => ({ dispatchTicketLifecycle: vi.fn() }));
vi.mock('../../../packages/co-managed/src/seatArrangement', () => ({
  CoManagedSeatArrangementError: class extends Error {},
  readCoManagedSeatBoardScope: async () => ({}), coManagedSeatBoardAccess: () => 'create',
}));

vi.mock('@alga-psa/db', async () => ({
  ...await import('../../../packages/db/src/lib/seatTicketWork'),
  withTransaction: (db: any, work: any) => db.transaction(work),
  tenantDb: (conn: any) => ({ table: conn, tenantJoin: (query: any) => query }),
  recordTicketAssigneeChange: vi.fn(),
  recordSeatTicketCreated: vi.fn(),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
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

// Runs the real model/core and handoff with an in-memory immediate resource FK/check and rollback.
// PostgreSQL locking and constraint behavior remain integration coverage.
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
      forUpdate: () => builder,
      forShare: () => builder,
      orderBy: () => builder,
      whereNull: (key: string) => builder.where(key, null),
      whereNot(key: string, value: any) { selected = selected.filter(row => row[key] !== value); return builder; },
      first: async () => selected[0] ? { ...selected[0] } : undefined,
      select: async () => selected.map(row => ({ ...row })),
      insert(data: any) {
        const incoming = (Array.isArray(data) ? data : [data]).map(row => ({
          ...(table === 'co_managed_seat_ticket_handoffs' ? { occurred_at: new Date() } : {}), ...row,
        }));
        if (table === 'ticket_resources') {
          for (const resource of incoming) {
            if (resource.assigned_to === resource.additional_user_id || !rows.tickets.some(ticket =>
              ticket.ticket_id === resource.ticket_id && ticket.assigned_to === resource.assigned_to)) {
              throw new Error('ticket_resources assignment constraint violation');
            }
          }
        }
        (rows[table] ??= []).push(...incoming);
        return Object.assign(Promise.resolve(), { returning: async () => incoming.map(row => ({ ...row })) });
      },
      del: () => builder.delete(),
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
        return { then: (resolve: any) => Promise.resolve(selected.length).then(resolve), returning: async () => selected.map(row => ({ ...row })) };
      },
    };
    return builder;
  };
  trx.raw = () => 1;
  trx.fn = { now: () => new Date() };
  trx.transaction = async (work: any) => {
    const before = structuredClone(rows);
    try { return await work(trx); } catch (error) {
      for (const key of Object.keys(rows)) delete rows[key];
      Object.assign(rows, before);
      throw error;
    }
  };
  return { trx, rows, writes };
}

beforeEach(() => {
  vi.mocked(recordTicketAssigneeChange).mockReset();
  vi.clearAllMocks();
  vi.mocked(releaseSeatTicketOnMove).mockImplementation(async () => ({ assigneeCleared: false }));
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
  it.each([lead, explicit])('preserves support roles through principal restoration from %s and team removal', async previousPrincipal => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId, assigned_to: previousPrincipal }, id(20), trx);
    rows.ticket_resources.find(row => row.additional_user_id === member).role = 'support';
    rows.ticket_resources.push({ ticket_id: ticketId, assigned_to: previousPrincipal, additional_user_id: id(40), role: 'support' });
    const publishTicketUpdated = vi.fn(async () => {
      expect(rows.ticket_resources).toHaveLength(2);
      expect(rows.ticket_resources).toEqual(expect.arrayContaining([member, id(40)].map(additional_user_id =>
        expect.objectContaining({ additional_user_id, assigned_to: lead, role: 'support' }))));
    });
    await trx.transaction((conn: any) => TicketModel.updateTicket(ticketId, { assigned_to: null }, id(20), conn, {}, { publishTicketUpdated } as any));
    expect(publishTicketUpdated).toHaveBeenCalledTimes(1);
    await removeTeamFromTicketCore(trx, id(20), null, ticketId, { mode: 'remove_all' });
    expect(rows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: null });
    expect(rows.ticket_resources).toHaveLength(2);
    expect(rows.ticket_resources.every(row => row.role === 'support' && row.assigned_to === lead)).toBe(true);
  });

  it('prunes stranded seat support after restoring a principal during a placement change', async () => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    rows.ticket_resources[0].role = 'support';
    rows.ticket_resources.push({ ticket_id: ticketId, assigned_to: lead, additional_user_id: id(40), role: 'support' });
    rows.co_managed_seat_assignments = [{ user_id: id(40), arrangement_id: id(80), state: 'active' }];
    vi.mocked(releaseSeatTicketOnMove).mockImplementation(releaseSeatTicketOnMoveCore);
    await TicketModel.updateTicket(ticketId, { assigned_to: null, client_id: id(81) }, id(20), trx);
    expect(rows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: teamId });
    expect(rows.ticket_resources).toEqual([expect.objectContaining({ additional_user_id: member, assigned_to: lead, role: 'support' })]);
    expect(releaseSeatTicketOnMove).toHaveBeenCalledTimes(2); // Initial team setup and the placement patch.
  });

  it('rolls back detached support resources when restoring a leadless team is refused', async () => {
    const { trx, rows } = fixture();
    await TicketModel.updateTicket(ticketId, { assigned_team_id: teamId }, id(20), trx);
    rows.ticket_resources[0].role = 'support';
    rows.ticket_resources.push({ ticket_id: ticketId, assigned_to: lead, additional_user_id: id(40), role: 'support' });
    rows.teams[0].manager_id = null;
    const before = structuredClone(rows);
    const publishTicketUpdated = vi.fn();
    await expect(trx.transaction((conn: any) => TicketModel.updateTicket(ticketId, { assigned_to: null }, id(20), conn, {}, { publishTicketUpdated } as any)))
      .rejects.toMatchObject({ kind: 'team_lead_missing' });
    expect(rows).toEqual(before);
    expect(publishTicketUpdated).not.toHaveBeenCalled();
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

describe('team creation followed by co-managed seat handoff', () => {
  async function createTeamTicket(assignedTo?: string) {
    const { trx, rows } = fixture();
    const business = vi.spyOn(TicketModel, 'validateBusinessRules').mockResolvedValue({ valid: true });
    const billing = vi.spyOn(TicketModel, 'resolveTicketBillingProfileId').mockResolvedValue(null);
    try {
      const created = await TicketModel.createTicket({ title: 'Team handoff', client_id: id(11), board_id: id(12),
        status_id: id(13), priority_id: id(14), assigned_team_id: teamId, assigned_to: assignedTo }, id(20), trx, {}, { publishTicketCreated: vi.fn() } as any);
      rows.users = [lead, member, explicit].map(user_id => ({ user_id, user_type: 'internal', is_inactive: false }));
      rows.co_managed_seat_arrangements = [{ arrangement_id: id(30), client_id: id(11), state: 'active', handoff_defaults: {} }];
      rows.co_managed_seat_assignments = [member, explicit].map(user_id => ({ user_id, arrangement_id: id(30), state: 'active' }));
      rows.co_managed_seat_ticket_work = [];
      rows.co_managed_seat_ticket_handoffs = [];
      rows.ticket_resources.push({ tenant: id(20), ticket_id: created.ticket_id, assigned_to: assignedTo ?? lead, additional_user_id: id(40), role: 'support' });
      vi.mocked(recordTicketAssigneeChange).mockClear();
      const request = { sponsorTenant: id(20), ticketId: created.ticket_id, actorUserId: lead,
        operationId: id(31), expectedRevision: 0, note: 'Client IT takes over' };
      return { trx, rows, request };
    } finally { business.mockRestore(); billing.mockRestore(); }
  }

  it.each([explicit, member])('re-keys created team resources to technician %s, with one receipt/notification on replay', async technicianUserId => {
    const { trx, rows, request } = await createTeamTicket();
    expect(rows.ticket_resources).toEqual([
      expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'team_member' }),
      expect.objectContaining({ assigned_to: lead, additional_user_id: id(40), role: 'support' }),
    ]);
    const input = { ...request, technicianUserId };
    const receipt = await handCoManagedSeatTicketToClientIt(trx, input);
    expect(receipt).toMatchObject({ assignedTo: technicianUserId, revision: 1 });
    expect(rows.ticket_resources).toEqual([
      ...(technicianUserId === member ? [] : [expect.objectContaining({ assigned_to: technicianUserId, additional_user_id: member, role: 'team_member' })]),
      expect.objectContaining({ assigned_to: technicianUserId, additional_user_id: id(40), role: 'support' }),
    ]);
    expect(await handCoManagedSeatTicketToClientIt(trx, input)).toEqual(receipt);
    expect(rows.co_managed_seat_ticket_handoffs).toHaveLength(1);
    expect(announceCoManagedSeatHandoff).toHaveBeenCalledTimes(1);
    expect(dispatchTicketLifecycle).toHaveBeenCalledTimes(1);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled(); // Handoff advances the revision itself.
  });

  it.each([null, lead, explicit])('retains the team principal with MSP default %s and resource-bearing tickets', async defaultAssignee => {
    const { trx, rows, request } = await createTeamTicket();
    await handCoManagedSeatTicketToClientIt(trx, { ...request, technicianUserId: explicit });
    rows.ticket_resources.find(row => row.additional_user_id === member).role = 'support';
    rows.co_managed_seat_arrangements[0].handoff_defaults = defaultAssignee ? { assigned_to: defaultAssignee } : {};
    vi.mocked(recordTicketAssigneeChange).mockImplementationOnce(recordTicketAssigneeChangeCore);
    const receipt = await handCoManagedSeatTicketToMsp(trx, {
      ...request, actorUserId: explicit, operationId: id(32), expectedRevision: 1,
    });
    expect(receipt).toMatchObject({ assignedTo: lead, revision: 2 });
    expect(rows.co_managed_seat_ticket_work[0]).toMatchObject({ responsibility: 'msp', revision: 2 });
    expect(rows.tickets.find(row => row.ticket_id === request.ticketId)).toMatchObject({ assigned_to: lead, assigned_team_id: teamId });
    expect(rows.ticket_resources).toEqual([
      expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'support' }),
      expect.objectContaining({ assigned_to: lead, additional_user_id: id(40), role: 'support' }),
    ]);
  });

  it('keeps teamless hand-back without a valid MSP default unassigned', async () => {
    const { trx, rows, request } = await createTeamTicket();
    await handCoManagedSeatTicketToClientIt(trx, { ...request, technicianUserId: explicit });
    rows.tickets.find(row => row.ticket_id === request.ticketId).assigned_team_id = null;
    const receipt = await handCoManagedSeatTicketToMsp(trx, { ...request, actorUserId: explicit, operationId: id(32), expectedRevision: 1 });
    expect(receipt).toMatchObject({ assignedTo: null, revision: 2 });
    expect(rows.ticket_resources).toEqual([]);
  });

  it.each(['leadless', 'seat lead', 'guard refusal'])('rolls back an invalid team fallback on hand-back: %s', async reason => {
    const { trx, rows, request } = await createTeamTicket();
    await handCoManagedSeatTicketToClientIt(trx, { ...request, technicianUserId: explicit });
    if (reason === 'leadless') rows.teams[0].manager_id = null;
    if (reason === 'seat lead') rows.teams[0].manager_id = member;
    if (reason === 'guard refusal') vi.mocked(assertHumanWorkAssignee).mockRejectedValueOnce(new Error('Seat out of scope'));
    const before = structuredClone(rows);
    vi.mocked(announceCoManagedSeatHandoff).mockClear();
    await expect(handCoManagedSeatTicketToMsp(trx, { ...request, actorUserId: explicit, operationId: id(32), expectedRevision: 1 }))
      .rejects.toThrow(reason === 'leadless' ? 'Team lead not found' : reason === 'seat lead' ? 'technician' : 'Seat out of scope');
    expect(rows).toEqual(before);
    expect(announceCoManagedSeatHandoff).not.toHaveBeenCalled();
  });

  it.each([true, false])('ends an arrangement with an MSP-held resource-bearing ticket (team %s)', async hasTeam => {
    const { trx, rows, request } = await createTeamTicket(explicit);
    if (!hasTeam) rows.tickets.find(row => row.ticket_id === request.ticketId).assigned_team_id = null;
    vi.mocked(recordTicketAssigneeChange).mockImplementationOnce(recordTicketAssigneeChangeCore);
    const result = await endCoManagedSeatArrangement(trx, { sponsorTenant: request.sponsorTenant, arrangementId: id(30), actorUserId: lead });
    expect(result).toMatchObject({ ended: true, releasedSeats: 2, ticketsReturned: 1, deactivatedTechnicians: 2 });
    expect(rows.tickets.find(row => row.ticket_id === request.ticketId)).toMatchObject({ assigned_to: hasTeam ? lead : null, assigned_team_id: hasTeam ? teamId : null });
    expect(rows.ticket_resources).toEqual(hasTeam ? [
      expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'team_member' }),
      expect.objectContaining({ assigned_to: lead, additional_user_id: id(40), role: 'support' }),
    ] : []);
    expect(rows.co_managed_seat_ticket_handoffs).toEqual([]);
    expect(rows.co_managed_seat_ticket_work[0]).toMatchObject({ responsibility: 'msp', revision: 1 });
    expect(releaseCoManagedSeatAllocation).toHaveBeenCalledTimes(1);
  });

  it('rolls back arrangement termination before releasing seats when a retained team has no lead', async () => {
    const { trx, rows, request } = await createTeamTicket();
    await TicketModel.updateTicket(request.ticketId, { assigned_to: explicit }, request.sponsorTenant, trx);
    rows.teams[0].manager_id = null;
    const before = structuredClone(rows);
    await expect(endCoManagedSeatArrangement(trx, { sponsorTenant: request.sponsorTenant, arrangementId: id(30), actorUserId: lead }))
      .rejects.toMatchObject({ kind: 'team_lead_missing' });
    expect(rows).toEqual(before);
    expect(releaseCoManagedSeatAllocation).not.toHaveBeenCalled();
  });

  it.each(['board', 'client'])('restores the team principal after a %s-only move releases a technician', async placement => {
    const { trx, rows, request } = await createTeamTicket();
    // Only the explicit principal is a seat technician; the team's members are MSP staff.
    rows.co_managed_seat_assignments = rows.co_managed_seat_assignments.filter(row => row.user_id === explicit);
    await TicketModel.updateTicket(request.ticketId, { assigned_to: explicit }, request.sponsorTenant, trx);
    vi.mocked(releaseSeatTicketOnMove).mockImplementation(releaseSeatTicketOnMoveCore);
    const publishTicketUpdated = vi.fn();
    const validateStatus = vi.spyOn(TicketModel, 'validateStatusBelongsToBoard').mockResolvedValue({ valid: true });
    try {
      const patch = placement === 'board' ? { board_id: id(50), status_id: id(51) } : { client_id: id(50) };
      await trx.transaction((conn: any) => TicketModel.updateTicket(request.ticketId, patch, request.sponsorTenant, conn, {}, { publishTicketUpdated } as any));
      expect(rows.tickets.find(row => row.ticket_id === request.ticketId)).toMatchObject({ assigned_to: lead, assigned_team_id: teamId });
      expect(rows.ticket_resources).toEqual([expect.objectContaining({ additional_user_id: member, assigned_to: lead, role: 'team_member' })]);
      expect(publishTicketUpdated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ changes: expect.objectContaining({ assigned_to: { old: explicit, new: lead } }) }));
    } finally { validateStatus.mockRestore(); }
  });
  it('rolls back resources, principal and receipt if the transactional lifecycle hook fails', async () => {
    const { trx, rows, request } = await createTeamTicket();
    const before = structuredClone(rows);
    vi.mocked(dispatchTicketLifecycle).mockRejectedValueOnce(new Error('Lifecycle refused'));
    await expect(handCoManagedSeatTicketToClientIt(trx, { ...request, technicianUserId: explicit })).rejects.toThrow('Lifecycle refused');
    expect(rows).toEqual(before);
    expect(announceCoManagedSeatHandoff).not.toHaveBeenCalled();
  });
});
