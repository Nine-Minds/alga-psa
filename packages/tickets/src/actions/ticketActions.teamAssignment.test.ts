import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';

// Exercise the real actions, model, assignment core and removal core. Persistence
// and unrelated effects are doubled; the database suite covers FK/rollback behavior.
const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  committedRows: {} as Record<string, any[]>,
  beforeCommitRows: {} as Record<string, any[]>,
  assignmentReads: [] as Array<{ ticket: any; resources: any[] }>,
  failCommit: false,
  writes: [] as string[],
  events: [] as any[],
  eventsBeforeCommit: [] as any[],
  locale: 'en',
  lockedTicketReads: [] as string[],
  deniedPermission: '',
}));
const associateImages = vi.hoisted(() => vi.fn(async (..._args: any[]) => undefined));
vi.mock('@alga-psa/shared/lib/taskDescriptionUploadSession', () => ({ associateCreatedTicketDescriptionImages: associateImages }));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenant = id(1), ticketId = id(2), teamId = id(3), lead = id(4), member = id(5), otherMember = id(6);
const actor = id(7), explicit = id(8), master = id(9), board = id(10), status = id(11), priority = id(12), client = id(13);
const nonmember = id(14);
const localesRoot = path.resolve(__dirname, '../../../../server/public/locales');
const locales = readdirSync(localesRoot).filter(locale =>
  readdirSync(path.join(localesRoot, locale)).includes('features'));
const ticketMessages = (locale: string) => JSON.parse(readFileSync(path.join(localesRoot, locale, 'features/tickets.json'), 'utf8'));

function trx(table: string): any {
  const source = state.rows[table] ??= [];
  let selected = source;
  let locked = false;
  const query: any = {
    where(criteria: any, value?: any) {
      const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
      selected = selected.filter(row => entries.every(([key, val]) => row[String(key).split('.').pop()!] === val));
      return query;
    },
    andWhere: (key: string, value: any) => query.where(key, value),
    whereIn(key: string, values: any[]) { selected = selected.filter(row => values.includes(row[key])); return query; },
    select: () => query,
    forUpdate: () => { locked = true; return query; },
    forShare: () => query,
    whereNot(key: string, value: any) { selected = selected.filter(row => row[key] !== value); return query; },
    del: () => query.delete(),
    first: async () => {
      if (table === 'tickets' && locked && selected[0]) state.lockedTicketReads.push(selected[0].ticket_id);
      return selected[0] && { ...selected[0] };
    },
    pluck: async (key: string) => selected.map(row => row[key]),
    insert(data: any) {
      state.writes.push(table);
      selected = (Array.isArray(data) ? data : [data]).map(row => ({ ...row }));
      source.push(...selected);
      return query;
    },
    update(data: any) {
      state.writes.push(table);
      selected.forEach(row => Object.assign(row, data));
      return query;
    },
    delete() {
      state.writes.push(table);
      state.rows[table] = source.filter(row => !selected.includes(row));
      return query;
    },
    returning: async () => selected.map(row => ({ ...row })),
    then: (resolve: any, reject: any) => Promise.resolve(selected.map(row => ({ ...row }))).then(resolve, reject),
  };
  return query;
}
trx.fn = { now: () => new Date() };
trx.raw = vi.fn(() => null);

