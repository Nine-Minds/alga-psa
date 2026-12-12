import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';
const state = vi.hoisted(() => ({ searchOrigins: true, db: null as any }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => state.searchOrigins }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (input: unknown) => fn({ user_id: 'user', user_type: 'internal' }, { tenant: 'tenant-a' }, input) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', async importOriginal => ({ ...await importOriginal<any>(),
  createTenantKnex: async () => ({ knex: state.db }), withTransaction: async (_: unknown, fn: any) => fn(state.db) }));
vi.mock('@alga-psa/authorization/ticketReadAuthorization', () => ({
  createTicketReadScope: async () => ({
    tenant: 'tenant-a',
    subject: { tenant: 'tenant-a', userId: 'user', userType: 'internal' },
    rules: [],
    contactVisibility: undefined,
    selectedBoardIds: undefined,
    requestCache: {},
  }),
  hasTicketReadFieldRedactions: () => false,
  narrowTicketQueryToReadable: async (_trx: unknown, _scope: unknown, query: any) =>
    query.where('t.client_id', 'allowed-client'),
}));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/ticketRecordAuthorization')>();
  return {
    ...actual,
    createTicketKernelRecordDecider: () => ({
      prepareContext: async () => ({}),
      evaluateRow: async ({ row }: { row: { client_id?: string | null } }) => ({
        allowed: row.client_id === 'allowed-client',
        redactedFields: [],
      }),
    }),
  };
});
import { findTicketByNumberAction, searchEligibleChildTicketsAction } from './ticketBundleActions';
let fixture: ReturnType<typeof itilSqliteKnex>;
const board = '11111111-1111-4111-8111-111111111111';
beforeEach(async () => {
  state.searchOrigins = true;
  fixture = itilSqliteKnex(); state.db = fixture.db;
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, board_id text, status_id text, master_ticket_id text, entered_at text, assigned_to text, entered_by text, assigned_team_id text, contact_name_id text, billing_profile_id text, attributes text);
    CREATE TABLE statuses (tenant text, status_id text, is_closed boolean);
    CREATE TABLE clients (tenant text, client_id text, client_name text);
    CREATE TABLE external_entity_links (tenant text, link_id text, entity_type text, entity_id text, ticket_id text, relationship text, external_id text);`);
  for (const id of ['allowed', 'denied', 'foreign']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('statuses').insert({ tenant, status_id: id, is_closed: false });
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: id, title: 'Imported', client_id: id === 'denied' ? 'other-client' : 'allowed-client', board_id: board, status_id: id });
    await fixture.db('external_entity_links').insert({ tenant, link_id: id, entity_type: 'ticket', entity_id: id, ticket_id: id, relationship: 'origin', external_id: '10421' });
  }
});
afterEach(async () => fixture.close());
it('finds the old number without widening the tenant, board, or authorized ticket scope', async () => {
  expect(await searchEligibleChildTicketsAction({ boardId: board, searchQuery: '10421' })).toMatchObject([{ ticket_id: 'allowed' }]);
  expect(await searchEligibleChildTicketsAction({ boardId: '22222222-2222-4222-8222-222222222222', searchQuery: '10421' })).toEqual([]);
});

it('resolves an exact old number through the same authorization scope as suggestions', async () => {
  expect(await findTicketByNumberAction({ ticketNumber: '10421' })).toMatchObject({ ticket_id: 'allowed' });
  expect(await findTicketByNumberAction({ ticketNumber: 'ALLOWED' })).toMatchObject({ ticket_id: 'allowed' });
  expect(await findTicketByNumberAction({ ticketNumber: 'denied' })).toBeNull();
  expect(await findTicketByNumberAction({ ticketNumber: 'foreign' })).toBeNull();
  expect(await findTicketByNumberAction({ ticketNumber: '104' })).toBeNull();
  expect(await findTicketByNumberAction({ ticketNumber: '%' })).toBeNull();
});

it('rejects ambiguous source accounts and native/source collisions instead of choosing a ticket', async () => {
  await fixture.db('tickets').insert({ tenant: 'tenant-a', ticket_id: 'second', ticket_number: '10421', title: 'Another', client_id: 'allowed-client' });
  expect(await findTicketByNumberAction({ ticketNumber: '10421' })).toMatchObject({ messageKey: 'features/tickets:errors.bundle.ambiguousNumber' });
  await fixture.db('tickets').where('ticket_id', 'second').update({ ticket_number: 'NEW-2' });
  await fixture.db('external_entity_links').insert({ tenant: 'tenant-a', link_id: 'second', entity_type: 'ticket', entity_id: 'second', ticket_id: 'second', relationship: 'origin', external_id: '10421' });
  expect(await findTicketByNumberAction({ ticketNumber: '10421' })).toMatchObject({ messageKey: 'features/tickets:errors.bundle.ambiguousNumber' });
});

it('ignores non-origin links and duplicate links to the same ticket', async () => {
  await fixture.db('external_entity_links').insert([
    { tenant: 'tenant-a', link_id: 'duplicate', entity_type: 'ticket', entity_id: 'allowed', ticket_id: 'allowed', relationship: 'origin', external_id: '10421' },
    { tenant: 'tenant-a', link_id: 'related', entity_type: 'ticket', entity_id: 'allowed', ticket_id: 'allowed', relationship: 'related', external_id: 'unrelated' },
  ]);
  expect(await findTicketByNumberAction({ ticketNumber: '10421' })).toMatchObject({ ticket_id: 'allowed' });
  expect(await findTicketByNumberAction({ ticketNumber: 'unrelated' })).toBeNull();
});

it('does not find hidden origin identifiers through exact lookup or suggestions', async () => {
  state.searchOrigins = false;
  expect(await findTicketByNumberAction({ ticketNumber: '10421' })).toBeNull();
  expect(await searchEligibleChildTicketsAction({ boardId: board, searchQuery: '10421' })).toEqual([]);
  expect(await findTicketByNumberAction({ ticketNumber: 'allowed' })).toMatchObject({ ticket_id: 'allowed' });
});
