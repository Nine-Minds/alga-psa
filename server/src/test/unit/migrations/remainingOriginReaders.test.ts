import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ db: null as any, allowed: true, userType: 'internal' }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: state.db }),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'viewer', user_type: state.userType }, { tenant: 'tenant-a' }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => state.allowed }));
import { listSimulationTicketOptions } from '@alga-psa/authorization/bundles/simulationTickets';
import { getEmailLogs } from '@alga-psa/email/actions/emailLogActions';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  fixture = itilSqliteKnex(); state.db = fixture.db; state.allowed = true; state.userType = 'internal';
  const execute = (fixture.db.client as any)._query;
  const portable = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  (fixture.db.client as any)._query = portable;
  (fixture.db.client.constructor as any).prototype._query = portable;
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, updated_at text);
    CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text,
      entity_type text, relationship text, external_id text, portal_visible boolean);
    CREATE TABLE email_sending_logs (tenant text, id integer, entity_id text, entity_type text,
      message_id text, provider_message_id text, rfc_message_id text, provider_id text, provider_type text,
      from_address text, to_addresses text, cc_addresses text, bcc_addresses text, subject text,
      status text, error_message text, metadata text, sent_at text, delivered_at text, opened_at text,
      clicked_at text, contact_id text, notification_subtype_id text, thread_id text, comment_id text,
      reply_token_hash text, reply_token_suffix text, created_at text, updated_at text);`);
  let logId = 0;
  for (const id of ['valid', 'private', 'reference', 'comment', 'foreign', 'foreign-link']) {
    const tenant = id === 'foreign' ? 'tenant-b' : 'tenant-a';
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Printer', updated_at: '2024-01-01' });
    await fixture.db('external_entity_links').insert({ tenant: id === 'foreign-link' ? 'tenant-b' : tenant,
      link_id: id, ticket_id: id, entity_id: id, entity_type: id === 'comment' ? 'comment' : 'ticket',
      relationship: id === 'reference' ? 'reference' : 'origin', external_id: 'OLD-42', portal_visible: id !== 'private' });
    await fixture.db('email_sending_logs').insert({ tenant, id: ++logId, entity_id: id, entity_type: 'ticket', sent_at: '2024-01-01' });
  }
});
afterEach(async () => fixture.close());

it('both administrative pickers find only tenant ticket origins with a visible source number', async () => {
  const options = await listSimulationTicketOptions(fixture.db, 'tenant-a', 'OLD-42', { user_id: 'viewer' });
  expect(options).toEqual([{ id: 'valid', label: 'NEW-valid — Printer' }]);
  expect((await getEmailLogs({ ticketNumber: 'OLD-42' })).data.map(row => row.entity_id)).toEqual(['valid']);
});
it('does not disclose a source number through query membership when field policy hides it', async () => {
  state.allowed = false;
  expect(await listSimulationTicketOptions(fixture.db, 'tenant-a', 'OLD-42', { user_id: 'viewer' })).toEqual([]);
  expect((await getEmailLogs({ ticketNumber: 'OLD-42' })).data).toEqual([]);
  expect(await listSimulationTicketOptions(fixture.db, 'tenant-a', 'NEW-valid', { user_id: 'viewer' })).toHaveLength(1);
  expect((await getEmailLogs({ ticketNumber: 'NEW-valid' })).data).toHaveLength(1);
});
it('defaults to no origin lookup without a viewer and denies portal access to email logs', async () => {
  expect(await listSimulationTicketOptions(fixture.db, 'tenant-a', 'OLD-42')).toEqual([]);
  state.userType = 'client';
  await expect(getEmailLogs({ ticketNumber: 'OLD-42' })).rejects.toThrow();
});
