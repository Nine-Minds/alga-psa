import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';
const state = vi.hoisted(() => ({ db: null as any, searchOrigins: true, allowed: true }));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: state.db }) }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ tenant: 'tenant-a', user_id: 'viewer', user_type: 'internal' }) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => state.allowed }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => state.searchOrigins }));
vi.mock('@alga-psa/authorization/ticketScopeAuthorization', () => ({ createTicketReadScope: async () => ({ apply: (query: any) => query.where('client_id', 'allowed-client') }) }));
import { searchEntitiesForMention } from '../../../../../ee/server/src/lib/chat-actions/searchEntitiesForMention';
let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  fixture = itilSqliteKnex(); state.db = fixture.db; state.searchOrigins = true; state.allowed = true;
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, status_id text);
    CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text, entity_type text, relationship text, external_id text);`);
  for (const id of ['allowed', 'denied', 'foreign', 'related']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Printer issue', client_id: id === 'denied' ? 'other-client' : 'allowed-client' });
    await fixture.db('external_entity_links').insert({ tenant, link_id: id, ticket_id: id, entity_id: id, entity_type: 'ticket', relationship: id === 'related' ? 'related' : 'origin', external_id: 'OLD-42' });
  }
});
afterEach(async () => fixture.close());
it('finds source numbers and word combinations within readable tickets in the tenant', async () => {
  expect((await searchEntitiesForMention('OLD-42 printer')).ticket?.map(row => row.id)).toEqual(['allowed']);
  expect((await searchEntitiesForMention('OLD-42 unmatched')).ticket).toBeUndefined();
});
it('does not search hidden origins, and keeps native number matching', async () => {
  state.searchOrigins = false;
  expect((await searchEntitiesForMention('OLD-42')).ticket).toBeUndefined();
  expect((await searchEntitiesForMention('NEW-allowed')).ticket?.map(row => row.id)).toEqual(['allowed']);
});
it('requires ticket read permission', async () => {
  state.allowed = false;
  expect((await searchEntitiesForMention('OLD-42')).ticket).toBeUndefined();
});
