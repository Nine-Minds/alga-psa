import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketService } from '../../../lib/api/services/TicketService';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const readable = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../../lib/api/controllers/authorizationKernel', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  createPredicateGuard: vi.fn(async () => ({ readable })),
}));

describe('T277: REST ticket category filters across boards', () => {
  const tenant = randomUUID(), foreignTenant = randomUUID();
  const standard = randomUUID(), childStandard = randomUUID();
  let fixture: ReturnType<typeof itilSqliteKnex>;
  let service: TicketService;
  const context = { tenant, userId: randomUUID(), user: { user_type: 'internal' } } as any;

  beforeEach(async () => {
    readable.mockReset().mockReturnValue(true);
    fixture = itilSqliteKnex();
    fixture.sqlite.exec(`
      CREATE TABLE categories (tenant text, category_id text, standard_category_id text);
      CREATE TABLE itil_category_remap (tenant text, old_category_id text, standard_category_id text);
      CREATE TABLE tickets (tenant text, ticket_id text, title text, board_id text,
        category_id text, subcategory_id text, status_id text, entered_by text,
        assigned_to text, client_id text, assigned_team_id text);
    `);
    await fixture.db('categories').insert([
      { tenant, category_id: 'parent-a', standard_category_id: standard },
      { tenant, category_id: 'parent-b', standard_category_id: standard },
      { tenant, category_id: 'child-a', standard_category_id: childStandard },
      { tenant, category_id: 'child-b', standard_category_id: childStandard },
      { tenant, category_id: 'custom', standard_category_id: null },
      { tenant: foreignTenant, category_id: 'foreign-parent', standard_category_id: standard },
      { tenant: foreignTenant, category_id: 'foreign-child', standard_category_id: childStandard },
    ]);
    await fixture.db('itil_category_remap').insert([
      { tenant, old_category_id: 'old-parent', standard_category_id: standard },
      { tenant, old_category_id: 'old-child', standard_category_id: childStandard },
      { tenant: foreignTenant, old_category_id: 'foreign-old-parent', standard_category_id: standard },
      { tenant: foreignTenant, old_category_id: 'foreign-old-child', standard_category_id: childStandard },
    ]);
    await fixture.db('tickets').insert([
      { tenant, ticket_id: 'a', title: 'A', board_id: 'board-a', category_id: 'parent-a', subcategory_id: 'child-a' },
      { tenant, ticket_id: 'b', title: 'B', board_id: 'board-b', category_id: 'parent-b', subcategory_id: 'child-b' },
      { tenant, ticket_id: 'custom', title: 'Custom', board_id: 'board-custom', category_id: 'custom', subcategory_id: 'custom' },
      { tenant, ticket_id: 'empty', title: 'Empty', board_id: 'board-b', category_id: null, subcategory_id: null },
      // An outer tenant predicate must exclude even a ticket that reuses the selected ids.
      { tenant: foreignTenant, ticket_id: 'foreign', title: 'Foreign', board_id: 'board-a', category_id: 'parent-a', subcategory_id: 'child-a' },
      // Neither side of the standard-identity lookup may borrow another tenant's row.
      { tenant, ticket_id: 'malformed', title: 'Malformed', board_id: 'board-b', category_id: 'foreign-parent', subcategory_id: 'foreign-child' },
    ]);
    service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
  });
  afterEach(async () => fixture.close());

  const list = (filters: Record<string, string>, page = 1) => service.list({
    filters, page, limit: 1, fields: ['ticket_id'], sort: 'title', order: 'asc',
  }, context);

  it.each([
    ['category_id', 'parent-a'], ['category_id', 'parent-b'], ['category_id', 'old-parent'],
    ['subcategory_id', 'child-a'], ['subcategory_id', 'child-b'], ['subcategory_id', 'old-child'],
  ])('matches both boards and counts beyond the page for %s=%s', async (key, value) => {
    const first = await list({ [key]: value });
    const second = await list({ [key]: value }, 2);
    expect(first.data.map(ticket => ticket.ticket_id)).toEqual(['a']);
    expect(second.data.map(ticket => ticket.ticket_id)).toEqual(['b']);
    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
  });

  it.each(['category_id', 'subcategory_id'])('keeps custom %s exact and ignores foreign identities', async key => {
    expect(await list({ [key]: 'custom' })).toMatchObject({ data: [{ ticket_id: 'custom' }], total: 1 });
    for (const value of key === 'category_id' ? ['foreign-old-parent', 'missing-parent'] : ['foreign-old-child', 'missing-child']) {
      expect(await list({ [key]: value })).toEqual({ data: [], total: 0 });
    }
    // A foreign live category cannot expand to this tenant's copies (only the malformed exact id).
    const foreign = key === 'category_id' ? 'foreign-parent' : 'foreign-child';
    expect(await list({ [key]: foreign })).toMatchObject({ data: [{ ticket_id: 'malformed' }], total: 1 });
  });

  it('combines category/subcategory matching with the board scope on results and totals', async () => {
    expect(await list({ category_id: 'parent-a', subcategory_id: 'child-a', board_id: 'board-b' }))
      .toMatchObject({ data: [{ ticket_id: 'b' }], total: 1 });
    expect(await list({ category_id: 'custom', subcategory_id: 'child-a' }))
      .toEqual({ data: [], total: 0 });
  });

  it.each(['category_id', 'subcategory_id'])('keeps unreadable %s from probing results or counts', async key => {
    readable.mockReturnValue(false);
    expect(await list({ [key]: key === 'category_id' ? 'parent-a' : 'child-a' }))
      .toEqual({ data: [], total: 0 });
  });
});
