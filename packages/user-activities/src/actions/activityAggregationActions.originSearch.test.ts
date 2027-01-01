import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';
const state = vi.hoisted(() => ({ db: null as any, searchOrigins: true, viewer: null as any }));
vi.mock('@alga-psa/db', async () => ({ tenantDb: (await import('../../../db/src/lib/tenantDb')).tenantDb,
  createTenantKnex: async () => ({ knex: state.db, tenant: 'tenant-a' }),
  withTransaction: async (_: unknown, fn: any) => fn(state.db),
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, hasPermission: async () => true }));
vi.mock('@alga-psa/core', () => ({ isFeatureFlagEnabled: async () => false }));
vi.mock('@alga-psa/scheduling/actions/scheduleActivityCore', () => ({
  getScheduleActivityEntriesForUser: async () => [],
  getAdHocActivityEntriesForUser: async () => [],
}));
vi.mock('@alga-psa/authorization/ticketReadAuthorization', () => ({
  createTicketReadScope: async () => ({}),
  narrowTicketQueryToReadable: async () => undefined,
}));
vi.mock('@alga-psa/user-activities/server/workflow-tasks', () => ({ fetchWorkflowTaskActivities: async () => [] }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async (_db: any, _tenant: string, viewer: any) => {
  state.viewer = viewer; return state.searchOrigins;
} }));
import { fetchTicketActivities } from './activityAggregationActions';
let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  fixture = itilSqliteKnex(); state.db = fixture.db; state.searchOrigins = true;
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, contact_name_id text, status_id text, priority_id text, assigned_to text, board_id text);
    CREATE TABLE ticket_resources (tenant text, ticket_id text, assigned_to text, additional_user_id text);
    CREATE TABLE boards (tenant text, board_id text, board_name text);
    CREATE TABLE clients (tenant text, client_id text, client_name text);
    CREATE TABLE contacts (tenant text, contact_name_id text, full_name text);
    CREATE TABLE statuses (tenant text, status_id text, name text, is_closed boolean);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, color text);
    CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text, entity_type text, relationship text, external_id text);`);
  for (const id of ['allowed', 'unassigned', 'foreign', 'related']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Imported history', assigned_to: id === 'unassigned' ? 'someone-else' : 'tech' });
    await fixture.db('external_entity_links').insert({ tenant, link_id: id, ticket_id: id, entity_id: id, entity_type: 'ticket', relationship: id === 'related' ? 'related' : 'origin', external_id: 'OLD-42' });
  }
});
afterEach(async () => fixture.close());
it.each(['search', 'ticketNumber'])('finds origin numbers with %s while preserving tenant and assignment filters', async field => {
  expect((await fetchTicketActivities('tech', 'tenant-a', { [field]: 'OLD-42' })).map(row => row.id)).toEqual(['allowed']);
});
it('uses the actual viewer for redaction when viewing another technician', async () => {
  state.searchOrigins = false;
  const viewer = { user_id: 'supervisor', user_type: 'internal' };
  expect(await fetchTicketActivities('tech', 'tenant-a', { search: 'OLD-42' }, viewer)).toEqual([]);
  expect(state.viewer).toEqual(viewer);
  expect((await fetchTicketActivities('tech', 'tenant-a', { ticketNumber: 'NEW-allowed' }, viewer)).map(row => row.id)).toEqual(['allowed']);
});
