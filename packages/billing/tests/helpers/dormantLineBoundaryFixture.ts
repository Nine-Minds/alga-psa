import type { Knex } from 'knex';
import { vi } from 'vitest';

/** Read-only database fixture for a dormant, assigned line without periods. */
export function dormantLineBoundaryFixture(cycle: string, options: {
  storedFrequency?: string;
  cadenceOwner?: string | null;
  assignmentStart?: string;
  assigned?: boolean;
  settings?: Record<string, unknown>;
  cycleStart?: string;
  unbilledPeriod?: Record<string, unknown>;
  latestPeriod?: Record<string, unknown>;
} = {}) {
  const line = {
    contract_line_id: 'line-1', contract_id: 'contract-1', is_active: false,
    billing_frequency: options.storedFrequency ?? cycle,
    cadence_owner: options.cadenceOwner === undefined ? 'client' : options.cadenceOwner,
  };
  const rows: Record<string, unknown> = {
    contract_lines: line,
    client_contracts: options.assigned === false ? undefined : {
      contract_id: 'contract-1', client_id: 'client-1', is_active: true,
      start_date: options.assignmentStart ?? '2026-01-01',
    },
    clients: { client_id: 'client-1', billing_cycle: cycle },
    client_billing_settings: options.settings,
    client_billing_cycles: options.cycleStart ? { period_start_date: options.cycleStart } : undefined,
  };
  let periodReads = 0;
  const table = vi.fn((name: string) => {
    const row = name === 'recurring_service_periods'
      ? (periodReads++ === 0 ? options.unbilledPeriod : options.latestPeriod)
      : rows[name];
    const query: Record<string, any> = {};
    for (const method of ['where', 'whereNotIn', 'whereNotNull', 'orderBy', 'first', 'select']) {
      query[method] = vi.fn(() => query);
    }
    query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(row).then(resolve);
    return query;
  });
  return { line, table, trx: { table } as unknown as Knex.Transaction };
}
