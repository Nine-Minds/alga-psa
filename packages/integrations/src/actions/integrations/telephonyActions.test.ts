import { resolveNarrowedReadScope, applyReadScope } from '@alga-psa/authorization/readScope';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/authorization/readScope', () => ({
  resolveNarrowedReadScope: vi.fn(async () => null), applyReadScope: vi.fn(),
}));

const hoisted = vi.hoisted(() => {
  type CallRecord = {
    tenant: string;
    call_record_id: string;
    matched_client_id: string | null;
    interaction_id: string | null;
    ticket_id: string | null;
  };

  type Interaction = { contact_name_id?: string | null; client_id?: string | null; tenant: string; interaction_id: string; ticket_id: string | null };
  type Ticket = {
    tenant: string;
    ticket_id: string;
    ticket_number: string;
    title: string;
    client_id: string;
    contact_name_id?: string | null;
    status_id: string;
    entered_at: string;
  };
  type Status = { tenant: string; status_id: string; name: string; is_closed: boolean };
  type Contact = {
    tenant: string;
    contact_name_id: string;
    full_name: string;
    client_id: string | null;
    is_inactive: boolean;
  };
  type Client = { tenant: string; client_id: string; client_name: string; is_inactive: boolean };
  type TeamsIntegration = {
    tenant: string;
    install_status: string;
    selected_profile_id: string | null;
  };
  type TelephonyProvider = { tenant: string; provider: string; status: string };
  type TelephonyCallIntent = Record<string, unknown> & { tenant: string; intent_id: string };
  type UserAuthAccount = {
    tenant: string;
    user_id: string;
    provider: string;
    provider_account_id: string;
  };

  const state = {
    mockUser: { user_id: 'user-1', user_type: 'internal' } as any,
    mockCtx: { tenant: 'tenant-1' } as any,
    calls: [] as CallRecord[],
    interactions: [] as Interaction[],
    tickets: [] as Ticket[],
    statuses: [] as Status[],
    contacts: [] as Contact[],
    clients: [] as Client[],
    teamsIntegrations: [] as TeamsIntegration[],
    telephonyProviders: [] as TelephonyProvider[],
    callIntents: [] as TelephonyCallIntent[],
    userAuthAccounts: [] as UserAuthAccount[],
  };

  let sequence = 0;
  const unreadableTicketIds = new Set<string>();

  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

  const rowsFor = (table: string): Array<Record<string, unknown>> => {
    if (table.startsWith('telephony_call_records')) return state.calls as any;
    if (table.startsWith('interactions')) return state.interactions as any;
    if (table.startsWith('tickets')) return state.tickets as any;
    if (table.startsWith('statuses')) return state.statuses as any;
    if (table.startsWith('contacts')) return state.contacts as any;
    if (table.startsWith('clients')) return state.clients as any;
    if (table.startsWith('teams_integrations')) return state.teamsIntegrations as any;
    if (table.startsWith('telephony_providers')) return state.telephonyProviders as any;
    if (table.startsWith('telephony_call_intents')) return state.callIntents as any;
    if (table.startsWith('user_auth_accounts')) return state.userAuthAccounts as any;
    return [];
  };

  const createQuery = (table: string) => {
    const equals: Record<string, unknown>[] = [];
    const columnFilters: Array<(row: any) => boolean> = [];

    const filtered = () =>
      rowsFor(table).filter((row) =>
        equals.every((cond) => Object.entries(cond).every(([k, v]) => row[k] === v)) &&
        columnFilters.every((fn) => fn(row))
      );

    const query: any = {
      where(conditions: any, operator?: unknown, operand?: unknown) {
        if (typeof conditions === 'string') {
          const column = conditions.split('.').pop() as string;
          if (operand !== undefined) {
            if (operator === '<') {
              columnFilters.push((row) => new Date(row[column]).getTime() < new Date(operand as any).getTime());
            } else if (operator === '>') {
              columnFilters.push((row) => new Date(row[column]).getTime() > new Date(operand as any).getTime());
            } else {
              // Three-argument form; the resolution-target search uses ilike.
              const pattern = String(operand).replace(/^%|%$/g, '').toLowerCase();
              columnFilters.push((row) => String(row[column] ?? '').toLowerCase().includes(pattern));
            }
          } else {
            columnFilters.push((row) => row[column] === operator);
          }
        } else if (typeof conditions === 'function') {
          // andWhere-style callback: the open-status filter. Statuses are joined
          // in, so approximate it against the resolved status row.
          columnFilters.push((row) => {
            const status = state.statuses.find((s) => s.status_id === (row as any).status_id);
            return !status || status.is_closed === false;
          });
        } else {
          equals.push(conditions);
        }
        return query;
      },
      andWhere(conditions: any, operator?: unknown, operand?: unknown) {
        return query.where(conditions, operator, operand);
      },
      whereNull(column: string) {
        const key = column.split('.').pop() as string;
        columnFilters.push((row) => row[key] === null || row[key] === undefined);
        return query;
      },
      whereNotNull(column: string) {
        columnFilters.push((row) => row[column.split('.').pop() as string] != null);
        return query;
      },
      whereIn(column: string, values: unknown[]) {
        columnFilters.push((row) => values.includes(row[column.split('.').pop() as string]));
        return query;
      },
      forUpdate() { return query; },
      orderBy() { return query; },
      limit() { return query; },
      async first(..._columns: unknown[]) {
        const [row] = filtered();
        return row ? clone(row) : undefined;
      },
      // knex's select is chainable; the builder executes when awaited.
      select(..._columns: unknown[]) { return query; },
      insert(values: Record<string, unknown>) {
        sequence += 1;
        const row = { intent_id: `intent-${sequence}`, ...values } as any;
        rowsFor(table).push(row);
        return {
          returning: async () => [clone(row)],
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([clone(row)]).then(resolve),
        };
      },
      async update(values: Record<string, unknown>) {
        const rows = filtered();
        rows.forEach((row) => Object.assign(row, values));
        return rows.length;
      },
      then(resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
        const rows = filtered().map((row) => {
          const copy: any = clone(row);
          const status = state.statuses.find((s) => s.status_id === copy.status_id);
          copy.status_name = status?.name ?? null;
          return copy;
        });
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return query;
  };

  const knexMock: any = ((table: string) => createQuery(table)) as any;
  knexMock.fn = { now: vi.fn(() => 'now()') };

  return {
    state,
    knexMock,
    hasPermissionMock: vi.fn(async (_user: unknown, _resource: string, ..._rest: unknown[]) => true),
    createTicketMock: vi.fn(async (payload: any) => ({
      ticket_id: 'ticket-created-1',
      ticket_number: '2001',
      ...payload,
    })),
    ticketDefaultsMock: vi.fn(
      async (): Promise<{ boardId: string | null; statusId: string | null }> => ({
        boardId: 'board-1',
        statusId: 'status-open',
      }),
    ),
    priorityMock: vi.fn(async (): Promise<string | null> => 'priority-normal'),
    activateMock: vi.fn(async () => undefined),
    deactivateMock: vi.fn(async () => undefined),
    autoTicketPolicyMock: vi.fn(async () => undefined),
    availabilityMock: vi.fn(async () => ({ enabled: true }) as any),
    providerAvailabilityMock: vi.fn(async (_provider: string) => ({ enabled: true, reason: 'enabled' }) as any),
    syncThreecxMock: vi.fn(async (): Promise<any> => ({})),
    logMocks: { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    threecxStateMock: vi.fn(async () => ({ provider: '3cx', status: 'not_configured', autoCreateTickets: false }) as any),
    activateThreecxMock: vi.fn(async () => ({ provider: '3cx', status: 'active', apiKey: 'threecx-key' }) as any),
    deactivateThreecxMock: vi.fn(async () => ({ provider: '3cx', status: 'disabled' }) as any),
    setThreecxAutoMock: vi.fn(async () => ({ provider: '3cx', status: 'active' }) as any),
    yeastarStateMock: vi.fn(async () => ({ provider: 'yeastar', status: 'not_configured', autoCreateTickets: false, pbx: { status: 'not_configured', lastError: null } }) as any),
    activateYeastarMock: vi.fn(async () => ({ provider: 'yeastar', status: 'active' }) as any),
    deactivateYeastarMock: vi.fn(async () => ({ provider: 'yeastar', status: 'disabled' }) as any),
    setYeastarAutoMock: vi.fn(async () => ({ provider: 'yeastar', status: 'active' }) as any),
    dialYeastarMock: vi.fn(async () => undefined),
    rememberYeastarDialMock: vi.fn(async () => undefined),
    // No PBX configured by default: the Yeastar call affordance stays off.
    yeastarConfigMock: vi.fn(async (): Promise<any> => null),
    yeastarExtensionMock: vi.fn((): string | null => null),
    // Stands in for the authorization kernel: resolves the ticket row the real
    // per-record gate returns, and refuses the ids a test narrows away.
    unreadableTicketIds,
    authorizeTicketMock: vi.fn(async ({ ticketId }: { ticketId: string }) => {
      if (unreadableTicketIds.has(ticketId)) throw new Error('Permission denied: Cannot access ticket');
      const row = state.tickets.find((ticket) => ticket.ticket_id === ticketId);
      if (!row) throw new Error('Ticket not found');
      return clone(row) as any;
    }),
    renderTemplateMock: vi.fn(() => '<Crm Name="AlgaPSA" />'),
    stampTemplateMock: vi.fn(async () => undefined),
    resolveCallMatchMock: vi.fn(async (_input: import('@alga-psa/telephony').ResolveCallMatchInput) => ({ status: 'resolved', interactionId: 'interaction-new' }) as any),
  };
});

const {
  calls,
  interactions,
  tickets,
  statuses,
  contacts,
  clients,
  teamsIntegrations,
  telephonyProviders,
  callIntents,
  userAuthAccounts,
} = hoisted.state;
const {
  activateMock,
  autoTicketPolicyMock,
  availabilityMock,
  providerAvailabilityMock,
  threecxStateMock,
  activateThreecxMock,
  deactivateThreecxMock,
  setThreecxAutoMock,
  yeastarStateMock,
  activateYeastarMock,
  deactivateYeastarMock,
  setYeastarAutoMock,
  dialYeastarMock,
  rememberYeastarDialMock,
  yeastarConfigMock,
  yeastarExtensionMock,
  renderTemplateMock,
  stampTemplateMock,
  createTicketMock,
  deactivateMock,
  hasPermissionMock,
  authorizeTicketMock,
  unreadableTicketIds,
  priorityMock,
  resolveCallMatchMock,
  ticketDefaultsMock,
} = hoisted;

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth:
    (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(hoisted.state.mockUser, hoisted.state.mockCtx, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hoisted.hasPermissionMock,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  withTransaction: async (_knex: any, fn: (trx: any) => Promise<unknown>) => fn(hoisted.knexMock),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    tenantJoin: () => undefined,
  }),
  buildTenantPortalSlug: (tenantId: string) => tenantId.replace(/-/g, '').slice(0, 12),
}));

