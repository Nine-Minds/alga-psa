import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TICKET_ORIGINS } from '@alga-psa/types';

let currentUser: any;

const hasPermissionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();

import { getTicketById } from './ticketActions';

vi.mock('@alga-psa/authorization/bundles/service', async original => ({
  ...await original<typeof import('@alga-psa/authorization/bundles/service')>(),
  loadAuthorizationEvaluationSnapshot: async () => ({
    roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [], rules: [],
  }),
}));

vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({
  resolveSeatAssigneeAudience: vi.fn(async () => null),
  restrictToSeatAudience: vi.fn((query: unknown) => query),
  assertActorMayAssign: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
  getCurrentUser: vi.fn(async () => null),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    unscoped: (table: string) => conn(table),
    tenantJoin: (builder: any, table: string) => builder.leftJoin(table),
  }),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('../models/ticket', () => ({
  default: class Ticket {},
}));

vi.mock('@alga-psa/auth/actions', () => ({
  getTicketAttributes: vi.fn(),
}));

vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({
  deleteEntityTags: vi.fn(),
}));

vi.mock('@alga-psa/validation', () => ({
  validateData: (value: unknown) => value,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: () => ({
    publish: vi.fn(),
  }),
}));

vi.mock('@alga-psa/event-bus/events', () => ({
  TicketCreatedEvent: class {},
  TicketUpdatedEvent: class {},
  TicketClosedEvent: class {},
  TicketResponseStateChangedEvent: class {},
}));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {},
}));

vi.mock('@alga-psa/shared/services/tickets/ticketModelEventPublisher', () => ({
  TicketModelEventPublisher: class {},
}));

vi.mock('../lib/adapters/TicketModelAnalyticsTracker', () => ({
  TicketModelAnalyticsTracker: class {},
}));

vi.mock('@alga-psa/tickets/lib/itilUtils', () => ({
  calculateItilPriority: vi.fn(),
}));

vi.mock('../lib/workflowTicketTransitionEvents', () => ({
  buildTicketTransitionWorkflowEvents: vi.fn(() => []),
}));

vi.mock('../lib/workflowTicketCommunicationEvents', () => ({
  buildTicketCommunicationWorkflowEvents: vi.fn(() => []),
}));

vi.mock('@alga-psa/shared/services/tickets/ticketSlaStageEvents', () => ({
  buildTicketResolutionSlaStageCompletionEvent: vi.fn(() => null),
  buildTicketResolutionSlaStageEnteredEvent: vi.fn(() => null),
}));

function makeTicketQueryResult(overrides: Record<string, unknown> = {}) {
  return {
    ticket_id: 'ticket-1',
    ticket_number: 'T-1001',
    title: 'Ticket Title',
    url: null,
    board_id: 'board-1',
    client_id: 'client-1',
    contact_name_id: null,
    status_id: 'status-1',
    category_id: null,
    subcategory_id: null,
    entered_by: 'creator-1',
    updated_by: null,
    closed_by: null,
    assigned_to: null,
    entered_at: '2026-02-09T00:00:00.000Z',
    updated_at: '2026-02-09T00:00:00.000Z',
    closed_at: null,
    attributes: {},
    status_name: 'Open',
    is_closed: false,
    board_name: 'Service Board',
    assigned_to_first_name: null,
    assigned_to_last_name: null,
    contact_name: null,
    client_name: 'Client A',
    source: null,
    email_metadata: null,
    entered_by_user_type: 'internal',
    ...overrides,
  };
}

function buildTrx(params: {
  ticket: Record<string, unknown> | undefined;
  additionalAgents?: unknown[];
  availableAgents?: unknown[];
}) {
  return ((table: string) => {
    if (table === 'tickets as t') {
      return {
        select: vi.fn().mockReturnThis(),
        leftJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(params.ticket),
      };
    }

    if (table === 'ticket_resources') {
      // Chainable + awaitable builder: supports the legacy `await trx(...).where(...)`
      // shape and the newer `.where().whereIn().whereNotNull().select()` chain.
      const rows = params.additionalAgents ?? [];
      const builder: any = {
        where: vi.fn(() => builder),
        whereIn: vi.fn(() => builder),
        whereNotNull: vi.fn(() => builder),
        select: vi.fn(async () => rows),
        then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
      };
      return builder;
    }

    if (table === 'users') {
      // Chainable + awaitable: the agent directory is `.select(...).where(...).orderBy(...)`; the
      // authorization subject lookup awaits `.where(...).select(...)`.
      const rows = params.availableAgents ?? [];
      const builder: any = {
        select: vi.fn(() => builder),
        where: vi.fn(() => builder),
        orderBy: vi.fn().mockResolvedValue(rows),
        then: (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject),
      };
      return builder;
    }

    if (table === 'user_roles' || table === 'team_members' || table === 'user_client_portfolios') {
      // Authorization subject lookups (no roles, teams or stored portfolio); `tenantDb` pre-applies `.where({ tenant })`.
      const builder: any = {
        where: () => builder,
        orderBy: () => builder,
        select: async () => [],
      };
      return builder;
    }

    throw new Error(`Unexpected table: ${table}`);
  }) as any;
}

describe('getTicketById ticket origin derivation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      user_id: 'internal-user-1',
      user_type: 'internal',
      tenant: 'tenant-1',
    };
    createTenantKnexMock.mockResolvedValue({ knex: { any: true } });
    hasPermissionMock.mockResolvedValue(true);
  });

  it('T030: response includes normalized ticket_origin for internal ticket', async () => {
    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(buildTrx({ ticket: makeTicketQueryResult({ source: 'web_app' }) }))
    );

    const ticket = await getTicketById('ticket-1');

    expect(ticket.ticket_origin).toBe(TICKET_ORIGINS.INTERNAL);
  });

  it('T032: response includes normalized ticket_origin for inbound_email ticket', async () => {
    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(buildTrx({
          ticket: makeTicketQueryResult({
            email_metadata: { messageId: 'm-1' },
            source: 'web_app',
          }),
        }))
    );

    const ticket = await getTicketById('ticket-1');

    expect(ticket.ticket_origin).toBe(TICKET_ORIGINS.INBOUND_EMAIL);
  });

  it('T031: response includes normalized ticket_origin for client_portal ticket', async () => {
    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(buildTrx({
          ticket: makeTicketQueryResult({
            source: null,
            entered_by_user_type: 'client',
          }),
        }))
    );

    const ticket = await getTicketById('ticket-1');

    expect(ticket.ticket_origin).toBe(TICKET_ORIGINS.CLIENT_PORTAL);
  });

  it('T033: response includes normalized ticket_origin for api ticket', async () => {
    withTransactionMock.mockImplementation(
      async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(buildTrx({
          ticket: makeTicketQueryResult({
            ticket_origin: 'api',
            source: 'web_app',
          }),
        }))
    );

    const ticket = await getTicketById('ticket-1');

    expect(ticket.ticket_origin).toBe(TICKET_ORIGINS.API);
  });
});
