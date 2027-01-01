import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ db: null as any, allowed: true }));
const canSearch = vi.hoisted(() => vi.fn(async () => state.allowed));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: state.db }),
}));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: canSearch }));
// This fixture has no authorization tables; record narrowing is proved in
// teamsActionRecordAuthorization.integration.test.ts.
vi.mock('@alga-psa/authorization/ticketReadAuthorization', () => ({
  createTicketReadScope: vi.fn(async () => ({})),
  narrowTicketQueryToReadable: vi.fn(async () => undefined),
}));
import { searchTeamsTickets } from '@alga-psa/ee-microsoft-teams/lib/teams/teamsPsaData';

let fixture: ReturnType<typeof itilSqliteKnex>;
const viewer = { user_id: 'viewer', user_type: 'internal' } as any;
const search = (query = 'OLD-42', includeClosed = false, limit = 5) => searchTeamsTickets({
  tenantId: 'tenant-a', user: viewer, query, includeClosed, limit,
});
beforeEach(async () => {
  fixture = itilSqliteKnex(); state.db = fixture.db; state.allowed = true;
  canSearch.mockClear();
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (connection: unknown, query: any) =>
    execute(connection, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  fixture.sqlite.function('CONCAT', { varargs: true }, (...args) => args.join(''));
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text,
    assigned_to text, client_id text, contact_name_id text, status_id text, priority_id text, entered_at text);
    CREATE TABLE clients (tenant text, client_id text, client_name text);
    CREATE TABLE contacts (tenant text, contact_name_id text, full_name text);
    CREATE TABLE statuses (tenant text, status_id text, name text, is_closed boolean);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text);
    CREATE TABLE users (tenant text, user_id text, first_name text, last_name text);
    CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text,
      entity_type text, relationship text, external_id text, portal_visible boolean);`);
  await fixture.db('statuses').insert({ tenant: 'tenant-a', status_id: 'closed', name: 'Closed', is_closed: true });
  for (const id of ['valid', 'private', 'reference', 'comment', 'foreign', 'foreign-link', 'closed']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Printer',
      status_id: id === 'closed' ? 'closed' : null,
      entered_at: id === 'valid' ? '2024-01-01' : '2024-02-01' });
    await fixture.db('external_entity_links').insert({ tenant: id === 'foreign-link' ? 'tenant-b' : tenant,
      link_id: id, ticket_id: id, entity_id: id, entity_type: id === 'comment' ? 'comment' : 'ticket',
      relationship: id === 'reference' ? 'reference' : 'origin', external_id: 'OLD-42', portal_visible: id !== 'private' });
  }
});
afterEach(async () => fixture.close());

it('matches only visible ticket origins in the tenant before applying the result limit', async () => {
  // Multiple origins must not duplicate the ticket or consume the result limit.
  await fixture.db('external_entity_links').insert({ tenant: 'tenant-a', link_id: 'second',
    ticket_id: 'valid', entity_id: 'valid', entity_type: 'ticket', relationship: 'origin',
    external_id: 'OLD-42', portal_visible: true });
  expect((await search(undefined, false, 1)).map(row => row.ticket_id)).toEqual(['valid']);
  expect((await search()).map(row => row.ticket_id)).toEqual(['valid']);
  expect(canSearch).toHaveBeenCalledWith(fixture.db, 'tenant-a', viewer);
});

it('keeps the open-ticket filter and allows explicit closed-ticket searches', async () => {
  expect((await search(undefined, true)).map(row => row.ticket_id)).toEqual(['closed', 'valid']);
});

it('does not reveal origin matches when field policy hides source numbers', async () => {
  state.allowed = false;
  expect(await search()).toEqual([]);
  expect((await search('NEW-valid')).map(row => row.ticket_id)).toEqual(['valid']);
  expect(await search('Printer')).toHaveLength(5);
});
