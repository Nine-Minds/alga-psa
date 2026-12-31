import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ searchOrigins: true, db: null as any, ticketQuery: null as any }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => state.searchOrigins }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (options: unknown) => fn(
  { user_id: 'tech' }, { tenant: 'tenant-a' }, options,
) }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: state.db }) }));
vi.mock('@alga-psa/authorization/kernel', () => ({ RequestLocalAuthorizationCache: class {} }));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({ isResolverGovernedUser: async () => true }));
vi.mock('@alga-psa/authorization/operationScope', () => ({ resolveClosedFields: async () => [] }));
vi.mock('../src/lib/ticketReadNarrowing', () => ({ narrowTicketsToReadable: async (_db: any, _tenant: string, _user: any, query: any, alias: string) => {
  query.where(`${alias}.client_id`, 'allowed-client');
  if (alias === 't') {
    // Capture the actual picker branch after authorization, before the unrelated
    // task/interaction UNION. Execute its filters below with the SQLite fixture.
    state.ticketQuery = query.clone().clearSelect().select('t.ticket_id');
    throw new Error('ticket branch captured');
  }
} }));
vi.mock('@alga-psa/shared/models/scheduleEntry', () => ({ default: {} }));
vi.mock('@alga-psa/db/models/user', () => ({ default: {} }));
vi.mock('@alga-psa/reference-data/actions/status-actions/workItemStatusFilter', () => ({}));
vi.mock('@alga-psa/core', () => ({ effectiveServiceIdSql: () => 'NULL', effectiveServiceSourceSql: () => 'NULL' }));
import { searchPickerWorkItems } from '../src/actions/workItemActions';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  state.searchOrigins = true;
  fixture = itilSqliteKnex(); state.db = fixture.db;
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query,
    sql: query.sql.replace(/\bilike\b/gi, 'like').replace(/array_agg/gi, 'group_concat'),
  });
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, status_id text, assigned_to text, master_ticket_id text);
    CREATE TABLE ticket_resources (tenant text, ticket_id text, additional_user_id text);
    CREATE TABLE clients (tenant text, client_id text);
    CREATE TABLE statuses (tenant text, status_id text, is_closed boolean);
    CREATE TABLE users (tenant text, user_id text);
    CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text, entity_type text, relationship text, external_id text);`);
  await fixture.db('clients').insert([{ tenant: 'tenant-a', client_id: 'allowed-client' }, { tenant: 'tenant-a', client_id: 'denied-client' }, { tenant: 'tenant-b', client_id: 'allowed-client' }]);
  for (const id of ['one', 'two', 'denied', 'foreign', 'closed']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('statuses').insert({ tenant, status_id: id, is_closed: id === 'closed' });
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Imported', client_id: id === 'denied' ? 'denied-client' : 'allowed-client', status_id: id });
    await fixture.db('external_entity_links').insert({ tenant, link_id: id, ticket_id: id, entity_id: id, entity_type: 'ticket', relationship: 'origin', external_id: 'OLD-42' });
  }
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

async function search(options: Record<string, unknown>) {
  await expect(searchPickerWorkItems(options)).rejects.toThrow('ticket branch captured');
  return (await state.ticketQuery).map((row: any) => row.ticket_id);
}

it('finds all authorized source-number matches without bypassing tenant or status filters', async () => {
  expect(await search({ searchTerm: 'OLD-42' })).toEqual(['one', 'two']);
  expect(await search({ searchTerm: 'OLD-42', statusFilter: 'all_closed' })).toEqual(['closed']);
  expect(await search({ searchTerm: 'missing' })).toEqual([]);
});

it('preserves native number, title and client filtering', async () => {
  expect(await search({ searchTerm: 'NEW-one' })).toEqual(['one']);
  expect(await search({ searchTerm: 'Imported' })).toEqual(['one', 'two']);
  expect(await search({ searchTerm: 'OLD-42', clientId: 'denied-client' })).toEqual([]);
});

it('does not match a field-redacted source number', async () => {
  state.searchOrigins = false;
  expect(await search({ searchTerm: 'OLD-42' })).toEqual([]);
  expect(await search({ searchTerm: 'NEW-one' })).toEqual(['one']);
});
