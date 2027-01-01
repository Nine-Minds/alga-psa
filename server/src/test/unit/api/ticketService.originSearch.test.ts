import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketService } from '@/lib/api/services/TicketService';
import { buildPredicateGuard } from '@/lib/api/controllers/authorizationKernel';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ redactions: [] as string[] }));
vi.mock('@/lib/api/controllers/authorizationKernel', async importOriginal => {
  const actual = await importOriginal<any>();
  return { ...actual, createPredicateGuard: vi.fn(async () => actual.buildPredicateGuard('ticket', state.redactions)) };
});
let fixture: ReturnType<typeof itilSqliteKnex>;
let service: TicketService;
const context = { tenant: 'tenant-a', userId: 'user', user: { user_type: 'internal' } } as any;
beforeEach(async () => {
  state.redactions = [];
  fixture = itilSqliteKnex();
  // SQLite LIKE is case-insensitive; the production query remains PostgreSQL ILIKE.
  const execute = (fixture.db.client as any)._query;
  (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
  fixture.sqlite.exec(`
    CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text, client_id text, contact_name_id text, status_id text, entered_at text);
    CREATE TABLE clients (tenant text, client_id text, client_name text);
    CREATE TABLE contacts (tenant text, contact_name_id text, full_name text);
    CREATE TABLE statuses (tenant text, status_id text, name text, is_closed boolean);
    CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text, entity_type text, relationship text, system text, realm text, external_id text, portal_visible boolean);
  `);
  await fixture.db('statuses').insert({ tenant: context.tenant, status_id: 'open', name: 'Open', is_closed: false });
  for (const id of ['public', 'private', 'foreign-link', 'comment-link', 'reference', 'foreign-ticket']) {
    const tenant = id === 'foreign-ticket' ? 'tenant-b' : context.tenant;
    await fixture.db('tickets').insert({ tenant, ticket_id: id, ticket_number: `NEW-${id}`, title: 'Imported ticket', status_id: 'open', entered_at: '2024-01-01' });
    await fixture.db('external_entity_links').insert({
      tenant: id === 'foreign-link' ? 'tenant-b' : tenant, link_id: id, ticket_id: id, entity_id: id,
      entity_type: id === 'comment-link' ? 'comment' : 'ticket', relationship: id === 'reference' ? 'reference' : 'origin',
      system: 'psa_import', realm: id === 'public' ? 'halo' : 'autotask', external_id: '10421', portal_visible: id !== 'private',
    });
  }
  service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
  vi.spyOn(service as any, 'resolveClientTicketVisibility').mockResolvedValue(null);
});
afterEach(async () => fixture.close());

const filtered = async (publicOnly = false, filters: Record<string, string> = { search: '10421' }) => {
  const query = fixture.db('tickets as t').where('t.tenant', context.tenant).select('t.ticket_id');
  (service as any).applyTicketFilters(query, filters, fixture.db, context.tenant, buildPredicateGuard('ticket', state.redactions), publicOnly);
  return (await query).map(row => row.ticket_id).sort();
};
it('REST list search matches only ticket origins in the tenant and respects portal visibility', async () => {
  expect(await filtered()).toEqual(['private', 'public']);
  expect(await filtered(true)).toEqual(['public']);
});
it('explicit search matches source numbers while preserving requested search fields', async () => {
  const search = (fields?: string[]) => service.search({ query: '10421', fields, include_closed: true } as any, context);
  expect((await search()).map(row => row.ticket_id).sort()).toEqual(['private', 'public']);
  expect(await search(['title'])).toEqual([]);
  vi.spyOn(service as any, 'resolveClientTicketVisibility').mockResolvedValue({});
  vi.spyOn(service as any, 'applyClientTicketScope').mockImplementation((query: any) => query.where('t.ticket_id', 'public'));
  expect((await search()).map(row => row.ticket_id)).toEqual(['public']);
});
it.each(['ticket_number', 'external_links', 'external_links.external_id', 'external_entity_links', 'external_entity_links.external_id'])(
  'does not search retained identifiers hidden by %s', async hidden => {
    state.redactions = [hidden];
    expect(await filtered()).toEqual([]);
    expect(await service.search({ query: '10421', include_closed: true } as any, context)).toEqual([]);
  },
);

describe('external link list filters', () => {
  const byLink = (filters: Record<string, string>) => filtered(false, filters);

  it('narrows by site on the same link row', async () => {
    expect(await byLink({ external_system: 'psa_import', external_id: '10421' })).toEqual(['private', 'public', 'reference']);
    expect(await byLink({ external_id: '10421', external_realm: 'halo' })).toEqual(['public']);
    expect(await byLink({ external_realm: 'autotask' })).toEqual(['private', 'reference']);
    await fixture.db('external_entity_links').insert({
      tenant: context.tenant, link_id: 'public-2', ticket_id: 'public', entity_id: 'public', entity_type: 'ticket',
      relationship: 'reference', system: 'jira', realm: 'acme.atlassian.net', external_id: 'OPS-1', portal_visible: false,
    });
    expect(await byLink({ external_id: '10421', external_realm: 'acme.atlassian.net' })).toEqual([]);
  });

  it.each([
    ['external_entity_links.realm', { external_realm: 'halo' }],
    ['external_links.realm', { external_id: '10421', external_realm: 'halo' }],
    ['external_entity_links.system', { external_system: 'psa_import' }],
    ['external_entity_links.external_id', { external_id: '10421' }],
    // The lookup and the link list withhold every link once any of its fields is hidden.
    ['external_entity_links.external_id', { external_system: 'psa_import' }],
    ['external_entity_links.external_status', { external_id: '10421' }],
    ['external_entity_links.link_id', { external_system: 'psa_import' }],
    ['external_links', { external_id: '10421' }],
  ])('matches nothing when %s is hidden from the caller', async (hidden, filters) => {
    expect(await byLink(filters as Record<string, string>)).not.toEqual([]);
    state.redactions = [hidden];
    expect(await byLink(filters as Record<string, string>)).toEqual([]);
  });

  it('keeps filtering by link when only unrelated fields are hidden', async () => {
    state.redactions = ['comments.note', 'tickets.title'];
    expect(await byLink({ external_system: 'psa_import', external_id: '10421' })).toEqual(['private', 'public', 'reference']);
  });
});