vi.mock('@alga-psa/db', async () => {
  const { registerAfterCommit, flushAfterCommitHooks, settleSavepointHooks } = await import('../../../db/src/lib/afterCommit');
  return {
    tenantDb: (conn: any) => ({ table: conn, tenantJoin: (query: any) => query }),
    createTenantKnex: async () => ({ knex: trx }),
    withTransaction: async (_db: unknown, callback: (conn: any) => Promise<unknown>) => {
      const before = structuredClone(state.rows);
      state.committedRows = structuredClone(before);
      try {
        const result = await callback(trx);
        state.eventsBeforeCommit = [...state.events];
        state.beforeCommitRows = structuredClone(state.rows);
        if (state.failCommit) throw new Error('Commit failed');
        state.committedRows = structuredClone(state.rows);
        await flushAfterCommitHooks(trx);
        return result;
      } catch (error) {
        state.rows = before;
        settleSavepointHooks(trx);
        throw error;
      }
    },
    registerAfterCommit,
    recordTicketAssigneeChange: vi.fn(), recordSeatTicketCreated: vi.fn(),
    releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
  };
});
vi.mock('@alga-psa/core/capability', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/core/capability')>(),
  isCapabilityServed: async () => true,
}));
vi.mock('../../../db/src/lib/tenantDb', () => ({ tenantDb: (conn: any) => ({ table: conn }) }));
vi.mock('@alga-psa/auth', async () => {
  const { localizeActionError } = await import('../../../auth/src/lib/localizeActionError');
  return {
    withAuth: (fn: any) => async (...args: any[]) => localizeActionError(await fn({ user_id: actor, user_type: 'internal' }, { tenant }, ...args)),
    withOptionalAuth: (fn: any) => fn, localizeActionError,
  };
});
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const i18n = createInstance();
    await i18n.init({ lng: state.locale, fallbackLng: false, resources: {
      [state.locale]: { 'features/tickets': ticketMessages(state.locale) },
    } });
    return { t: i18n.getFixedT(state.locale, namespace) };
  },
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async (_user: unknown, resource: string, action: string) => `${resource}:${action}` !== state.deniedPermission }));
vi.mock('../lib/ticketCreateAuthorization', () => ({ assertTicketCreateAllowed: vi.fn() }));
// The destination gate has its own suites; this fake database cannot answer its scope queries.
vi.mock('../lib/ticketRecordAuthorization', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/ticketRecordAuthorization')>(),
  authorizeTicketRecordAccess: vi.fn(),
  assertTicketDestinationAllowed: async () => ({}),
}));
vi.mock('../lib/ticketFieldReferences', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/ticketFieldReferences')>(),
  findPriorityBoardTypeProblem: async () => null, findTicketUpdatePriorityBoardTypeProblem: async () => null,
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));
vi.mock('@alga-psa/shared/services/numberingService', () => ({ SharedNumberingService: { getNextNumber: async () => 'T-1' } }));
vi.mock('@alga-psa/shared/lib/tickets/boardDefaultWatchers', () => ({ applyBoardDefaultWatchers: async (_trx: unknown, _tenant: string, _board: string, attributes: unknown) => attributes }));
vi.mock('@alga-psa/shared/lib/ticketChecklists', () => ({ applyMatchingChecklistTemplates: vi.fn() }));
vi.mock('@alga-psa/shared/lib/ticketRequesterDisplay', () => ({
  loadTicketRequesterIdentity: async () => ({}), resolveTicketRequesterLabel: () => undefined,
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>(), writeTicketActivity: vi.fn(),
}));
vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/tickets/ticketLifecycleEvents')>(),
  captureTicketTransitionSnapshot: async () => ({}), publishTicketTransitionsAfterCommit: vi.fn(),
}));
vi.mock('@alga-psa/shared/inboundWebhooks/externalEntityMappings', () => ({
  lookupAlgaEntityByExternalId: async () => ({ algaEntityId: ticketId }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: async (event: any) => {
    state.events.push(event);
    if (event.eventType === 'TICKET_ASSIGNED') {
      // Model an immediate consumer querying through a separate connection.
      state.assignmentReads.push(structuredClone({
        ticket: state.committedRows.tickets?.find(row => row.ticket_id === event.payload.ticketId),
        resources: state.committedRows.ticket_resources?.filter(row => row.ticket_id === event.payload.ticketId) ?? [],
      }));
    }
  },
  publishEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { addTicket, updateTicket } from './ticketActions';
import { ticketInboundActions } from './inboundActions';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { removeTeamFromTicketCore } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { releaseSeatTicketOnMove as releaseSeatTicketOnMoveCore } from '../../../db/src/lib/seatTicketWork';
import { recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { publishTicketTransitionsAfterCommit } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { assertTicketCreateAllowed } from '../lib/ticketCreateAuthorization';

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(releaseSeatTicketOnMove).mockImplementation(async () => ({ assigneeCleared: false }));
  state.events = []; state.eventsBeforeCommit = []; state.writes = [];
  state.committedRows = {}; state.beforeCommitRows = {}; state.assignmentReads = []; state.failCommit = false;
  state.locale = 'en';
  state.lockedTicketReads = [];
  state.deniedPermission = '';
  state.rows = {
    tickets: [{ ticket_id: ticketId, tenant, title: 'Before', assigned_to: null, assigned_team_id: null,
      master_ticket_id: master, board_id: board, status_id: status, client_id: client, priority_id: priority }],
    teams: [{ team_id: teamId, manager_id: lead }],
    team_members: [lead, member, otherMember].map(user_id => ({ team_id: teamId, user_id, is_inactive: false })),
    ticket_resources: [], ticket_bundle_settings: [{ master_ticket_id: master, mode: 'sync_updates' }],
    statuses: [{ status_id: status, is_closed: false }],
  };
  vi.spyOn(TicketModel, 'validateBusinessRules').mockResolvedValue({ valid: true });
  vi.spyOn(TicketModel, 'resolveTicketBillingProfileId').mockResolvedValue(null);
});

async function update(surface: string, patch: Record<string, any> = { assigned_team_id: teamId, title: 'Changed' }) {
  if (surface === 'ordinary') return updateTicket(ticketId, patch);
  return ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!.handle({
    tenant, webhookSlug: 'team-lock', deliveryId: id(20), headers: {}, rawBody: {}, idempotencyKey: null,
  }, { external_id: 'external', ...patch } as any);
}

describe('ordinary team assignment with real close rules', () => {
  const closedStatus = id(90);
  beforeEach(() => {
    state.rows.tickets[0].master_ticket_id = null;
    state.rows.statuses.push({ status_id: closedStatus, board_id: board, status_type: 'ticket', is_closed: true });
    state.rows.board_close_rules = [{ board_id: board, is_enabled: true, required_fields: ['assigned_to'] }];
  });

  it.each(['omitted', 'null', 'explicit', 'existing'])('closes with the resolved principal (%s)', async assignment => {
    if (assignment === 'existing') state.rows.tickets[0].assigned_to = explicit;
    const expectedPrincipal = ['explicit', 'existing'].includes(assignment) ? explicit : lead;
    expect(await update('ordinary', {
      status_id: closedStatus,
      assigned_team_id: teamId,
      ...(assignment === 'null' ? { assigned_to: null } : {}),
      ...(assignment === 'explicit' ? { assigned_to: explicit } : {}),
    })).toBe('success');
    expect(state.rows.tickets[0]).toMatchObject({
      status_id: closedStatus, is_closed: true, assigned_to: expectedPrincipal, assigned_team_id: teamId,
    });
    expect(state.rows.ticket_resources.map(row => row.additional_user_id).sort()).toEqual(
      (expectedPrincipal === lead ? [member, otherMember] : [lead, member, otherMember]).sort(),
    );
    expect(state.rows.ticket_resources.every(row => row.assigned_to === expectedPrincipal && row.role === 'team_member')).toBe(true);
    expect(state.events.filter(event => event.eventType === 'TICKET_CLOSED')).toHaveLength(1);
  });

  it('rolls back the resolved team and resources when another close rule fails', async () => {
    state.rows.board_close_rules[0].required_fields.push('category_id');
    const before = structuredClone(state.rows.tickets);
    expect(await update('ordinary', { status_id: closedStatus, assigned_team_id: teamId, assigned_to: null }))
      .toMatchObject({ actionError: 'Ticket cannot be closed: Required fields are missing: Category' });
    expect(state.writes).toContain('ticket_resources');
    expect(state.rows.tickets).toEqual(before);
    expect(state.rows.ticket_resources).toEqual([]);
    expect(state.events).toEqual([]);
    expect(publishTicketTransitionsAfterCommit).not.toHaveBeenCalled();
  });

  it('refuses closing when the same write drops the principal and team', async () => {
    await update('ordinary', { assigned_team_id: teamId });
    const before = structuredClone(state.rows.tickets);
    const resourcesBefore = structuredClone(state.rows.ticket_resources);
    state.events = [];
    vi.mocked(publishTicketTransitionsAfterCommit).mockClear();
    expect(await update('ordinary', { status_id: closedStatus, assigned_to: null }))
      .toMatchObject({ actionError: 'Ticket cannot be closed: Required fields are missing: Assignee' });
    expect(state.rows.tickets).toEqual(before);
    expect(state.rows.ticket_resources).toEqual(resourcesBefore);
    expect(state.events).toEqual([]);
    expect(publishTicketTransitionsAfterCommit).not.toHaveBeenCalled();
  });
});

describe('default drawer close status-event suppression', () => {
  it.each([
    { suppressContactNotifications: false, suppressInternalNotifications: false },
    { suppressContactNotifications: true, suppressInternalNotifications: false },
    { suppressContactNotifications: true, suppressInternalNotifications: true },
  ])('publishes the selected suppression on both close events: %j', async suppression => {
    const lifecycle = await vi.importActual<typeof import('@alga-psa/shared/lib/tickets/ticketLifecycleEvents')>(
      '@alga-psa/shared/lib/tickets/ticketLifecycleEvents',
    );
    vi.mocked(publishTicketTransitionsAfterCommit).mockImplementationOnce(lifecycle.publishTicketTransitionsAfterCommit);
    const closedStatus = id(90);
    state.rows.tickets[0].master_ticket_id = null;
    state.rows.statuses.push({ status_id: closedStatus, board_id: board, status_type: 'ticket', is_closed: true });

    // TicketDetails without onBatchTicketUpdate uses this writer for a suppressed close.
    expect(await updateTicket(ticketId, { status_id: closedStatus }, suppression)).toBe('success');
    expect(state.rows.tickets[0]).toMatchObject({ status_id: closedStatus, is_closed: true });
    const statusEvents = state.events.filter(event => event.eventType === 'TICKET_STATUS_CHANGED');
    expect(statusEvents).toHaveLength(1);
    expect(statusEvents[0].payload).toMatchObject({
      ticketId, previousStatusId: status, newStatusId: closedStatus, ...suppression,
    });
    expect(state.eventsBeforeCommit.some(event => event.eventType === 'TICKET_STATUS_CHANGED')).toBe(false);
    const closeEvents = state.events.filter(event => event.eventType === 'TICKET_CLOSED');
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0].payload).toMatchObject({ ticketId, ...suppression });
  });
});

describe.each(['ordinary', 'inbound'])('%s team updates through the core', surface => {
  it('locks the ticket snapshot before clearing its principal and team', async () => {
    state.rows.ticket_bundle_settings = [];
    Object.assign(state.rows.tickets[0], { assigned_to: lead, assigned_team_id: teamId });
    await update(surface, { assigned_to: null });
    expect(state.lockedTicketReads[0]).toBe(ticketId);
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null });
    expect(state.rows.ticket_resources).toEqual([]);
  });

  it.each([false, true])('clears principal and resources unless a team is supplied (%s)', async explicitTeam => {
    state.rows.tickets[0].master_ticket_id = null;
    await update(surface, { assigned_team_id: teamId, assigned_to: explicit });
    state.rows.ticket_resources.find(row => row.additional_user_id === member).role = 'support';
    state.events = [];
    vi.mocked(publishTicketTransitionsAfterCommit).mockClear();
    const result = await update(surface, { assigned_to: null, ...(explicitTeam ? { assigned_team_id: teamId } : {}) });
    expect(surface === 'ordinary' ? result === 'success' : (result as any).success).toBe(true);
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: explicitTeam ? lead : null, assigned_team_id: explicitTeam ? teamId : null });
    if (explicitTeam) expect(state.rows.ticket_resources.every(row => row.assigned_to === lead)).toBe(true);
    else expect(state.rows.ticket_resources).toEqual([]);
    if (surface === 'ordinary') expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(explicitTeam ? 1 : 0);
    else expect(publishTicketTransitionsAfterCommit).toHaveBeenCalledTimes(1);
    if (surface === 'ordinary' && !explicitTeam) expect(state.events.find(event => event.eventType === 'TICKET_UPDATED')?.payload.changes)
      .toMatchObject({ assigned_to: { old: explicit, new: null }, assigned_team_id: { old: teamId, new: null } });
  });

  it('keeps the team and support role on a person-only reassignment', async () => {
    state.rows.tickets[0].master_ticket_id = null;
    await update(surface, { assigned_team_id: teamId });
    state.rows.ticket_resources.find(row => row.additional_user_id === member).role = 'support';
    await update(surface, { assigned_to: explicit });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: explicit, assigned_team_id: teamId });
    expect(state.rows.ticket_resources.find(row => row.additional_user_id === member)).toMatchObject({ assigned_to: explicit, role: 'support' });
  });

  it('leaves an unrelated legacy team-only row untouched', async () => {
    Object.assign(state.rows.tickets[0], { master_ticket_id: null, assigned_team_id: teamId, assigned_to: null });
    await update(surface, { title: 'Renamed' });
    expect(state.rows.tickets[0]).toMatchObject({ title: 'Renamed', assigned_to: null, assigned_team_id: teamId });
  });

  it('drops the team on a client-only move that releases a technician', async () => {
    Object.assign(state.rows.tickets[0], { master_ticket_id: null, assigned_team_id: teamId, assigned_to: explicit });
    state.rows.ticket_resources = [{ tenant, ticket_id: ticketId, assigned_to: explicit, additional_user_id: member, role: 'team_member' }];
    state.rows.co_managed_seat_assignments = [{ user_id: explicit, arrangement_id: id(80), state: 'active' }];
    vi.mocked(releaseSeatTicketOnMove).mockImplementation(releaseSeatTicketOnMoveCore);
    await update(surface, { client_id: id(81) });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null, updated_by: surface === 'ordinary' ? actor : null });
    expect(state.rows.ticket_resources).toEqual([]);
    if (surface === 'ordinary') expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(0);
    else expect(publishTicketTransitionsAfterCommit).toHaveBeenCalledTimes(1);
  });

  it('refuses implicit assignment on a sync_updates child before writing or publishing', async () => {
    const message = 'This ticket is bundled; workflow fields are locked (assigned_to). Update the master ticket instead.';
    if (surface === 'inbound') {
      // The webhook runner handles non-team errors from actions after rollback.
      await expect(update(surface)).rejects.toThrow(message);
    } else {
      expect(await update(surface)).toMatchObject({ actionError: message });
    }
    expect(state.rows.tickets[0]).toMatchObject({ title: 'Before', assigned_to: null, assigned_team_id: null });
    expect(state.rows.ticket_resources).toEqual([]);
    expect(state.writes).toEqual([]);
    expect(state.events).toEqual([]);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
    expect(publishTicketTransitionsAfterCommit).not.toHaveBeenCalled();
  });

  it.each(['link_only', null, undefined])('allows implicit assignment on an unlocked child (mode %s)', async mode => {
    state.rows.ticket_bundle_settings = mode === undefined ? [] : [{ master_ticket_id: master, mode }];
    const result = await update(surface);
    expect(surface === 'ordinary' ? result === 'success' : (result as any).success).toBe(true);
    expect(state.rows.tickets[0]).toMatchObject({ title: 'Changed', assigned_to: lead, assigned_team_id: teamId });
    expect(state.rows.ticket_resources).toEqual([member, otherMember].map(additional_user_id => expect.objectContaining({
      additional_user_id, assigned_to: lead, role: 'team_member',
    })));
    expect(recordTicketAssigneeChange).toHaveBeenCalledTimes(1);
  });

  it('allows a team change without changing the locked existing principal', async () => {
    state.rows.tickets[0].assigned_to = explicit;
    await update(surface);
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: explicit, assigned_team_id: teamId });
    expect(state.rows.ticket_resources).toHaveLength(3);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  });
});

