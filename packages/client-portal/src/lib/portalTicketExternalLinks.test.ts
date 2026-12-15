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

it('withholds raw and derived identities, including translated labels and URLs, when the ID is denied', async () => {
  policy.allowed = false;
  const db = knex({ client: 'pg' });
  const runner = vi.spyOn(db.client, 'runner');
  try {
    expect(await loadPortalTicketExternalLinks(db as never, 'tenant-1', 'ticket-1', viewer)).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  } finally { await db.destroy(); }
});
