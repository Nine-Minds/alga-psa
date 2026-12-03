// @vitest-environment node

/**
 * The importer caches contacts it mints during a run so two rows naming the same
 * person share one contact. That cache lives outside the database, so every
 * savepoint rollback has to be mirrored into it — otherwise a row that creates a
 * contact and then fails leaves the cache pointing at a row that no longer
 * exists, and every later row naming that contact fails on the foreign key.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HumanWorkAssigneeInvalidError } from '@alga-psa/shared/lib/humanWork/HumanWorkOwnerRequiredError';
import { TeamAssignmentError } from '@alga-psa/shared/services/tickets/teamAssignmentCore';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const { createInstance } = await import('i18next');
    const { readFileSync } = await import('node:fs');
    const messages = JSON.parse(readFileSync(new URL(`../../../../server/public/locales/${locale.current}/features/tickets.json`, import.meta.url), 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: locale.current, resources: { [locale.current]: { [namespace]: messages } }, interpolation: { escapeValue: false } });
    return { t: i18n.getFixedT(locale.current, namespace) };
  },
}));

// The client-scope create gate needs a real connection; it is covered by the T008 integration test.
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({ assertRecordCreateAllowed: vi.fn(async () => undefined) }));

type Row = Record<string, any>;

/**
 * A savepoint-aware stand-in for the transaction: SAVEPOINT snapshots the row
 * stores, ROLLBACK TO SAVEPOINT restores them, RELEASE drops the snapshot.
 */
const fake = vi.hoisted(() => {
  const store: Record<string, Row[]> = {
    contacts: [],
    tickets: [],
    statuses: [],
    priorities: [],
    boards: [],
  };
  const savepoints: Array<{ name: string; contacts: number; tickets: number }> = [];
  let seq = 0;

  function reset() {
    store.contacts = [];
    store.tickets = [];
    store.statuses = [
      { status_id: 'status-1', name: 'Open', status_type: 'ticket', board_id: 'board-1', is_default: true, is_closed: false },
      { status_id: 'status-closed', name: 'Closed', status_type: 'ticket', board_id: 'board-1', is_default: false, is_closed: true, order_number: 100 },
    ];
    store.priorities = [
      { priority_id: 'priority-1', priority_name: 'Low', item_type: 'ticket', order_number: 1 },
    ];
    store.boards = [{ board_id: 'board-1', priority_type: 'custom' }];
    savepoints.length = 0;
    seq = 0;
  }

  function builder(table: string): any {
    const wheres: Row[] = [];
    let insertRow: Row | null = null;
    let isMax = false;

    const matches = (row: Row) =>
      wheres.every((w) => Object.entries(w).every(([k, v]) => row[k] === v));

    async function resolve(): Promise<Row[]> {
      if (insertRow) {
        const idColumn = table === 'contacts' ? 'contact_name_id' : `${table.replace(/s$/, '')}_id`;
        const row = { ...insertRow, [idColumn]: `${table}-${++seq}` };
        (store[table] ??= []).push(row);
        return [row];
      }
      if (isMax) return [{ max: (store[table] ?? []).length }];
      return (store[table] ?? []).filter(matches);
    }

    const self: any = {
      where(arg: unknown) {
        if (arg && typeof arg === 'object') wheres.push(arg as Row);
        return self;
      },
      whereIn: () => self,
      whereNot: () => self,
      select: () => self,
      orderBy: () => self,
      max: () => {
        isMax = true;
        return self;
      },
      insert(row: Row) {
        insertRow = row;
        return self;
      },
      returning: () => self,
      async first() {
        return (await resolve())[0];
      },
      // R2: the import asks which boards own the standard ITIL categories before it decides what a
      // row's category may be, and it asks with `pluck`.
      async pluck(column: string) {
        return (await resolve()).map((row) => row[column]);
      },
      then(onFulfilled: any, onRejected: any) {
        return resolve().then(onFulfilled, onRejected);
      },
    };
    return self;
  }

  const trx: any = {
    raw(sql: string) {
      const rollback = /^\s*ROLLBACK TO SAVEPOINT\s+(\S+)/i.exec(sql);
      if (rollback) {
        const idx = savepoints.findIndex((s) => s.name === rollback[1]);
        if (idx >= 0) {
          store.contacts.length = savepoints[idx].contacts;
          store.tickets.length = savepoints[idx].tickets;
          savepoints.length = idx;
        }
        return undefined;
      }
      const release = /^\s*RELEASE SAVEPOINT\s+(\S+)/i.exec(sql);
      if (release) {
        const idx = savepoints.findIndex((s) => s.name === release[1]);
        if (idx >= 0) savepoints.splice(idx, 1);
        return undefined;
      }
      const savepoint = /^\s*SAVEPOINT\s+(\S+)/i.exec(sql);
      if (savepoint) {
        savepoints.push({
          name: savepoint[1],
          contacts: store.contacts.length,
          tickets: store.tickets.length,
        });
        return undefined;
      }
      return { __raw: sql };
    },
  };

  return { store, builder, trx, reset };
});