describe('ordinary assignment publication after commit', () => {
  it.each([
    { previous: null, supplied: undefined, principal: lead },
    { previous: explicit, supplied: undefined, principal: explicit },
    { previous: nonmember, supplied: explicit, principal: explicit },
  ])('immediate consumers see final routing and resources ($previous -> $principal)', async ({ previous, supplied, principal }) => {
    Object.assign(state.rows.tickets[0], { master_ticket_id: null, assigned_to: previous });
    expect(await update('ordinary', {
      assigned_team_id: teamId,
      ...(supplied ? { assigned_to: supplied } : {}),
    })).toBe('success');

    expect(state.eventsBeforeCommit).toEqual([]);
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({
        ticketId, userId: principal, assignedByUserId: actor, assignedTeamId: teamId,
        newAssigneeId: principal,
        changes: previous === principal ? {} : { assigned_to: { old: previous, new: principal } },
      }) }),
    ]);
    expect(state.assignmentReads).toEqual([{
      ticket: expect.objectContaining({ assigned_to: principal, assigned_team_id: teamId }),
      resources: [lead, member, otherMember].filter(userId => userId !== principal).map(additional_user_id =>
        expect.objectContaining({ additional_user_id, assigned_to: principal, role: 'team_member' })),
    }]);
  });

  it('publishes nothing when commit fails after resolving the team and queuing its event', async () => {
    state.rows.tickets[0].master_ticket_id = null;
    const before = structuredClone(state.rows);
    state.failCommit = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(update('ordinary')).rejects.toThrow('Commit failed');
    expect(state.beforeCommitRows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: teamId });
    expect(state.beforeCommitRows.ticket_resources).toHaveLength(2);
    expect(state.rows).toEqual(before);
    expect(state.committedRows).toEqual(before);
    expect(state.events).toEqual([]);
    expect(state.assignmentReads).toEqual([]);

    // A later successful transaction must not flush the rolled-back event.
    state.failCommit = false;
    expect(await update('ordinary')).toBe('success');
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);
    expect(state.assignmentReads).toHaveLength(1);
  });
});