const matchCallParty = vi.hoisted(() => vi.fn(async (): Promise<any> => ({ status: 'matched', clientId: 'client-1', candidates: [] })));
const authorizeCreate = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/tickets/lib/ticketCreateAuthorization', () => ({ assertTicketCreateAllowed: authorizeCreate }));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: { createTicketWithRetry: hoisted.createTicketMock },
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib', () => ({
  getTeamsPhoneProviderState: async () => ({ provider: 'teams-phone', status: 'active' }),
  getTeamsTicketCreationDefaults: hoisted.ticketDefaultsMock,
  resolveDefaultPriorityIdForBoard: hoisted.priorityMock,
  activateTeamsPhoneProvider: hoisted.activateMock,
  deactivateTeamsPhoneProvider: hoisted.deactivateMock,
  setTeamsPhoneAutoTicketPolicy: hoisted.autoTicketPolicyMock,
}));

vi.mock('@alga-psa/core/logger', () => ({ default: hoisted.logMocks }));

vi.mock('@alga-psa/ee-zoom-phone', () => ({
  activateZoomPhoneProvider: vi.fn(),
  deactivateZoomPhoneProvider: vi.fn(),
  setZoomPhoneAutoCreateTickets: vi.fn(),
  setZoomPhoneAutoTicketDirections: vi.fn(),
  getZoomPhoneProviderSummary: async () => ({ provider: 'zoom-phone', status: 'not_configured', prerequisiteMet: true }),
}));

vi.mock('@alga-psa/ee-threecx/lib', () => ({
  syncThreecxExtensions: hoisted.syncThreecxMock,
  getThreecxProviderState: hoisted.threecxStateMock,
  // No PBX configured in these scenarios: the 3CX call affordance stays off.
  getThreecxProviderConfig: async () => null,
  extensionForUser: () => null,
  activateThreecxProvider: hoisted.activateThreecxMock,
  deactivateThreecxProvider: hoisted.deactivateThreecxMock,
  setThreecxAutoCreateTickets: hoisted.setThreecxAutoMock,
  THREECX_TEMPLATE_VERSION: 7,
  renderThreecxTemplate: hoisted.renderTemplateMock,
  stampThreecxTemplateVersion: hoisted.stampTemplateMock,
  threecxTemplateFilename: (slug: string) => `algapsa-3cx-${slug}.xml`,
}));

vi.mock('@alga-psa/ee-yeastar/lib', () => ({
  getYeastarProviderState: hoisted.yeastarStateMock,
  getYeastarProviderConfig: hoisted.yeastarConfigMock,
  extensionForUser: hoisted.yeastarExtensionMock,
  activateYeastarProvider: hoisted.activateYeastarMock,
  deactivateYeastarProvider: hoisted.deactivateYeastarMock,
  setYeastarAutoCreateTickets: hoisted.setYeastarAutoMock,
  dialYeastarCall: hoisted.dialYeastarMock,
  rememberYeastarDial: hoisted.rememberYeastarDialMock,
  YEASTAR_ROUTE_SEGMENTS: { events: 'events' },
  yeastarRouteUrl: (baseUrl: string, slug: string, segment: string) => `${baseUrl}/api/telephony/yeastar/${slug}/${segment}`,
}));

vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: hoisted.authorizeTicketMock,
  isActiveInternalMspPrincipal: (user: { user_type: string }) => user.user_type === 'internal',
  authorizeTicketRecordMutation: async (input: { ticketId: string; tenant: string }) => {
    const query = hoisted.knexMock('tickets').where({ ticket_id: input.ticketId, tenant: input.tenant });
    const scope = await resolveNarrowedReadScope(hoisted.knexMock, { resourceType: 'ticket' } as any);
    if (scope) (applyReadScope as any)(query);
    const ticket = await query.first();
    if (!ticket) throw new Error('Ticket not found');
    return ticket;
  },
}));

vi.mock('@alga-psa/authorization/ticketReadAuthorization', () => ({
  createTicketReadScope: vi.fn(),
  narrowTicketQueryToReadable: vi.fn(),
}));

vi.mock('../../lib/telephonyAvailability', () => ({
  getTelephonyAvailability: hoisted.availabilityMock,
  getTelephonyProviderAvailability: hoisted.providerAvailabilityMock,
  resolveTelephonyAvailability: () => ({ enabled: true }),
}));

// Partial: the title/notes builders are pure and worth exercising for real;
// only the DB-touching resolve is stubbed.
vi.mock('@alga-psa/telephony', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  matchCallParty,
  resolveCallMatch: hoisted.resolveCallMatchMock,
  resolveTenantPhoneCountryCode: async () => 'US',
}));

import {
  createTelephonyCallIntent,
  createTicketFromTelephonyCall,
  downloadThreecxTemplate,
  getTelephonyCallLinkState,
  getTelephonyOverview,
  linkTelephonyCallToTicket,
  listTelephonyLinkableTickets,
  placeYeastarCall,
  resolveTelephonyCall,
  setTelephonyAutoCreateTickets,
  setTelephonyAutoTicketPolicy,
  setTelephonyProviderEnabled,
  syncThreecxExtensions,
} from './telephonyActions';

