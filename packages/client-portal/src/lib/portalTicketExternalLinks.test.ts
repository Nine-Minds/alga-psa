import { beforeEach, describe, expect, it, vi } from 'vitest';
import knex from 'knex';
import { loadPortalTicketExternalLinks } from './portalTicketExternalLinks';

const policy = vi.hoisted(() => ({ allowed: true }));
vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({ canSearchTicketOrigins: async () => policy.allowed }));
beforeEach(() => { policy.allowed = true; });
const viewer = { user_id: 'viewer' } as any;

// Compile real tenant-scoped SQL without opening a connection.
describe('portal external identity projection', () => {
  it('loads only public links for the authorized ticket and retains explicitly URL-less identities', async () => {
    const db = knex({ client: 'pg' });
    const queries: Array<{ sql: string; bindings: readonly unknown[] }> = [];
    vi.spyOn(db.client, 'runner').mockImplementation(((builder: any) => ({ run: async () => {
      const query = builder.toSQL();
      queries.push(query);
      if (query.sql.includes('external_entity_links')) return [
        { system: 'psa_import', external_id: '10421', realm: 'mspmanager', url: null },
        { system: 'generic', external_id: 'missing-destination', url: null },
        { system: 'psa_import', external_id: 'unsafe', url: 'javascript:alert(1)' },
        { system: 'github', external_id: '42', realm: 'example/repo', url: null },
      ];
      return [];
    } })) as any);
    try {
      expect(await loadPortalTicketExternalLinks(db as never, 'tenant-1', 'ticket-1', viewer)).toEqual([
        { label: 'Previous PSA · 10421', url: null, labelKey: 'externalLinks.previousPsa', externalId: '10421' },
        { label: 'GitHub · 42', url: 'https://github.com/example/repo/issues/42' },
      ]);
      expect(queries[0].sql).toContain('"tenant" = ?');
      expect(queries[0].sql).toContain('"ticket_id" = ?');
      expect(queries[0].sql).toContain('"entity_id" = ?');
      expect(queries[0].sql).toContain('"portal_visible" = ?');
      expect(queries[0].bindings).toEqual(['tenant-1', 'ticket-1', 'ticket-1', 'ticket', true]);
      expect(queries[1].bindings).toEqual(['tenant-1']);
    } finally { await db.destroy(); }
  });
});

it('names the site only for shared links that differ by nothing else', async () => {
  const db = knex({ client: 'pg' });
  vi.spyOn(db.client, 'runner').mockImplementation(((builder: any) => ({ run: async () =>
    builder.toSQL().sql.includes('external_entity_links') ? [
      { system: 'github', external_id: '42', realm: 'acme/one', url: null },
      { system: 'github', external_id: '42', realm: 'acme/two', url: null },
      { system: 'github', external_id: '7', realm: 'acme/one', url: null },
      { system: 'psa_import', external_id: '42', realm: 'mspmanager', url: null },
      { system: 'psa_import', external_id: '42', realm: 'halopsa', url: null },
      { system: 'generic', external_id: 'case', realm: 'internal-a', url: 'https://example.com/1' },
      { system: 'generic', external_id: 'case', realm: 'internal-a', url: 'https://example.com/2' },
      // Stored without a site: the URL names it, so the first two are one record and the third is not.
      { system: 'github', external_id: '9', realm: null, url: 'https://github.com/acme/one/issues/9' },
      { system: 'github', external_id: '9', realm: 'acme/one', url: null },
      { system: 'github', external_id: '8', realm: null, url: 'https://github.com/acme/one/issues/8' },
      { system: 'github', external_id: '8', realm: 'acme/two', url: null },
      // Not shown to the customer (unsafe URL), so it must not make its twin name a site.
      { system: 'generic', external_id: 'solo', realm: 'internal-a', url: 'https://example.com/3' },
      { system: 'generic', external_id: 'solo', realm: 'internal-b', url: 'javascript:alert(1)' },
    ] : [] })) as any);
  try {
    const links = await loadPortalTicketExternalLinks(db as never, 'tenant-1', 'ticket-1', viewer);
    expect(links.map((link) => link.label)).toEqual([
      'GitHub · acme/one/42', 'GitHub · acme/two/42', 'GitHub · 7',
      'Previous PSA · mspmanager/42', 'Previous PSA · halopsa/42',
      'External Reference · case', 'External Reference · case',
      'GitHub · 9', 'GitHub · 9', 'GitHub · acme/one/8', 'GitHub · acme/two/8', 'External Reference · solo',
    ]);
    expect(links.map((link) => link.externalId).filter(Boolean)).toEqual(['mspmanager/42', 'halopsa/42']);
  } finally { await db.destroy(); }
});

it('withholds raw and derived identities, including translated labels and URLs, when the ID is denied', async () => {
  policy.allowed = false;
  const db = knex({ client: 'pg' });
  const runner = vi.spyOn(db.client, 'runner');
  try {
    expect(await loadPortalTicketExternalLinks(db as never, 'tenant-1', 'ticket-1', viewer)).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  } finally { await db.destroy(); }
});
