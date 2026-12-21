import { expect, it } from 'vitest';
import knexFactory from 'knex';
import { callClient, joinCallClient, loadMergedClients } from '../callClients';

type Client = { client_id: string; merged_into_client_id: string | null; is_inactive: boolean | null };
const client = (client_id: string, merged_into_client_id: string | null = null, is_inactive: boolean | null = Boolean(merged_into_client_id)) =>
  ({ client_id, merged_into_client_id, is_inactive });
const load = (clients: Client[]) => loadMergedClients({ table: () => {
  let rows = clients;
  const query = {
    whereNotNull: () => { rows = rows.filter(row => row.merged_into_client_id); return query; },
    whereIn: (_column: string, ids: string[]) => { rows = rows.filter(row => ids.includes(row.client_id)); return query; },
    select: async () => rows,
  };
  return query;
} } as any);

it('maps every merged client to the active end of its chain', async () => {
  expect([...await load([client('a', 'b'), client('b', 'c'), client('c', null, null)])]).toEqual([['a', 'c'], ['b', 'c']]);
  expect([...await load([client('c')])]).toEqual([]);
});

it('leaves out cycles, archived or missing ends, and reactivated sources', async () => {
  expect((await load([client('a', 'b'), client('b', 'a')])).size).toBe(0);
  expect((await load([client('a', 'b'), client('b', null, true)])).size).toBe(0);
  expect((await load([client('a', 'gone')])).size).toBe(0);
  expect((await load([client('a', 'b', false), client('b')])).size).toBe(0);
});

it('uses the contact of an unnamed call only while its interaction agrees', () => {
  const merged = new Map([['old', 'new']]);
  expect(callClient({ matched_client_id: 'old' }, merged)).toBe('new');
  expect(callClient({ matched_client_id: 'a', contact_client_id: 'b', interaction_client_id: 'b' }, merged)).toBe('a');
  expect(callClient({ matched_client_id: null, contact_client_id: 'a', interaction_client_id: 'a' }, merged)).toBe('a');
  expect(callClient({ matched_client_id: null, contact_client_id: 'a', interaction_client_id: 'b' }, merged)).toBeNull();
  expect(callClient({ matched_client_id: null }, merged)).toBeNull();
});

it('binds one mapping per merged client', () => {
  const knex = knexFactory({ client: 'pg' });
  const expression = joinCallClient(knex('calls as c'), 'c', new Map([['a', 'x'], ['b', 'x']]));
  expect(expression.bindings).toEqual(['a', 'x', 'b', 'x']);
  expect(expression.sql.match(/\?/g)).toHaveLength(4);
  expect(joinCallClient(knex('calls as c'), 'c', new Map()).bindings).toEqual([]);
});