const createTicketMock = vi.hoisted(() => vi.fn());
const queueContactCreatedMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/shared/lib/contacts/contactEvents', () => ({
  queueContactCreated: queueContactCreatedMock,
}));

// The command's own gates and insert are covered by contactCreateCommand*.integration.test.ts. Here it writes to the
// fake store, and the importer must call it with queueCreatedEvent off (it owns the one post-loop publish).
const createContactAsMock = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/shared/models/contactCreateCommand', () => ({ createContactAs: createContactAsMock }));

vi.mock('@alga-psa/auth', async () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
  localizeActionError: (await import('../../../auth/src/lib/localizeActionError')).localizeActionError,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: 'tenant-1' })),
  tenantDb: () => ({ table: (table: string) => fake.builder(table) }),
  withTransaction: async (_db: unknown, cb: any) => cb(fake.trx),
}));
vi.mock('@alga-psa/core', () => ({ unparseCSV: vi.fn(() => '') }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  createTagsForEntityWithTransaction: vi.fn(),
}));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: { createTicket: createTicketMock },
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', () => ({
  TICKET_ACTIVITY_ACTOR: {},
  TICKET_ACTIVITY_ENTITY: {},
  TICKET_ACTIVITY_EVENT: {},
  TICKET_ACTIVITY_SOURCE: {},
  writeTicketActivity: vi.fn(),
}));
vi.mock('@alga-psa/shared/lib/ticketCloseRules', () => ({
  closeRulesHaveEnabledGates: vi.fn(() => false),
  getBoardCloseRulesRow: vi.fn(async () => null),
}));

import { importTickets } from './ticketImportActions';

function ticketRow(overrides: Record<string, unknown>) {
  return {
    title: 'Printer offline',
    description: null,
    status_id: null,
    priority_id: null,
    board_id: 'board-1',
    category_id: null,
    subcategory_id: null,
    client_id: 'client-1',
    contact_id: '__create__:Shared Contact',
    assigned_to: null,
    assigned_team_id: null,
    due_date: null,
    entered_at: null,
    closed_at: null,
    is_closed: false,
    tags: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  locale.current = 'en';
  delete fake.store.teams;

  createContactAsMock.mockImplementation(async (trx: any, { input }: { input: Row }) => {
    const [row] = await fake.builder('contacts').insert({ ...input }).returning([]);
    return row;
  });

  let ticketSeq = 0;
  createTicketMock.mockImplementation(async (input: Row) => {
    // Stands in for the tickets_contact_name_id_fkey constraint: a contact id
    // that was rolled back no longer exists, so the insert must fail.
    if (input.contact_id && !fake.store.contacts.some((c) => c.contact_name_id === input.contact_id)) {
      throw Object.assign(new Error('violates foreign key constraint "tickets_contact_name_id_fkey"'), {
        code: '23503',
      });
    }
    if (input.title === 'Bad row') {
      throw new Error('ticket insert blew up');
    }
    const ticket = { ticket_id: `ticket-${++ticketSeq}`, ticket_number: `TK-${ticketSeq}`, ...input };
    fake.store.tickets.push(ticket);
    return ticket;
  });
});

