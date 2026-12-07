import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ db: null as any, origins: true, ticketRead: true, documentRead: true, userType: 'internal' }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'reader', user_type: state.userType }, { tenant: 'tenant-a' }, ...args),
  hasPermission: async () => state.documentRead,
  checkMultiplePermissions: vi.fn(),
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(),
  createTenantKnex: async () => ({ knex: state.db }),
  withTransaction: async (_: unknown, fn: any) => fn(state.db),
}));
vi.mock('@shared/lib/documentAssociationTargetAuthorization', () => ({
  assertAuthorizedAssociationTarget: vi.fn(),
  applyAssociationTargetSearchScope: async (query: any) => {
    query.where('t.client_id', 'allowed-client');
    return state.ticketRead;
  },
}));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => state.origins }));
import { searchDocumentAssociationEntities } from '../src/actions/documentActions';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  Object.assign(state, { origins: true, ticketRead: true, documentRead: true, userType: 'internal' });
  fixture = itilSqliteKnex(); state.db = fixture.db;
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, updated_at text);
    CREATE TABLE clients (tenant text, client_id text, client_name text);
    CREATE TABLE external_entity_links (tenant text, link_id text, entity_type text, entity_id text, ticket_id text, relationship text, external_id text, portal_visible boolean);`);
  for (const id of ['allowed', 'denied', 'foreign']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await state.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Imported', client_id: id === 'denied' ? 'other-client' : 'allowed-client' });
    await state.db('external_entity_links').insert({ tenant, link_id: id, entity_type: 'ticket', entity_id: id, ticket_id: id, relationship: 'origin', external_id: 'OLD-10421', portal_visible: false });
  }
});
afterEach(async () => fixture.close());

it('finds an old number within the authorized tenant/ticket scope and counts each ticket once', async () => {
  await state.db('external_entity_links').insert({ tenant: 'tenant-a', link_id: 'duplicate', entity_type: 'ticket', entity_id: 'allowed', ticket_id: 'allowed', relationship: 'origin', external_id: 'OLD-10421' });
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421', 1, 1)).toMatchObject({ total: 1, options: [{ value: 'allowed' }] });
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421', 2, 1)).toEqual({ total: 1, options: [] });
  expect(await searchDocumentAssociationEntities('ticket', 'NEW-allowed')).toMatchObject({ total: 1, options: [{ value: 'allowed' }] });
});

it('does not reveal redacted origin identifiers through result membership or counts', async () => {
  state.origins = false;
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421')).toEqual({ options: [], total: 0 });
  expect(await searchDocumentAssociationEntities('ticket', 'NEW-allowed')).toMatchObject({ total: 1 });
});

it.each(['ticketRead', 'documentRead'] as const)('requires %s permission', async permission => {
  state[permission] = false;
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421')).toEqual({ options: [], total: 0 });
});

it('only matches portal-visible origins for client readers', async () => {
  state.userType = 'client';
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421')).toEqual({ options: [], total: 0 });
  await state.db('external_entity_links').where({ tenant: 'tenant-a', ticket_id: 'allowed' }).update({ portal_visible: true });
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421')).toMatchObject({ total: 1, options: [{ value: 'allowed' }] });
});

it('ignores related links and foreign-tenant links pointing at a local ticket', async () => {
  await state.db('external_entity_links').where({ tenant: 'tenant-a' }).update({ relationship: 'related' });
  await state.db('external_entity_links').where({ tenant: 'tenant-b' }).update({ ticket_id: 'allowed', entity_id: 'allowed' });
  expect(await searchDocumentAssociationEntities('ticket', 'OLD-10421')).toEqual({ options: [], total: 0 });
});
