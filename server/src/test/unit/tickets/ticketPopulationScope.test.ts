import knex from 'knex';
import { beforeEach, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { resolveTicketPopulationScope, TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';

const { readScope, applySql, narrow } = vi.hoisted(() => ({
  readScope: vi.fn(),
  applySql: vi.fn(),
  narrow: vi.fn(async (_db: Knex, _scope: unknown, query: Knex.QueryBuilder) => {
    query.whereIn('t.ticket_id', ['readable']);
  }),
}));

vi.mock('@alga-psa/authorization/ticketReadAuthorization', () => ({
  createTicketReadScope: readScope,
  applyTicketReadSql: applySql,
  narrowTicketQueryToReadable: narrow,
}));
vi.mock('@alga-psa/authorization/clientReadScope', () => ({
  resolveClientReadScope: async () => ({
    narrowed: true,
    apply: (query: Knex.QueryBuilder) => query.where('t.client_id', 'allowed-client'),
  }),
}));

const db = knex({ client: 'pg' });
const tenant = '00000000-0000-4000-8000-000000000001';
const user = { tenant, user_id: 'reader' } as IUserWithRoles;

beforeEach(() => {
  vi.clearAllMocks();
  readScope.mockResolvedValue({ rules: [], requestCache: {} });
  applySql.mockReturnValue({ supported: false, reason: 'Unsupported row predicate' });
});

it('reuses readable IDs from the tenant- and client-scoped fallback for safe row-only policies', async () => {
  const scope = await resolveTicketPopulationScope(db, tenant, user, 'client');
  const sql = scope.apply(db('tickets as t').where('t.tenant', tenant)).count('*').toSQL();
  expect(narrow).toHaveBeenCalledTimes(1);
  expect(sql.sql).toContain('"t"."ticket_id" in (select "t"."ticket_id"');
  expect(sql.bindings).toEqual([tenant, tenant, 'allowed-client', 'readable']);
});

it('refuses a field-redacted population before compiling or falling back', async () => {
  readScope.mockResolvedValue({ rules: [{ redactedFields: ['tickets.assignee_name'] }] });
  await expect(resolveTicketPopulationScope(db, tenant, user, 'client')).rejects.toBeInstanceOf(TicketPopulationPermissionError);
  expect(applySql).not.toHaveBeenCalled();
  expect(narrow).not.toHaveBeenCalled();
});
