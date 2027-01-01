import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ searchOrigins: true, readTickets: true, db: null as any, visibility: {} as any }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => state.searchOrigins }));
vi.mock('@alga-psa/authorization/portal/visibility.server', () => ({ getClientContactVisibilityContext: async () => state.visibility }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => state.readTickets, withAuth: (fn: any) => () => fn(
  { user_id: 'portal-user', user_type: 'client', contact_id: 'contact' }, { tenant: 'tenant-a' },
) }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(),
  createTenantKnex: async () => ({ knex: state.db }), withTransaction: async (_: unknown, fn: any) => fn(state.db),
}));
vi.mock('../../services/availabilityService', () => ({
  getPortalBookingConfig: async () => ({ hideContractServices: true, defaultServiceId: null, showServiceRates: false }),
  getServicesForPublicBooking: async () => [],
}));
vi.mock('@alga-psa/email', () => ({}));
vi.mock('@alga-psa/event-bus/publishers', () => ({}));
vi.mock('@alga-psa/workflow-streams', () => ({}));
vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({}));
vi.mock('@alga-psa/msp-composition/scheduling/appointmentApprovers', () => ({}));
vi.mock('@alga-psa/core', () => ({}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({}));
import { getAvailableServicesAndTickets } from './appointmentRequestActions';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  state.searchOrigins = true; state.readTickets = true;
  state.visibility = { contactId: 'contact', clientId: 'client', effectiveTicketScope: 'client', visibleBoardIds: null };
  fixture = itilSqliteKnex(); state.db = fixture.db;
  fixture.sqlite.exec(`CREATE TABLE contacts (tenant text, contact_name_id text, client_id text);
    CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, entered_at text, closed_at text, board_id text, contact_name_id text, billing_profile_id text, attributes text, is_closed boolean);
    CREATE TABLE external_entity_links (tenant text, ticket_id text, entity_id text, entity_type text, relationship text, external_id text, portal_visible boolean);`);
  await fixture.db('contacts').insert({ tenant: 'tenant-a', contact_name_id: 'contact', client_id: 'client' });
  for (const id of ['one', 'two', 'other-client', 'foreign', 'closed']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: id, board_id: 'visible', contact_name_id: 'contact',
      client_id: id === 'other-client' ? 'other' : 'client', closed_at: id === 'closed' ? '2026-01-01' : null });
    await fixture.db('external_entity_links').insert({ tenant, ticket_id: id, entity_id: id, entity_type: 'ticket', relationship: 'origin', external_id: 'OLD-42', portal_visible: true });
  }
  for (const [external_id, overrides] of [
    ['private', { portal_visible: false }], ['related', { relationship: 'related' }],
    ['wrong-entity', { entity_id: 'two' }], ['cross-tenant', { tenant: 'tenant-b' }],
  ] as const) {
    await fixture.db('external_entity_links').insert({ tenant: 'tenant-a', ticket_id: 'one', entity_id: 'one',
      entity_type: 'ticket', relationship: 'origin', external_id, portal_visible: true, ...overrides });
  }
});
afterEach(async () => fixture.close());

it('returns only public origin numbers on authorized open tickets, keeping ambiguous matches selectable by ID', async () => {
  const result = await getAvailableServicesAndTickets();
  expect(result.success).toBe(true);
  expect(result.data?.tickets).toEqual([
    { ticket_id: 'one', ticket_number: 'NEW-one', title: 'one', source_ticket_numbers: ['OLD-42'] },
    { ticket_id: 'two', ticket_number: 'NEW-two', title: 'two', source_ticket_numbers: ['OLD-42'] },
  ]);
});

it('keeps tickets with no origin and handles clients with no tickets', async () => {
  await fixture.db('external_entity_links').delete();
  expect((await getAvailableServicesAndTickets()).data?.tickets.every(ticket => ticket.source_ticket_numbers.length === 0)).toBe(true);
  await fixture.db('tickets').delete();
  expect((await getAvailableServicesAndTickets()).data?.tickets).toEqual([]);
});

it('does not send hidden source identifiers to the browser picker', async () => {
  state.searchOrigins = false;
  const result = await getAvailableServicesAndTickets();
  expect(result.success).toBe(true);
  expect(result.data?.tickets).toHaveLength(2);
  expect(result.data?.tickets.every(ticket => ticket.source_ticket_numbers.length === 0)).toBe(true);
});

it('filters board, contact and profile scope before the result limit and origin lookup', async () => {
  state.visibility = { ...state.visibility, effectiveTicketScope: 'contact', visibleBoardIds: ['visible'],
    grantedTicketProfileIds: ['granted'] };
  await fixture.db('tickets').where({ ticket_id: 'two' }).update({ contact_name_id: 'another', billing_profile_id: 'granted' });
  for (let i = 0; i < 55; i++) {
    const ticket_id = `hidden-${i}`;
    await fixture.db('tickets').insert({ tenant: 'tenant-a', ticket_id, client_id: 'client',
      ticket_number: ticket_id, title: 'hidden', entered_at: '2030-01-01',
      board_id: i % 2 ? 'hidden' : 'visible', contact_name_id: 'another', billing_profile_id: 'denied' });
    await fixture.db('external_entity_links').insert({ tenant: 'tenant-a', ticket_id, entity_id: ticket_id,
      entity_type: 'ticket', relationship: 'origin', external_id: 'SECRET', portal_visible: true });
  }
  const result = await getAvailableServicesAndTickets();
  expect(result.success).toBe(true);
  expect(result.data?.tickets.map(row => row.ticket_id)).toEqual(['one', 'two']);
  expect(JSON.stringify(result)).not.toContain('SECRET');
  state.visibility.grantedTicketProfileIds = [];
  expect((await getAvailableServicesAndTickets()).data?.tickets.map(row => row.ticket_id)).toEqual(['one']);
});

it('withholds ticket choices when ticket read permission is denied', async () => {
  state.readTickets = false;
  const result = await getAvailableServicesAndTickets();
  expect(result.success).toBe(true);
  expect(result.data?.tickets).toEqual([]);
});
