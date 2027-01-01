import knex from 'knex';
import { expect, it, vi } from 'vitest';
import { applySlaMetricsFilters, querySlaComplianceRate } from '@alga-psa/shared/lib/sla/slaMetricsQueries';

it('includes the final calendar day without rounding an exact timestamp', () => {
  const conn = knex({ client: 'pg' });
  const day = applySlaMetricsFilters(conn('tickets as t'), { dateTo: '2026-09-30' }).toSQL();
  expect(day.sql).toContain('"entered_at" < ?');
  expect(day.bindings).toContain('2026-10-01');
  const instant = applySlaMetricsFilters(conn('tickets as t'), { dateTo: '2026-09-30T23:59:59.999Z' }).toSQL();
  expect(instant.sql).toContain('"entered_at" < ?');
  expect(instant.bindings).toContain('2026-09-30T23:59:59.999Z');
});

it('uses the dashboard caller’s scoped handle and retains client/board filters', async () => {
  const query: any = {};
  const conn = knex({ client: 'pg' });
  query.whereRaw = vi.fn(() => query);
  query.select = vi.fn(() => query);
  query.first = vi.fn(async () => ({ total: 1, response_met: 1, resolution_breached: 1 }));
  const scoped = { table: vi.fn(() => query) } as any;
  // An unscoped connection cannot be used here: every read must start from the supplied handle.
  const result = await querySlaComplianceRate(conn, 'tenant-a', { clientId: '44444444-4444-4444-8444-444444444444', boardIds: ['33333333-3333-4333-8333-333333333333'] }, scoped);
  expect(scoped.table).toHaveBeenCalledWith('tickets as t');
  expect(query.whereRaw.mock.calls[0][1]).toEqual(expect.arrayContaining([
    't.client_id', '44444444-4444-4444-8444-444444444444',
    't.board_id', '33333333-3333-4333-8333-333333333333',
  ]));
  expect(result).toMatchObject({ totalTickets: 1, responseMetCount: 1, resolutionBreachedCount: 1 });
});
