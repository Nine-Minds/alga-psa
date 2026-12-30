import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  line: {} as Record<string, unknown>,
  invoiceCount: 0,
  writes: [] as Array<{ tenant: string; where: Record<string, unknown>; patch: Record<string, unknown> }>,
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (_db: unknown, tenant: string) => ({
    tenantJoin: (query: unknown) => query,
    table: (table: string) => {
      const filters: Record<string, unknown> = {};
      const query = {
        where: (field: string | Record<string, unknown>, value?: unknown) => {
          Object.assign(filters, typeof field === 'string' ? { [field]: value } : field);
          return query;
        },
        count: () => query,
        first: async () => {
          if (table === 'invoice_items as ii') return { count: String(state.invoiceCount) };
          if (table === 'contract_template_lines') return undefined;
          if (table !== 'contract_lines') throw new Error(`Unexpected table: ${table}`);
          return Object.entries(filters).every(([key, value]) => state.line[key] === value)
            ? state.line : undefined;
        },
        update: async (patch: Record<string, unknown>) => {
          state.writes.push({ tenant, where: { ...filters }, patch });
          Object.assign(state.line, patch);
          return 1;
        },
      };
      return query;
    },
  }),
}));

import ContractLineMapping from '../src/models/contractLineMapping';
import type { Knex } from 'knex';

const trx = { fn: { now: () => 'now' } } as unknown as Knex.Transaction;

describe('removing a priced preset line from a contract', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    state.line = {
      contract_id: 'contract-1',
      contract_line_id: 'line-1',
      custom_rate: 90000,
      rate_provenance: 'custom',
      cadence_owner: 'client',
      billing_frequency: 'monthly',
    };
    state.invoiceCount = 0;
    state.writes = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['monthly', 'client', 'custom', 90000],
    ['quarterly', 'client', 'custom', 90000],
    ['quarterly', 'contract', 'custom', 90000],
    ['monthly', 'client', 'unreviewed', 90000],
    ['monthly', 'client', 'inherited', null],
  ])('unlinks %s / %s / %s without violating the rate constraint', async (frequency, owner, provenance, rate) => {
    Object.assign(state.line, {
      billing_frequency: frequency, cadence_owner: owner, rate_provenance: provenance, custom_rate: rate,
    });

    await ContractLineMapping.removeContractLine(trx, 'tenant-1', 'contract-1', 'line-1');

    expect(state.line).toMatchObject({
      contract_id: null,
      custom_rate: null,
      // contract_lines_rate_provenance_rate_check requires inherited for a
      // cleared rate; retaining custom/unreviewed is PostgreSQL error 23514.
      rate_provenance: 'inherited',
      billing_frequency: frequency,
      cadence_owner: owner,
    });
    expect(state.writes).toEqual([{
      tenant: 'tenant-1',
      where: { contract_id: 'contract-1', contract_line_id: 'line-1' },
      patch: { contract_id: null, custom_rate: null, rate_provenance: 'inherited', updated_at: 'now' },
    }]);
  });

  it('still refuses to unlink a line from an invoiced contract', async () => {
    state.invoiceCount = 1;

    await expect(ContractLineMapping.removeContractLine(trx, 'tenant-1', 'contract-1', 'line-1'))
      .rejects.toThrow('the contract has associated invoices');

    expect(state.writes).toEqual([]);
    expect(state.line.custom_rate).toBe(90000);
  });

  it('does not unlink a line belonging to a different contract', async () => {
    await expect(ContractLineMapping.removeContractLine(trx, 'tenant-1', 'other-contract', 'line-1'))
      .rejects.toThrow('is not linked to contract other-contract');

    expect(state.writes).toEqual([]);
  });
});