describe('importTickets contact cache after a per-row rollback', () => {
  it('localizes the complete leadless-team preflight row in German', async () => {
    locale.current = 'de';
    fake.store.teams = [{ team_id: 'team-1', team_name: 'Support', manager_id: null }];
    const result: any = await importTickets([ticketRow({ rowNumber: 7, assigned_team_id: 'team-1' })] as any, [], [], [], [], [], 'board-1');
    expect(result).toMatchObject({ ticketsCreated: 0, ticketsSkipped: 1, errors: ['Zeile 7: Das Team „Support“ hat keine Teamleitung'] });
    expect(createTicketMock).not.toHaveBeenCalled();
  });

  it.each([
    ['team_lead_missing', 'Das ausgewählte Team hat keine Teamleitung. Wählen Sie ein anderes Team oder legen Sie zuerst eine Teamleitung fest.'],
    ['team_not_found', 'Team nicht gefunden. Es wurde möglicherweise gelöscht. Bitte aktualisieren Sie die Seite und versuchen Sie es erneut.'],
  ] as const)('localizes a core refusal after preflight (%s) and its full row context', async (kind, expectedReason) => {
    locale.current = 'de';
    fake.store.teams = [{ team_id: 'team-1', team_name: 'Support', manager_id: 'lead' }];
    createTicketMock.mockRejectedValue(new TeamAssignmentError(kind));
    const result: any = await importTickets([ticketRow({ rowNumber: 7, title: 'Printer', contact_id: null, assigned_team_id: 'team-1' })] as any, [], [], [], [], [], 'board-1');
    expect(result.ticketsSkipped).toBe(1);
    expect(result.ticketsCreated).toBe(0);
    expect(result.errors[0]).toContain('Zeile 7: Ticket „Printer“ konnte nicht erstellt werden: ');
    expect(result.errors[0]).toContain(expectedReason);
    expect(result.errors[0]).not.toMatch(/Team (lead )?not found|Row 7|Failed to create/);
    expect(fake.store.tickets).toEqual([]);
  });
  it.each([
    [new HumanWorkAssigneeInvalidError(['lead']), 'aktive interne Agenten'],
    [new HumanWorkAssigneeInvalidError(['lead'], 'seat_out_of_scope'), 'Zuständigkeitsbereichs'],
    [new Error('unexpected storage failure'), 'Pflichtfelder'],
  ])('localizes guard refusals and unexpected row failures (%s)', async (error, reason) => {
    locale.current = 'de';
    fake.store.teams = [{ team_id: 'team-1', team_name: 'Support', manager_id: 'lead' }];
    createTicketMock.mockRejectedValue(error);
    const result: any = await importTickets([ticketRow({ rowNumber: 7, title: 'Printer', contact_id: null, assigned_team_id: 'team-1' })] as any, [], [], [], [], [], 'board-1');
    expect(result).toMatchObject({ ticketsCreated: 0, ticketsSkipped: 1 });
    expect(result.errors[0]).toContain('Zeile 7:');
    expect(result.errors[0]).toContain(reason);
    expect(result.errors[0]).not.toMatch(/Unable to save|One or more|outside their scope/);
    expect(fake.store.tickets).toEqual([]);
  });

  it('reports a leadless team as a skipped row before attempting ticket creation', async () => {
    fake.store.teams = [{ team_id: 'team-1', team_name: 'Support', manager_id: null }];
    const result: any = await importTickets(
      [ticketRow({ rowNumber: 7, assigned_team_id: 'team-1' })] as any,
      [], [], [], [], [], 'board-1',
    );
    expect(result).toMatchObject({ ticketsCreated: 0, ticketsSkipped: 1, errors: ['Row 7: team "Support" has no team lead'] });
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(fake.store.tickets).toHaveLength(0);
    delete fake.store.teams;
  });

  it('lets a later row reuse a contact name after an earlier row rolled back', async () => {
    const result: any = await importTickets(
      [
        ticketRow({ title: 'Bad row', rowNumber: 2 }),
        ticketRow({ title: 'Good row', rowNumber: 3 }),
      ] as any,
      [] as any,
      [] as any,
      [{ action: 'create' }] as any,
      [] as any,
      [] as any,
      'board-1',
    );

    // Row N is reported, row N+1 still lands.
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/Row 2/);
    expect(result.ticketsCreated).toBe(1);
    expect(result.ticketNumbers).toEqual(['TK-1']);

    // The rolled-back contact is gone and the good row minted a fresh one.
    expect(fake.store.contacts).toHaveLength(1);
    expect(fake.store.contacts[0].full_name).toBe('Shared Contact');

    // Only the contact that survived the rollback is announced (contact.created), never the
    // rolled-back one.
    expect(queueContactCreatedMock).toHaveBeenCalledTimes(1);
    expect(queueContactCreatedMock.mock.calls[0][2]).toMatchObject({
      contact_name_id: fake.store.contacts[0].contact_name_id,
    });

    // Every contact create went through the command with its own event off; the importer's post-loop publish is the only one.
    expect(createContactAsMock).toHaveBeenCalled();
    for (const [, params] of createContactAsMock.mock.calls) expect(params).toMatchObject({ queueCreatedEvent: false });

    // The surviving ticket points at a contact that actually exists.
    expect(fake.store.tickets).toHaveLength(1);
    expect(fake.store.tickets[0].title).toBe('Good row');
    expect(fake.store.tickets[0].contact_id).toBe(fake.store.contacts[0].contact_name_id);
  });
});

