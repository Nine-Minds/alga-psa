import knex from 'knex';
import { expect, it, vi } from 'vitest';
import { applySlaMetricsFilters, querySlaComplianceRate } from '@alga-psa/shared/lib/sla/slaMetricsQueries';

it('includes the final calendar day without rounding an exact timestamp', () => {
  const conn = knex({ client: 'pg' });
  const day = applySlaMetricsFilters(conn('tickets as t'), { dateTo: '2026-09-30' }).toSQL();
  expect(day.sql).toContain('"entered_at" < ?');
  expect(day.bindings).toContain('2026-10-01');
  const instant = applySlaMetricsFilters(conn('tickets as t'), { dateTo: '2026-09-30T23:59:59.999Z' }).toSQL();
  expect(instant.sql).toContain('"entered_at" <= ?');
  expect(instant.bindings).toContain('2026-09-30T23:59:59.999Z');
});

it('uses the dashboard caller’s scoped handle and retains client/board filters', async () => {
  const query: any = {};
  query.whereNotNull = vi.fn(() => query);
  query.where = vi.fn(() => query);
  query.whereIn = vi.fn(() => query);
  query.select = vi.fn(async () => [{ sla_response_met: true, sla_resolution_met: false }]);
  const scoped = { table: vi.fn(() => query) } as any;
  // An unscoped connection cannot be used here: every read must start from the supplied handle.
  const result = await querySlaComplianceRate({} as any, 'tenant-a', { clientId: 'client-a', boardIds: ['visible-board'] }, scoped);
  expect(scoped.table).toHaveBeenCalledWith('tickets as t');
  expect(query.where).toHaveBeenCalledWith('t.client_id', 'client-a');
  expect(query.whereIn).toHaveBeenCalledWith('t.board_id', ['visible-board']);
  expect(result).toMatchObject({ totalTickets: 1, responseMetCount: 1, resolutionBreachedCount: 1 });
});
