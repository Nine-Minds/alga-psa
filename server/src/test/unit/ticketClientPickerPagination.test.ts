import { expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { searchClientsForPicker } from '@alga-psa/shared/ticketClients/clientPicker';

const rows = [
  { client_id: 'a', client_name: 'A denied', is_inactive: false },
  { client_id: 'b', client_name: 'B denied', is_inactive: false },
  { client_id: 'c', client_name: 'C visible', is_inactive: false },
  { client_id: 'd', client_name: 'D visible', is_inactive: false },
  { client_id: 'e', client_name: 'E visible', is_inactive: false },
  { client_id: 'f', client_name: 'F excluded', is_inactive: false },
  { client_id: 'x', client_name: 'X inactive', is_inactive: true },
];

function pickerQuery(
  matches = rows, columns: string[] = [], size = Infinity, start = 0,
) {
  const query = {
    where: (field: string, value: unknown) => {
      matches = matches.filter(row => Reflect.get(row, field.slice(2)) === value);
      return query;
    },
    whereIn: (_field: string, ids: string[]) => {
      matches = matches.filter(row => ids.includes(row.client_id));
      return query;
    },
    whereNotIn: (_field: string, ids: string[]) => {
      matches = matches.filter(row => !ids.includes(row.client_id));
      return query;
    },
    orderBy: () => query,
    orderByRaw: () => query,
    select: (...selected: string[]) => { columns = selected; return query; },
    clone: () => pickerQuery(matches, columns, size, start),
    count: () => ({ first: async () => ({ count: String(matches.length) }) }),
    limit: (limit: number) => { size = limit; return query; },
    offset: (offset: number) => { start = offset; return query; },
    then: (resolve: (result: unknown) => unknown) => Promise.resolve(
      matches.slice(start, start + size).map(row => Object.fromEntries(columns.map(column => {
        const field = column.slice(2);
        return [field, Reflect.get(row, field)];
      }))),
    ).then(resolve),
  };
  return query;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => pickerQuery() }),
  withTransaction: async (_db: unknown, work: (trx: unknown) => unknown) => work({}),
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrlsBatch: () => { throw new Error('Ticket picker must not load logos'); },
}));

it('applies record decisions to scoped matches before reading metadata for the requested page', async () => {
  const filterClientIds = vi.fn(async (ids: string[]) => new Set(ids.filter(id => !['a', 'b'].includes(id))));
  const options = {
    narrowQuery: (query: Knex.QueryBuilder) => { query.whereNotIn('c.client_id', ['f']); },
    filterClientIds,
    includeLogos: false,
  };
  const read = (page: number) => searchClientsForPicker({} as Knex, 'tenant', { user_id: 'user' }, { pageSize: 2, page }, options);
  const pages = [await read(0), await read(1), await read(2)];
  expect(filterClientIds.mock.calls.map(([ids]) => ids)).toEqual(Array(3).fill(['a', 'b', 'c', 'd', 'e']));
  expect(pages.map(({ clients }) => clients.map(({ client_id }) => client_id))).toEqual([['c', 'd'], ['e'], []]);
  expect(pages.map(({ total }) => total)).toEqual([3, 3, 3]);
  expect(JSON.stringify(pages)).not.toMatch(/denied|excluded|X inactive/i);
});