describe('implicit bundle assignment refusal localization', () => {
  it.each(locales)('returns the %s catalog message through the action localization boundary', async locale => {
    state.locale = locale;
    const expected = ticketMessages(locale).errors.action.bundledAssignmentLocked;
    expect(expected).toBeTruthy();
    if (locale !== 'en') expect(expected).not.toBe(ticketMessages('en').errors.action.bundledAssignmentLocked);
    expect(await update('ordinary')).toEqual({
      messageKey: 'features/tickets:errors.action.bundledAssignmentLocked',
      actionError: expected,
    });
    expect(state.writes).toEqual([]);
    expect(state.events).toEqual([]);
  });
});

describe('Quick Add inherited description images', () => {
  it.each([false, true])('associates inherited blocks inside ticket creation (denied=%s)', async denied => {
    state.deniedPermission = 'ticket:update';
    const description = JSON.stringify([
      { type: 'paragraph', content: [{ type: 'text', text: 'Before', styles: {} }] },
      { type: 'image', props: { url: `/api/documents/view/${id(70)}` } },
      { type: 'paragraph', content: [{ type: 'text', text: 'After', styles: {} }] },
    ]);
    const before = structuredClone(state.rows.tickets);
    associateImages.mockImplementationOnce(async (conn, passedTenant, user, createdId, content) => {
      expect(conn).toBe(trx);
      expect(passedTenant).toBe(tenant);
      expect(user.user_id).toBe(actor);
      expect(content).toBe(description);
      const created = state.rows.tickets.find(row => row.ticket_id === createdId);
      expect(JSON.parse(created.attributes).description).toBe(description);
      expect(state.committedRows.tickets).toEqual(before);
      expect(assertTicketCreateAllowed).toHaveBeenCalledWith(trx, tenant, expect.objectContaining({ user_id: actor }), expect.objectContaining({ client_id: client, board_id: board }));
      if (denied) throw new Error('Permission denied: Cannot share description images');
    });
    const form = new FormData();
    for (const [key, value] of Object.entries({ title: 'Inherited screenshot', description,
      client_id: client, board_id: board, status_id: status, priority_id: priority })) form.set(key, value);
    const created: any = await addTicket(form);
    if (denied) {
      expect(created.messageKey).toBe('projects:errors.permissions.descriptionImages');
      expect(state.rows.tickets).toEqual(before);
      expect(state.events).toEqual([]);
    } else {
      expect(created.ticket_id).toBeTruthy();
      expect(state.committedRows.tickets).toHaveLength(before.length + 1);
    }
  });

  it.each(['rbac', 'record'])('requires ticket creation authorization before sharing images (%s)', async denial => {
    if (denial === 'rbac') state.deniedPermission = 'ticket:create';
    else vi.mocked(assertTicketCreateAllowed).mockRejectedValueOnce(new Error('Permission denied: Cannot create ticket'));
    const form = new FormData();
    for (const [key, value] of Object.entries({ title: 'Inherited screenshot',
      description: JSON.stringify([{ type: 'image', props: { url: `/api/documents/view/${id(70)}` } }]),
      client_id: client, board_id: board, status_id: status, priority_id: priority })) form.set(key, value);
    const before = structuredClone(state.rows.tickets);
    const result: any = await addTicket(form);
    expect(result.ticket_id).toBeUndefined();
    expect(associateImages).not.toHaveBeenCalled();
    expect(state.rows.tickets).toEqual(before);
    expect(state.events).toEqual([]);
  });
});

