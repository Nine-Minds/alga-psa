/**
 * Render-time item locations are limited to the quote's own client (card 0222c1b4, F2 follow-up): a line whose
 * stored location_id belongs to another client renders as "no location" and the foreign name and address never
 * reach the view model that the PDF and the previews are built from.
 */
import { describe, expect, it, vi } from 'vitest';

const TENANT = '22222222-2222-4222-8222-222222222222';
const CLIENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CLIENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOC_A = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const LOC_B = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';

const locationRows = vi.hoisted(() => [
  { tenant: '22222222-2222-4222-8222-222222222222', location_id: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1', client_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', location_name: 'Alpha HQ', address_line1: '1 Alpha Way', city: 'Alphaville', country_code: 'US' },
  { tenant: '22222222-2222-4222-8222-222222222222', location_id: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', client_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', location_name: 'Bravo Secret Site', address_line1: '9 Bravo Plaza', city: 'Bravotown', country_code: 'US' },
]);

// A just-enough query builder: client_locations is served from `locationRows` honouring where/whereIn and column
// aliases; every other table is empty.
vi.mock('@alga-psa/db', () => {
  const builder = (table: string) => {
    const predicates: Array<(row: any) => boolean> = [];
    let columns: string[] = [];
    const rows = () => (table === 'client_locations' ? locationRows : []);
    const run = () =>
      rows()
        .filter((row) => predicates.every((predicate) => predicate(row)))
        .map((row) =>
          columns.length === 0
            ? { ...row }
            : Object.fromEntries(
                columns.map((column) => {
                  const [source, alias] = column.split(' as ');
                  return [alias ?? source, (row as any)[source]];
                })
              )
        );
    const query: any = {
      select: (...cols: any[]) => { columns = cols.flat().filter((c) => typeof c === 'string'); return query; },
      where: (a: any, b?: any) => {
        if (typeof a === 'string') predicates.push((row) => row[a] === b);
        else predicates.push((row) => Object.entries(a).every(([k, v]) => row[k] === v));
        return query;
      },
      whereIn: (column: string, values: any[]) => { predicates.push((row) => values.includes(row[column])); return query; },
      orderBy: () => query,
      orderByRaw: () => query,
      first: async () => run()[0],
      then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
    };
    return query;
  };
  return {
    tenantDb: () => ({ table: builder, tenantJoin: (q: any) => q }),
  };
});

vi.mock('../../src/models/quote', () => ({ default: { getById: vi.fn() } }));
vi.mock('../../src/lib/adapters/tenantPartyAdapter', () => ({ fetchTenantParty: vi.fn(async () => null) }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientDocumentLogoUrl: vi.fn(async () => null) }));

import { mapLoadedQuoteToViewModel } from '../../src/lib/adapters/quoteAdapters';

const line = (id: string, locationId: string | null) => ({
  tenant: TENANT,
  quote_item_id: id,
  quote_id: 'q1',
  description: `Line ${id}`,
  quantity: 1,
  unit_price: 1000,
  total_price: 1000,
  net_amount: 1000,
  tax_amount: 0,
  display_order: id === 'i1' ? 0 : 1,
  location_id: locationId,
});

const knex: any = { raw: (value: string) => value, schema: { hasTable: async () => false } };

const render = (clientId: string | null) =>
  mapLoadedQuoteToViewModel(
    knex,
    TENANT,
    {
      tenant: TENANT,
      quote_id: 'q1',
      quote_number: 'Q-1',
      title: 'Scoped',
      client_id: clientId,
      currency_code: 'USD',
      quote_items: [line('i1', LOC_A), line('i2', LOC_B)],
    } as any,
    { acceptance: null }
  );

describe('render-time item locations are limited to the quote client', () => {
  it('shows the client\'s own address and never leaks another client\'s location name or address', async () => {
    const viewModel: any = await render(CLIENT_A);
    const serialized = JSON.stringify(viewModel);

    expect(serialized).toContain('1 Alpha Way');
    expect(serialized).not.toContain('Bravo Secret Site');
    expect(serialized).not.toContain('9 Bravo Plaza');
    expect(serialized).not.toContain('Bravotown');

    const own = viewModel.line_items.find((item: any) => item.quote_item_id === 'i1');
    const foreign = viewModel.line_items.find((item: any) => item.quote_item_id === 'i2');
    expect(own.location?.location_name).toBe('Alpha HQ');
    expect(foreign.location ?? null).toBeNull();
    const unassigned = (viewModel.groups_by_location ?? []).find((group: any) => group.location_id === null);
    expect(unassigned?.items.map((item: any) => item.quote_item_id)).toContain('i2');
  });

  it('resolves no locations for a quote without a client', async () => {
    const serialized = JSON.stringify(await render(null));
    expect(serialized).not.toContain('Alpha HQ');
    expect(serialized).not.toContain('Bravo Secret Site');
  });
});