describe('importTickets historical dates for closed rows', () => {
  const run = (rows: Array<Record<string, unknown>>) =>
    importTickets(
      rows.map((r, i) => ticketRow({ contact_id: null, rowNumber: i + 2, ...r })) as any,
      [] as any,
      [] as any,
      [{ action: 'create' }] as any,
      [] as any,
      [] as any,
      'board-1',
    ) as Promise<any>;

  it('defaults entered_at to closed_at for a closed row with a close date but no open date', async () => {
    const result = await run([{ title: 'Legacy closed', is_closed: true, closed_at: '2024-05-01T10:00:00Z' }]);
    expect(result.errors).toEqual([]);
    expect(createTicketMock.mock.calls[0][0].historical).toEqual({
      entered_at: '2024-05-01T10:00:00Z',
      closed_at: '2024-05-01T10:00:00Z',
      closed_by: 'user-1',
    });
  });

  it('keeps an explicit entered_at on a closed row', async () => {
    await run([{ title: 'Both', is_closed: true, entered_at: '2024-04-01T10:00:00Z', closed_at: '2024-05-01T10:00:00Z' }]);
    expect(createTicketMock.mock.calls[0][0].status_id).toBe('status-closed');
    expect(createTicketMock.mock.calls[0][0].historical).toMatchObject({
      entered_at: '2024-04-01T10:00:00Z',
      closed_at: '2024-05-01T10:00:00Z',
    });
  });

  it('returns a board-specific setup error when a closed row has no closed status', async () => {
    fake.store.statuses = [fake.store.statuses[0]];
    const result = await run([{ title: 'Closed without destination status', is_closed: true }]);

    expect(result.ticketsCreated).toBe(0);
    expect(result.ticketsSkipped).toBe(1);
    expect(result.errors[0]).toContain('board-1 has no closed ticket status');
    expect(createTicketMock).not.toHaveBeenCalled();
  });

  it('imports a closed row with neither date, using now for both', async () => {
    const result = await run([{ title: 'Closed no dates', is_closed: true }]);
    expect(result.errors).toEqual([]);
    expect(result.ticketsCreated).toBe(1);
    const h = createTicketMock.mock.calls[0][0].historical;
    expect(h.entered_at).toBe(h.closed_at);
    expect(Number.isNaN(Date.parse(h.entered_at))).toBe(false);
  });

  it('passes no historical for an open row without entered_at', async () => {
    await run([{ title: 'Open' }]);
    expect(createTicketMock.mock.calls[0][0].historical).toBeUndefined();
  });
});