describe('Quick Add support roles through creation and removal cores', () => {
  it.each([undefined, explicit])('retains selected support agents after remove_all (principal %s)', async assignedTo => {
    const form = new FormData();
    for (const [key, value] of Object.entries({
      title: 'Selected support', client_id: client, board_id: board, status_id: status, priority_id: priority,
      assigned_team_id: teamId, additional_agent_ids: JSON.stringify([member, nonmember, member, assignedTo ?? lead]),
      ...(assignedTo ? { assigned_to: assignedTo } : {}),
    })) form.set(key, value);
    const created: any = await addTicket(form);
    expect(created.ticket_id).toBeTruthy();
    expect(created.assigned_to).toBe(assignedTo ?? lead);
    expect(state.eventsBeforeCommit).toEqual([]);
    const resources = () => state.rows.ticket_resources.filter(row => row.ticket_id === created.ticket_id);
    expect(resources().filter(row => row.additional_user_id === member)).toEqual([
      expect.objectContaining({ role: 'support', assigned_to: assignedTo ?? lead }),
    ]);
    expect(resources().find(row => row.additional_user_id === otherMember)).toMatchObject({ role: 'team_member' });
    expect(resources()).toHaveLength(assignedTo ? 4 : 3);
    expect(state.events.filter(event => event.eventType === 'TICKET_CREATED')).toHaveLength(1);
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);
    const additionalEvents = state.events.filter(event => event.eventType === 'TICKET_ADDITIONAL_AGENT_ASSIGNED');
    expect(additionalEvents).toHaveLength(2);
    for (const additionalAgentId of [member, nonmember]) {
      expect(additionalEvents.filter(event => event.payload.additionalAgentId === additionalAgentId)).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({
          ticketId: created.ticket_id, primaryAgentId: assignedTo ?? lead,
          additionalAgentId, assignedByUserId: actor,
        }) }),
      ]);
      expect(state.rows.ticket_audit_logs.filter(row => JSON.parse(row.details).additional_agent_id === additionalAgentId)).toEqual([
        expect.objectContaining({
          ticket_id: created.ticket_id, event_type: 'TICKET_ASSIGNED', actor_user_id: actor,
          details: JSON.stringify({ additional_agent_id: additionalAgentId, role: 'support' }),
        }),
      ]);
    }
    expect(state.rows.ticket_audit_logs).toHaveLength(2);

    await removeTeamFromTicketCore(trx as any, tenant, actor, created.ticket_id, { mode: 'remove_all' });
    expect(resources()).toEqual([member, nonmember].map(additional_user_id =>
      expect.objectContaining({ additional_user_id, role: 'support' })));
    expect(state.rows.tickets.find(row => row.ticket_id === created.ticket_id)).toMatchObject({
      assigned_team_id: null, assigned_to: assignedTo ?? lead,
    });
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);
    expect(state.events.filter(event => event.eventType === 'TICKET_ADDITIONAL_AGENT_ASSIGNED')).toHaveLength(2);
  });
});