describe('telephony link-to-ticket', () => {
  beforeEach(() => {
    vi.mocked(resolveNarrowedReadScope).mockResolvedValue(null);
    vi.mocked(applyReadScope).mockReset();
    calls.length = 0;
    interactions.length = 0;
    tickets.length = 0;
    statuses.length = 0;
    contacts.length = 0;
    clients.length = 0;
    teamsIntegrations.length = 0;
    telephonyProviders.length = 0;
    callIntents.length = 0;
    userAuthAccounts.length = 0;
    hoisted.state.mockUser = { user_id: 'user-1', user_type: 'internal' };
    hasPermissionMock.mockClear();
    hasPermissionMock.mockResolvedValue(true);
    authorizeTicketMock.mockClear();
    unreadableTicketIds.clear();
    availabilityMock.mockClear();
    availabilityMock.mockResolvedValue({ enabled: true } as any);
    providerAvailabilityMock.mockClear();
    providerAvailabilityMock.mockResolvedValue({ enabled: true, reason: 'enabled' } as any);
    threecxStateMock.mockClear();
    threecxStateMock.mockResolvedValue({ provider: '3cx', status: 'not_configured', autoCreateTickets: false } as any);
    activateThreecxMock.mockClear();
    deactivateThreecxMock.mockClear();
    setThreecxAutoMock.mockClear();
    renderTemplateMock.mockClear();
    stampTemplateMock.mockClear();
    resolveCallMatchMock.mockClear();
    resolveCallMatchMock.mockResolvedValue({ status: 'resolved', interactionId: 'interaction-new' } as any);
    createTicketMock.mockClear();
    activateMock.mockClear();
    deactivateMock.mockClear();
    autoTicketPolicyMock.mockClear();
    ticketDefaultsMock.mockClear();
    ticketDefaultsMock.mockResolvedValue({ boardId: 'board-1', statusId: 'status-open' });
    priorityMock.mockClear();
    priorityMock.mockResolvedValue('priority-normal');
    dialYeastarMock.mockClear();
    dialYeastarMock.mockResolvedValue(undefined);
    rememberYeastarDialMock.mockClear();
    rememberYeastarDialMock.mockResolvedValue(undefined);
    yeastarConfigMock.mockClear();
    yeastarConfigMock.mockResolvedValue(null);
    yeastarExtensionMock.mockClear();
    yeastarExtensionMock.mockReturnValue(null);

    statuses.push(
      { tenant: 'tenant-1', status_id: 'status-open', name: 'Open', is_closed: false },
      { tenant: 'tenant-1', status_id: 'status-closed', name: 'Closed', is_closed: true },
    );
    tickets.push(
      {
        tenant: 'tenant-1', ticket_id: 'ticket-1', ticket_number: '1001', title: 'Printer down',
        client_id: 'client-1', contact_name_id: 'contact-1', status_id: 'status-open', entered_at: '2026-08-01T00:00:00Z',
      },
      {
        tenant: 'tenant-1', ticket_id: 'ticket-2', ticket_number: '1002', title: 'Old request',
        client_id: 'client-1', status_id: 'status-closed', entered_at: '2026-07-01T00:00:00Z',
      },
      {
        tenant: 'tenant-1', ticket_id: 'ticket-3', ticket_number: '1003', title: 'Other client',
        client_id: 'client-2', status_id: 'status-open', entered_at: '2026-08-02T00:00:00Z',
      },
    );
  });

  describe('ticket call affordance', () => {
    it('requires an active Teams integration and active Teams Phone provider', async () => {
      teamsIntegrations.push({
        tenant: 'tenant-1',
        install_status: 'active',
        selected_profile_id: 'profile-1',
      });

      await expect(getTelephonyCallLinkState()).resolves.toMatchObject({
        success: true,
        teamsIntegrationActive: true,
        teamsPhoneConnected: false,
      });

      telephonyProviders.push({ tenant: 'tenant-1', provider: 'teams-phone', status: 'active' });

      await expect(getTelephonyCallLinkState()).resolves.toMatchObject({
        success: true,
        teamsIntegrationActive: true,
        teamsPhoneConnected: true,
      });

      teamsIntegrations[0].install_status = 'error';
      await expect(getTelephonyCallLinkState()).resolves.toMatchObject({
        teamsIntegrationActive: false,
        teamsPhoneConnected: false,
      });
    });

    it('persists a normalized, tenant-scoped call intent from the ticket', async () => {
      teamsIntegrations.push({
        tenant: 'tenant-1',
        install_status: 'active',
        selected_profile_id: 'profile-1',
      });
      telephonyProviders.push({ tenant: 'tenant-1', provider: 'teams-phone', status: 'active' });
      userAuthAccounts.push({
        tenant: 'tenant-1',
        user_id: 'user-1',
        provider: 'microsoft',
        provider_account_id: 'entra-user-1',
      });
      callIntents.push({
        tenant: 'tenant-1',
        intent_id: 'intent-expired',
        status: 'pending',
        expires_at: '2020-01-01T00:00:00.000Z',
      });

      const result = await createTelephonyCallIntent({
        ticketId: 'ticket-1',
        phoneNumber: '+375 (29) 123-45-67',
      });

      expect(result).toMatchObject({ success: true, intentId: expect.any(String) });
      expect(callIntents).toHaveLength(2);
      expect(callIntents[0]).toMatchObject({ status: 'expired' });
      expect(callIntents[1]).toMatchObject({
        tenant: 'tenant-1',
        provider: 'teams-phone',
        user_id: 'user-1',
        provider_user_id: 'entra-user-1',
        ticket_id: 'ticket-1',
        client_id: 'client-1',
        contact_id: 'contact-1',
        phone_number_raw: '+375 (29) 123-45-67',
        phone_number_e164: '+375291234567',
        status: 'pending',
      });
    });

    it('requires an active Zoom provider and binds the intent to the MSP user', async () => {
      const input = { provider: 'zoom-phone' as const, ticketId: 'ticket-1', phoneNumber: '+12025550100' };
      expect((await createTelephonyCallIntent(input)).success).toBe(false);
      telephonyProviders.push({ tenant: 'tenant-1', provider: 'zoom-phone', status: 'active' });
      expect((await createTelephonyCallIntent(input)).success).toBe(true);
      expect(callIntents).toMatchObject([{ provider: 'zoom-phone', ticket_id: 'ticket-1', provider_user_id: 'user-1' }]);
    });

    // The click decides, unless every owner of the number is another client.
    const owners = (...clientIds: Array<string | null>) =>
      ({ status: 'ambiguous', clientId: null, candidates: clientIds.map(clientId => ({ clientId })) });
    it.each([
      ['an unknown number', { status: 'unmatched', clientId: null, candidates: [] }, true],
      ['a contact without a client', { status: 'matched', clientId: null, candidates: [] }, true],
      ['a number the ticket client shares', owners('client-1', 'client-2'), true],
      ['a number shared with a contact without a client', owners('client-2', null), true],
      ['another client’s number', { status: 'matched', clientId: 'client-2', candidates: [] }, false],
      ['a number two other clients share', owners('client-2', 'client-3'), false],
    ])('decides whether to file a call to %s', async (_name, match, filed) => {
      teamsIntegrations.push({ tenant: 'tenant-1', install_status: 'active', selected_profile_id: 'profile-1' });
      for (const provider of ['teams-phone', 'zoom-phone'] as const) {
        telephonyProviders.push({ tenant: 'tenant-1', provider, status: 'active' });
        matchCallParty.mockResolvedValueOnce(match);
        const result = await createTelephonyCallIntent({ provider, ticketId: 'ticket-1', phoneNumber: '+12025550100' });
        expect(result).toMatchObject(filed ? { success: true } : { success: false, otherClient: true });
      }
      expect(callIntents).toHaveLength(filed ? 2 : 0);
    });

    it('does not create an intent when Teams itself is inactive', async () => {
      telephonyProviders.push({ tenant: 'tenant-1', provider: 'teams-phone', status: 'active' });

      const result = await createTelephonyCallIntent({
        ticketId: 'ticket-1',
        phoneNumber: '+15551234567',
      });

      expect(result).toEqual({ success: false, error: 'Teams Phone is not connected.' });
      expect(callIntents).toHaveLength(0);
    });

    it('requires both ticket read and interaction create permissions', async () => {
      teamsIntegrations.push({
        tenant: 'tenant-1',
        install_status: 'active',
        selected_profile_id: 'profile-1',
      });
      telephonyProviders.push({ tenant: 'tenant-1', provider: 'teams-phone', status: 'active' });
      hasPermissionMock.mockResolvedValue(false);

      const result = await createTelephonyCallIntent({
        ticketId: 'ticket-1',
        phoneNumber: '+15551234567',
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Permission denied/);
      expect(callIntents).toHaveLength(0);
    });

    it('refuses a ticket the per-record authorization narrows away', async () => {
      teamsIntegrations.push({
        tenant: 'tenant-1',
        install_status: 'active',
        selected_profile_id: 'profile-1',
      });
      telephonyProviders.push({ tenant: 'tenant-1', provider: 'teams-phone', status: 'active' });
      // Coarse `ticket:read` RBAC still passes; only the record rules refuse.
      unreadableTicketIds.add('ticket-1');

      const result = await createTelephonyCallIntent({
        ticketId: 'ticket-1',
        phoneNumber: '+15551234567',
      });

      expect(result).toEqual({ success: false, error: 'Permission denied: Cannot access ticket' });
      expect(callIntents).toHaveLength(0);
    });

    it('reports a ticket that does not exist in the tenant', async () => {
      teamsIntegrations.push({
        tenant: 'tenant-1',
        install_status: 'active',
        selected_profile_id: 'profile-1',
      });
      telephonyProviders.push({ tenant: 'tenant-1', provider: 'teams-phone', status: 'active' });

      const result = await createTelephonyCallIntent({
        ticketId: 'ticket-missing',
        phoneNumber: '+15551234567',
      });

      expect(result).toEqual({ success: false, error: 'Ticket not found.' });
      expect(callIntents).toHaveLength(0);
    });
  });

  function addCall(overrides: Partial<(typeof calls)[number]> = {}) {
    const record = {
      tenant: 'tenant-1',
      call_record_id: 'call-1',
      matched_client_id: 'client-1',
      interaction_id: 'interaction-1',
      ticket_id: null,
      ...overrides,
    };
    calls.push(record);
    if (record.interaction_id) {
      interactions.push({ tenant: 'tenant-1', interaction_id: record.interaction_id, client_id: record.matched_client_id, ticket_id: null });
    }
    return record;
  }

  it('T041: linking a call sets interactions.ticket_id and stamps the call record', async () => {
    // Deferred because a technician was writing a ticket for this call by hand
    // (#alga-2026-0003510): linking it is the answer the deferral was waiting
    // for, so the sweep must stop examining this call.
    addCall({ auto_ticket_state: 'deferred' } as any);

    const result = await linkTelephonyCallToTicket({ callRecordId: 'call-1', ticketId: 'ticket-1' });

    expect(result).toEqual({ success: true });
    expect(interactions[0].ticket_id).toBe('ticket-1');
    expect(calls[0].ticket_id).toBe('ticket-1');
    expect((calls[0] as { auto_ticket_state?: string }).auto_ticket_state).toBe('skipped');
  });

  it('T041: refuses to link a call that has not been attributed yet', async () => {
    addCall({ interaction_id: null });

    const result = await linkTelephonyCallToTicket({ callRecordId: 'call-1', ticketId: 'ticket-1' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Resolve this call/);
    expect(calls[0].ticket_id).toBeNull();
  });

  it('T044: linking honors the ticket update permission', async () => {
    addCall();
    hasPermissionMock.mockResolvedValue(false);

    const result = await linkTelephonyCallToTicket({ callRecordId: 'call-1', ticketId: 'ticket-1' });

    expect(result.success).toBe(false);
    expect(interactions[0].ticket_id).toBeNull();
    expect(calls[0].ticket_id).toBeNull();
  });

  it('T044: linking refuses a ticket that belongs to another client', async () => {
    addCall();

    // ticket-3 is client-2's; the picker never offers it, but the action is
    // callable directly.
    const result = await linkTelephonyCallToTicket({ callRecordId: 'call-1', ticketId: 'ticket-3' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/does not belong to the client/);
    expect(interactions[0].ticket_id).toBeNull();
    expect(calls[0].ticket_id).toBeNull();
  });

  it('T041: the picker only offers open tickets belonging to the matched client', async () => {
    addCall();

    const result = await listTelephonyLinkableTickets({ callRecordId: 'call-1' });

    expect(result.success).toBe(true);
    expect(result.tickets.map((ticket) => ticket.ticketId)).toEqual(['ticket-1']);
    expect(result.tickets[0]).toMatchObject({ ticketNumber: '1001', title: 'Printer down', statusName: 'Open' });
  });

  it('T041: the picker refuses a call with no client attribution', async () => {
    addCall({ matched_client_id: null });

    const result = await listTelephonyLinkableTickets({ callRecordId: 'call-1' });

    expect(result.success).toBe(false);
    expect(result.tickets).toEqual([]);
  });

  describe('create-ticket-from-call', () => {
    function addCallForTicket(overrides: Record<string, unknown> = {}) {
      const record = {
        tenant: 'tenant-1',
        call_record_id: 'call-1',
        provider: 'teams-phone',
        direction: 'inbound',
        caller_number_raw: '+1 (555) 123-4567',
        caller_number_e164: '+15551234567',
        callee_number_raw: '+15559990000',
        callee_number_e164: '+15559990000',
        duration_seconds: 210,
        matched_client_id: 'client-1',
        matched_contact_id: 'contact-1',
        interaction_id: 'interaction-1',
        ticket_id: null,
        ...overrides,
      } as any;
      calls.push(record);
      contacts.push({ tenant: 'tenant-1', client_id: 'client-1', contact_name_id: 'contact-1', is_inactive: false, full_name: 'Caller' });
      if (record.interaction_id) {
        interactions.push({ tenant: 'tenant-1', interaction_id: record.interaction_id, client_id: record.matched_client_id,
          contact_name_id: record.matched_contact_id, ticket_id: null });
      }
      return record;
    }

    it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'])('files a %s call under a contact added to its interaction', async provider => {
      addCallForTicket({ provider, matched_contact_id: null });
      contacts.push({ tenant: 'tenant-1', client_id: 'client-1', contact_name_id: 'contact-2', is_inactive: false, full_name: 'Added' });
      interactions[0].contact_name_id = 'contact-2';
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toMatchObject({ success: true });
      expect(createTicketMock.mock.calls[0][0]).toMatchObject({ client_id: 'client-1', contact_id: 'contact-2' });
      expect(calls[0]).toMatchObject({ matched_contact_id: 'contact-2', ticket_id: 'ticket-created-1' });
    });

    it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'])('explains why a %s call moved to another client cannot be filed', async provider => {
      addCallForTicket({ provider });
      interactions[0].client_id = 'client-2';
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toEqual({ success: false, error: 'partyMismatch' });
      expect(await listTelephonyLinkableTickets({ callRecordId: 'call-1' })).toMatchObject({ success: false, tickets: [] });
      expect(await linkTelephonyCallToTicket({ callRecordId: 'call-1', ticketId: 'ticket-3' })).toMatchObject({ success: false });
      expect(createTicketMock).not.toHaveBeenCalled();
      expect(calls[0].ticket_id).toBeNull();
    });

    it('files a call made before its client was merged under the surviving client', async () => {
      addCallForTicket({ matched_client_id: 'merged', ticket_id: 'ticket-1', ticket_client_id: 'client-1' });
      clients.push({ tenant: 'tenant-1', client_id: 'merged', is_inactive: true, merged_into_client_id: 'client-1' } as any,
        { tenant: 'tenant-1', client_id: 'client-1', is_inactive: false } as any);
      interactions[0].client_id = 'client-1';
      expect((await getTelephonyOverview()).recentCalls[0].ticketId).toBe('ticket-1');
      calls[0].ticket_id = null;
      expect((await listTelephonyLinkableTickets({ callRecordId: 'call-1' })).tickets.map(row => row.ticketId)).toEqual(['ticket-1']);
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toMatchObject({ success: true });
      expect(createTicketMock.mock.calls[0][0]).toMatchObject({ client_id: 'client-1' });
    });

    it('explains that the interaction already has a ticket', async () => {
      addCallForTicket();
      interactions[0].ticket_id = 'ticket-1';
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toEqual({ success: false, error: 'alreadyLinked' });
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it('checks proposed placement and refuses out-of-scope creation', async () => {
      addCallForTicket();
      authorizeCreate.mockRejectedValueOnce(new Error('Permission denied: Cannot create ticket'));
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toMatchObject({ success: false });
      expect(authorizeCreate).toHaveBeenCalledWith(hoisted.knexMock, 'tenant-1', hoisted.state.mockUser,
        expect.objectContaining({ client_id: 'client-1', board_id: 'board-1', contact_name_id: 'contact-1' }));
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'])('hides a moved %s ticket link without reopening the call for filing', async provider => {
      const call = addCallForTicket({ provider, ticket_id: 'linked', ticket_client_id: 'client-1' });
      expect((await getTelephonyOverview()).recentCalls[0].ticketId).toBe('linked');
      call.ticket_client_id = 'client-2';
      expect((await getTelephonyOverview()).recentCalls[0]).toMatchObject({ ticketId: null, hasTicket: true });
    });

    it('keeps hidden or newly linked tickets intact', async () => {
      addCallForTicket();
      calls[0].ticket_id = 'hidden';
      hasPermissionMock.mockImplementation(async (_user, resource, action) => resource !== 'ticket' || action !== 'read');
      expect((await getTelephonyOverview()).recentCalls[0]).toMatchObject({ ticketId: null, hasTicket: true });
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toMatchObject({ success: false });
      expect(calls[0].ticket_id).toBe('hidden');
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it('T042: creates the ticket with the call attribution and the board defaults', async () => {
      addCallForTicket();

      const result = await createTicketFromTelephonyCall({ callRecordId: 'call-1' });

      expect(result).toMatchObject({ success: true, ticketId: 'ticket-created-1', ticketNumber: '2001' });
      expect(createTicketMock.mock.calls[0][0]).toMatchObject({
        title: 'Inbound call from +1 (555) 123-4567',
        client_id: 'client-1',
        contact_id: 'contact-1',
        board_id: 'board-1',
        status_id: 'status-open',
        priority_id: 'priority-normal',
        entered_by: 'user-1',
        source: 'telephony',
      });
      // The call and its interaction both point at the new ticket.
      expect(calls[0].ticket_id).toBe('ticket-created-1');
      expect(interactions[0].ticket_id).toBe('ticket-created-1');
    });

    it('T042: an explicit title wins over the generated one', async () => {
      addCallForTicket();

      await createTicketFromTelephonyCall({ callRecordId: 'call-1', title: '  Phone system down  ' });

      expect(createTicketMock.mock.calls[0][0]).toMatchObject({ title: 'Phone system down' });
    });

    it('T044: creating is refused without the ticket create permission', async () => {
      addCallForTicket();
      hasPermissionMock.mockResolvedValue(false);

      const result = await createTicketFromTelephonyCall({ callRecordId: 'call-1' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('permission');
      expect(createTicketMock).not.toHaveBeenCalled();
      expect(calls[0].ticket_id).toBeNull();
    });

    it('T042: a call with no client attribution cannot become a ticket', async () => {
      addCallForTicket({ matched_client_id: null });

      const result = await createTicketFromTelephonyCall({ callRecordId: 'call-1' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('assign');
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it('T042: missing board or status defaults are reported, not guessed', async () => {
      addCallForTicket();
      ticketDefaultsMock.mockResolvedValue({ boardId: null, statusId: null });

      const result = await createTicketFromTelephonyCall({ callRecordId: 'call-1' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('board');
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it('T042: a board with no default priority stops before creating a ticket', async () => {
      addCallForTicket();
      priorityMock.mockResolvedValue(null);

      const result = await createTicketFromTelephonyCall({ callRecordId: 'call-1' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('priority');
      expect(createTicketMock).not.toHaveBeenCalled();
    });
  });

  describe('overview authorization', () => {
    it('filters the log and direct picker by interaction scope and hides the unattributed queue', async () => {
      addCall();
      vi.mocked(resolveNarrowedReadScope).mockImplementation(async (_, { resourceType }) =>
        resourceType === 'interaction' ? { bundleRules: [] } as any : null);
      vi.mocked(applyReadScope).mockImplementation(query => { query.where('interaction_id', 'other'); });
      expect(await getTelephonyOverview()).toMatchObject({ recentCalls: [], unresolvedCalls: [], canReadQueue: false, canResolve: false, canResolveChats: true });
      expect(await listTelephonyLinkableTickets({ callRecordId: 'call-1' })).toMatchObject({ tickets: [] });
      expect(await createTicketFromTelephonyCall({ callRecordId: 'call-1' })).toMatchObject({ success: false });
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it('scopes both the picker and a direct ticket link', async () => {
      addCall();
      vi.mocked(resolveNarrowedReadScope).mockImplementation(async (_, { resourceType }) =>
        resourceType === 'ticket' ? { bundleRules: [] } as any : null);
      vi.mocked(applyReadScope).mockImplementation(query => { query.where('ticket_id', 'ticket-3'); });
      expect(await listTelephonyLinkableTickets({ callRecordId: 'call-1' })).toMatchObject({ tickets: [] });
      expect(await linkTelephonyCallToTicket({ callRecordId: 'call-1', ticketId: 'ticket-1' })).toMatchObject({ success: false });
    });

    it('T044: the call log is refused to a client-portal user', async () => {
      addCall();
      hoisted.state.mockUser = { user_id: 'portal-1', user_type: 'client' };

      const result = await getTelephonyOverview();

      expect(result).toMatchObject({ success: false, error: 'Forbidden', canManage: false });
      expect(result.recentCalls).toEqual([]);
      expect(result.unresolvedCalls).toEqual([]);
    });

    it('T044: the call log is refused without settings or interaction permissions', async () => {
      addCall();
      hasPermissionMock.mockResolvedValue(false);

      const result = await getTelephonyOverview();

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Permission denied/);
      expect(result.recentCalls).toEqual([]);
    });

    it('T044: interaction read alone grants the call log, without config rights', async () => {
      // A dispatcher holds interaction permissions, never system_settings; the
      // operational Calls surface depends on this read path.
      addCall();
      hasPermissionMock.mockImplementation(
        async (_user: unknown, resource: string) => resource === 'interaction',
      );

      const result = await getTelephonyOverview();

      expect(result).toMatchObject({ success: true, available: true, canManage: false, canResolve: false });
      expect(result.recentCalls).toHaveLength(1);
      expect(result.recentCalls[0]).toMatchObject({ matchedClientId: null, candidates: [], ticketId: null });
    });

    it('keeps client summaries read-only without contact access', async () => {
      addCall();
      hasPermissionMock.mockImplementation(async (_user, resource) => resource !== 'contact');
      const overview = await getTelephonyOverview();
      expect(overview.recentCalls[0].matchedClientId).toBe('client-1');
      expect(overview).toMatchObject({ canCreateCallTicket: false, canLinkCallTicket: false });
    });

    it('T044: interaction read without create sees the queue but may not resolve', async () => {
      addCall();
      hasPermissionMock.mockImplementation(
        async (_user: unknown, resource: string, ...rest: unknown[]) =>
          ['interaction', 'contact', 'client'].includes(resource) && rest[0] === 'read',
      );

      const result = await getTelephonyOverview();

      expect(result).toMatchObject({ success: true, canManage: false, canReadQueue: true, canResolve: false });
    });

    it('T016: returns one card per registry entry, each with providerAvailability', async () => {
      addCall();

      const result = await getTelephonyOverview();

      expect(result.available).toBe(true);
      expect(result.providers.map((card) => card.provider)).toEqual(['teams-phone', '3cx', 'yeastar', 'zoom-phone']);
      for (const card of result.providers) {
        expect(card.providerAvailability).toMatchObject({ enabled: true, reason: 'enabled' });
      }
    });

    it('T017: the 3cx card reports tier_required for a solo tenant', async () => {
      addCall();
      providerAvailabilityMock.mockImplementation(async (provider: string) =>
        provider === '3cx'
          ? { enabled: false, reason: 'tier_required', message: 'This telephony provider requires the Pro plan.' }
          : { enabled: true, reason: 'enabled' },
      );

      const result = await getTelephonyOverview();

      const threecx = result.providers.find((card) => card.provider === '3cx');
      expect(threecx?.providerAvailability).toMatchObject({ enabled: false, reason: 'tier_required' });
    });

    it('T044: an unentitled tenant sees the paywall, not the call log', async () => {
      addCall();
      availabilityMock.mockResolvedValue({
        enabled: false,
        reason: 'feature_disabled',
        message: 'Telephony integrations are not enabled for this tenant.',
      } as any);

      const result = await getTelephonyOverview();

      expect(result).toMatchObject({ success: true, available: false, reason: 'feature_disabled' });
      expect(result.recentCalls).toEqual([]);
    });
  });

  describe('manual resolve', () => {
    it('T044: resolving a call requires settings or interaction create permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      const result = await resolveTelephonyCall({ callRecordId: 'call-1', contactId: 'contact-1' });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Permission denied/);
      expect(resolveCallMatchMock).not.toHaveBeenCalled();
    });

    it('T044: a client-portal user may not resolve calls', async () => {
      hoisted.state.mockUser = { user_id: 'portal-1', user_type: 'client' };

      const result = await resolveTelephonyCall({ callRecordId: 'call-1', contactId: 'contact-1' });

      expect(result).toEqual({ success: false, error: 'Forbidden' });
      expect(resolveCallMatchMock).not.toHaveBeenCalled();
    });

    it('T010: interaction create alone cannot reveal a hidden interaction', async () => {
      hasPermissionMock.mockImplementation(
        async (_user: unknown, resource: string, ...rest: unknown[]) =>
          resource === 'interaction' && rest[0] === 'create',
      );

      const result = await resolveTelephonyCall({ callRecordId: 'call-1', contactId: 'contact-1' });

      expect(result.success).toBe(false);
      expect(resolveCallMatchMock).not.toHaveBeenCalled();
    });

    it('T044: resolving is refused when the release feature is disabled', async () => {
      availabilityMock.mockResolvedValue({
        enabled: false,
        reason: 'feature_disabled',
        message: 'Telephony integrations are not enabled for this tenant.',
      } as any);

      const result = await resolveTelephonyCall({ callRecordId: 'call-1', contactId: 'contact-1' });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not enabled/);
      expect(resolveCallMatchMock).not.toHaveBeenCalled();
    });

    it('supplies voicemail defaults only for entitled Zoom calls', async () => {
      addCall({ interaction_id: null });
      await resolveTelephonyCall({ callRecordId: 'call-1', clientId: 'client-1' });
      const [{ getVoicemailTicketDefaults }] = resolveCallMatchMock.mock.calls[0];
      providerAvailabilityMock.mockResolvedValueOnce({ enabled: false });
      expect(await getVoicemailTicketDefaults!('zoom-phone')).toBeNull();
      expect(ticketDefaultsMock).not.toHaveBeenCalled();
      expect(await getVoicemailTicketDefaults!('zoom-phone')).toEqual({
        boardId: 'board-1', statusId: 'status-open', priorityId: 'priority-normal',
      });
    });

    it('T010: an authorized resolve stamps the acting user onto the match', async () => {
      addCall({ interaction_id: null });
      const result = await resolveTelephonyCall({ callRecordId: 'call-1', contactId: 'contact-1' });

      expect(result).toEqual({ success: true, interactionId: 'interaction-new' });
      expect(resolveCallMatchMock).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant-1',
        callRecordId: 'call-1',
        contactId: 'contact-1',
        user: hoisted.state.mockUser,
      }));
    });
  });

  describe('provider activation', () => {
    it('T030: activation is refused when the provider availability is disabled', async () => {
      providerAvailabilityMock.mockResolvedValue({
        enabled: false,
        reason: 'feature_disabled',
        message: 'Telephony integrations are not enabled for this tenant.',
      } as any);

      const result = await setTelephonyProviderEnabled({ provider: 'teams-phone', enabled: true });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not enabled/);
      expect(activateMock).not.toHaveBeenCalled();
    });

    it('T018/T025: enabling 3cx dispatches to activateThreecxProvider and surfaces the generated key', async () => {
      await expect(setTelephonyProviderEnabled({ provider: '3cx', enabled: true }))
        .resolves.toEqual({ success: true, apiKey: 'threecx-key' });
      expect(activateThreecxMock).toHaveBeenCalledWith('tenant-1');
      expect(activateMock).not.toHaveBeenCalled();
    });

    it('T025: enabling 3cx on an existing key returns no key', async () => {
      activateThreecxMock.mockResolvedValueOnce({ provider: '3cx', status: 'active', apiKey: null } as any);
      await expect(setTelephonyProviderEnabled({ provider: '3cx', enabled: true }))
        .resolves.toEqual({ success: true });
    });

    it('T011: enabling yeastar dispatches to activateYeastarProvider, which mints no key', async () => {
      await expect(setTelephonyProviderEnabled({ provider: 'yeastar', enabled: true }))
        .resolves.toEqual({ success: true });
      expect(activateYeastarMock).toHaveBeenCalledWith('tenant-1');
      expect(activateThreecxMock).not.toHaveBeenCalled();
      expect(activateMock).not.toHaveBeenCalled();
    });

    it('T011: disabling yeastar dispatches to deactivateYeastarProvider', async () => {
      await expect(setTelephonyProviderEnabled({ provider: 'yeastar', enabled: false }))
        .resolves.toEqual({ success: true });
      expect(deactivateYeastarMock).toHaveBeenCalledWith('tenant-1');
    });

    it('T019: enabling teams-phone still calls activateTeamsPhoneProvider', async () => {
      await expect(setTelephonyProviderEnabled({ provider: 'teams-phone', enabled: true }))
        .resolves.toEqual({ success: true });
      expect(activateMock).toHaveBeenCalledWith('tenant-1');
      expect(activateThreecxMock).not.toHaveBeenCalled();
    });

    it('T020: enabling 3cx is refused with the availability message when disabled', async () => {
      providerAvailabilityMock.mockImplementation(async (provider: string) =>
        provider === '3cx'
          ? { enabled: false, reason: 'tier_required', message: 'This telephony provider requires the Pro plan.' }
          : { enabled: true, reason: 'enabled' },
      );

      const result = await setTelephonyProviderEnabled({ provider: '3cx', enabled: true });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Pro plan/);
      expect(activateThreecxMock).not.toHaveBeenCalled();
    });

    it('T021: the auto-create-tickets toggle dispatches to the 3cx module only', async () => {
      await expect(setTelephonyAutoCreateTickets({ provider: '3cx', autoCreateTickets: true }))
        .resolves.toEqual({ success: true });
      expect(setThreecxAutoMock).toHaveBeenCalledWith('tenant-1', true);
      expect(autoTicketPolicyMock).not.toHaveBeenCalled();
    });

    it('T030: enabling the provider activates it, disabling deactivates it', async () => {
      await expect(setTelephonyProviderEnabled({ provider: 'teams-phone', enabled: true }))
        .resolves.toEqual({ success: true });
      expect(activateMock).toHaveBeenCalledWith('tenant-1');

      await expect(setTelephonyProviderEnabled({ provider: 'teams-phone', enabled: false }))
        .resolves.toEqual({ success: true });
      expect(deactivateMock).toHaveBeenCalledWith('tenant-1');
    });

    it('T030: activation requires the system settings update permission', async () => {
      hasPermissionMock.mockResolvedValue(false);

      const result = await setTelephonyProviderEnabled({ provider: 'teams-phone', enabled: true });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Permission denied/);
      expect(activateMock).not.toHaveBeenCalled();
    });

    it('T030: a Graph failure while activating is reported, not thrown', async () => {
      activateMock.mockRejectedValueOnce(new Error('Graph said no'));

      const result = await setTelephonyProviderEnabled({ provider: 'teams-phone', enabled: true });

      expect(result).toEqual({ success: false, error: 'Graph said no' });
    });

    it('T030: the auto-ticket policy toggle is permission gated too', async () => {
      await expect(setTelephonyAutoTicketPolicy({ provider: 'teams-phone', autoCreateTickets: true }))
        .resolves.toEqual({ success: true });
      expect(autoTicketPolicyMock).toHaveBeenCalledWith('tenant-1', true);

      hasPermissionMock.mockResolvedValue(false);
      autoTicketPolicyMock.mockClear();

      const denied = await setTelephonyAutoTicketPolicy({ provider: 'teams-phone', autoCreateTickets: true });
      expect(denied.success).toBe(false);
      expect(autoTicketPolicyMock).not.toHaveBeenCalled();
    });
  });

  describe('3CX template download', () => {
    it('T099: returns the rendered XML with an attachment content-disposition', async () => {
      const result = await downloadThreecxTemplate();

      expect(result.success).toBe(true);
      expect(result.filename).toMatch(/^algapsa-3cx-.+\.xml$/);
      expect(result.contentType).toBe('application/xml');
      expect(result.contentDisposition).toContain('attachment');
      expect(result.contentDisposition).toContain(result.filename!);
      expect(result.xml).toContain('AlgaPSA');
    });

    it('T100: refuses a user without canManageTelephony', async () => {
      hasPermissionMock.mockResolvedValue(false);

      const result = await downloadThreecxTemplate();

      expect(result.success).toBe(false);
      expect(renderTemplateMock).not.toHaveBeenCalled();
      expect(stampTemplateMock).not.toHaveBeenCalled();
    });

    it('T101: stamps config.templateVersion with the renderer version', async () => {
      await downloadThreecxTemplate();

      expect(renderTemplateMock).toHaveBeenCalledWith(expect.objectContaining({ templateVersion: 7 }));
      expect(stampTemplateMock).toHaveBeenCalledWith('tenant-1', 7);
    });
  });

  describe('yeastar click-to-call', () => {
    function connectedPbx(extension: string | null): void {
      yeastarConfigMock.mockResolvedValue({
        row: { status: 'active' },
        config: { pbx: { status: 'connected' } },
      } as any);
      yeastarExtensionMock.mockReturnValue(extension);
    }

    it('T009: dialing from a ticket leaves an intent on the Alga user id and dials from their extension', async () => {
      connectedPbx('1000');

      await expect(placeYeastarCall({ phoneNumber: '(555) 123-4567', ticketId: 'ticket-1' }))
        .resolves.toEqual({ success: true });

      // Bare digits, like the 3CX path: a PBX outbound route matches digit
      // patterns, not a leading `+`.
      expect(dialYeastarMock).toHaveBeenCalledWith('tenant-1', { caller: '1000', callee: '15551234567' });
      // Those bare digits come back on the call-end event with no country
      // context, so the number dialled is remembered for the attribution.
      expect(rememberYeastarDialMock).toHaveBeenCalledWith('tenant-1', {
        userId: 'user-1',
        e164: '+15551234567',
      });
      expect(callIntents).toHaveLength(1);
      // provider_user_id is the Alga user id for a PBX provider: that is what
      // the 30012 mapper resolves from the dialing extension, so the call-end
      // event lands back on this ticket.
      expect(callIntents[0]).toMatchObject({
        tenant: 'tenant-1',
        provider: 'yeastar',
        user_id: 'user-1',
        provider_user_id: 'user-1',
        ticket_id: 'ticket-1',
        client_id: 'client-1',
        contact_id: 'contact-1',
        phone_number_e164: '+15551234567',
        status: 'pending',
      });
    });

    it('still dials a number of another client, without filing the call on the ticket', async () => {
      connectedPbx('1000');
      matchCallParty.mockResolvedValueOnce({ status: 'matched', clientId: 'client-2' });
      await expect(placeYeastarCall({ phoneNumber: '+15551234567', ticketId: 'ticket-1' })).resolves.toEqual({ success: true, notFiled: true });
      expect(dialYeastarMock).toHaveBeenCalledTimes(1);
      expect(callIntents).toHaveLength(0);
    });

    it('T009: a dial from a contact page is remembered even though it mints no intent', async () => {
      connectedPbx('1000');

      await expect(placeYeastarCall({ phoneNumber: '(555) 123-4567' })).resolves.toEqual({ success: true });

      expect(callIntents).toHaveLength(0);
      expect(rememberYeastarDialMock).toHaveBeenCalledWith('tenant-1', {
        userId: 'user-1',
        e164: '+15551234567',
      });
    });

    it('T009: a user without the interaction permission is refused before the PBX is touched', async () => {
      connectedPbx('1000');
      hasPermissionMock.mockResolvedValue(false);

      await expect(placeYeastarCall({ phoneNumber: '+15551234567', ticketId: 'ticket-1' }))
        .resolves.toEqual({ success: false, message: 'Permission denied: Cannot create interactions' });

      expect(dialYeastarMock).not.toHaveBeenCalled();
      expect(rememberYeastarDialMock).not.toHaveBeenCalled();
      expect(callIntents).toHaveLength(0);
    });

    it('T009: a user with no mapped extension is refused, and so is a disconnected PBX', async () => {
      connectedPbx(null);

      await expect(placeYeastarCall({ phoneNumber: '+15551234567', ticketId: 'ticket-1' }))
        .resolves.toEqual({ success: false, message: 'Your user is not mapped to a Yeastar extension.' });

      yeastarConfigMock.mockResolvedValue(null);
      await expect(placeYeastarCall({ phoneNumber: '+15551234567', ticketId: 'ticket-1' }))
        .resolves.toEqual({ success: false, message: 'Yeastar is not connected.' });

      expect(dialYeastarMock).not.toHaveBeenCalled();
      expect(callIntents).toHaveLength(0);
    });
  });

  describe('3CX admin mutation failures', () => {
    it('returns the PBX error and logs status, excerpt and capability once at warn/error without secrets', async () => {
      hoisted.logMocks.error.mockClear();
      hoisted.logMocks.warn.mockClear();
      const failure = Object.assign(new Error('PBX GET /Users failed (403): Forbidden'), {
        name: 'ThreecxPbxError',
        status: 403,
        body: 'Forbidden',
        capability: 'users',
      });
      hoisted.syncThreecxMock.mockRejectedValueOnce(failure);

      const result = await syncThreecxExtensions();

      expect(result).toEqual({ success: false, error: 'PBX GET /Users failed (403): Forbidden' });
      // The PBX client owns the primary error line; this action line is warn.
      expect(hoisted.logMocks.error).not.toHaveBeenCalled();
      expect(hoisted.logMocks.warn).toHaveBeenCalledTimes(1);
      const [, fields] = hoisted.logMocks.warn.mock.calls[0];
      expect(fields).toMatchObject({
        tenantId: 'tenant-1',
        actionId: 'syncThreecxExtensions',
        status: 403,
        bodyExcerpt: 'Forbidden',
        capability: 'users',
      });
    });

    it('logs a non-PBX failure as the primary error line', async () => {
      hoisted.logMocks.error.mockClear();
      hoisted.syncThreecxMock.mockRejectedValueOnce(new Error('db exploded'));

      const result = await syncThreecxExtensions();

      expect(result).toEqual({ success: false, error: 'db exploded' });
      expect(hoisted.logMocks.error).toHaveBeenCalledTimes(1);
    });
  });
});
